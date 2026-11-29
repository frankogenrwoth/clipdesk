"use strict";

// Clip Desk server: zero dependencies. Needs Node 18+ and ffmpeg/ffprobe on PATH.
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn, execFile, execFileSync } = require("child_process");

// initialize server fields port and host
const PORT = Number(process.env.PORT) || 5173;
const HOST = "127.0.0.1"; // local only: this server can read and overwrite your files
if (HOST !== "127.0.0.1") return false;

const DATA = process.env.CLIPDESK_DATA || path.join(__dirname, "data");
const PUBLIC = path.join(__dirname, "public");
const VIDEO_EXT = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi"]);
const MIME = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
};

/* setup temp folders thumbnails and proxy for faster editing */
fs.mkdirSync(path.join(DATA, "thumbs"), { recursive: true });
fs.mkdirSync(path.join(DATA, "proxy"), { recursive: true });

// ---------- GPU detection ----------
// An encoder appearing in `ffmpeg -encoders` does not mean a usable GPU exists.
// Encode one tiny frame with each candidate; keep the first one that succeeds.
// A failed GPU render is retried with libx264 so the edit is never lost.
const GPU_ENCODERS = [
  {
    name: "VideoToolbox",
    encoder: "h264_videotoolbox",
    hwaccel: "videotoolbox",
    options: [
      ["-q:v", "65"],
      ["-b:v", "8M"],
    ],
    proxy: [
      ["-q:v", "45"],
      ["-b:v", "2M"],
    ],
  },
  {
    name: "NVENC",
    encoder: "h264_nvenc",
    hwaccel: "cuda",
    options: [["-b:v", "8M"]],
    proxy: [["-b:v", "2M"]],
  },
  {
    name: "Quick Sync",
    encoder: "h264_qsv",
    hwaccel: "qsv",
    options: [
      ["-global_quality", "18"],
      ["-b:v", "8M"],
    ],
    proxy: [
      ["-global_quality", "27"],
      ["-b:v", "2M"],
    ],
  },
  {
    name: "AMF",
    encoder: "h264_amf",
    hwaccel: null,
    options: [
      ["-quality", "quality", "-b:v", "8M"],
      ["-b:v", "8M"],
    ],
    proxy: [
      ["-quality", "balanced", "-b:v", "2M"],
      ["-b:v", "2M"],
    ],
  },
];

function availableHwaccels() {
  try {
    const out = execFileSync("ffmpeg", ["-hide_banner", "-hwaccels"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    return new Set(
      String(out)
        .split(/\r?\n/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
  } catch (e) {
    return new Set();
  }
}

function canEncode(encoder, options) {
  try {
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=64x64:r=1",
        "-frames:v",
        "1",
        "-c:v",
        encoder,
        ...options,
        "-pix_fmt",
        "yuv420p",
        "-f",
        "null",
        "-",
      ],
      { stdio: "ignore", timeout: 8000 },
    );
    return true;
  } catch (e) {
    return false;
  }
}

function detectGpu() {
  const hw = availableHwaccels();
  for (const c of GPU_ENCODERS) {
    const quality = c.options.find((o) => canEncode(c.encoder, o));
    if (!quality) continue;
    const proxy = c.proxy.find((o) => canEncode(c.encoder, o)) || quality;
    return {
      ...c,
      quality,
      proxy,
      hwaccel: c.hwaccel && hw.has(c.hwaccel) ? c.hwaccel : null,
    };
  }
  return null;
}

const GPU = detectGpu();
console.log(
  GPU
    ? "GPU encoder: " +
        GPU.name +
        (GPU.hwaccel ? " (+ " + GPU.hwaccel + " decode)" : "")
    : "GPU encoder: none, using libx264",
);

// Presets: css = live preview in the browser, ff = the matching ffmpeg filter used when saving.
const PRESETS = [
  { id: "none", name: "Original", dot: "#8f9ab0", css: "none", ff: "" },
  {
    id: "warm",
    name: "Warm Film",
    dot: "#f2a65a",
    css: "sepia(0.28) saturate(1.25) contrast(1.05) brightness(1.03)",
    ff: "eq=contrast=1.05:saturation=1.25:brightness=0.03,colorbalance=rs=0.08:gs=0.02:bs=-0.1",
  },
  {
    id: "cool",
    name: "Cool Night",
    dot: "#6aa8ff",
    css: "hue-rotate(-14deg) saturate(1.1) contrast(1.1) brightness(0.92)",
    ff: "eq=contrast=1.1:saturation=1.1:brightness=-0.05,colorbalance=rs=-0.08:bs=0.1",
  },
  {
    id: "bw",
    name: "Mono Punch",
    dot: "#e8ecf3",
    css: "grayscale(1) contrast(1.3)",
    ff: "hue=s=0,eq=contrast=1.3",
  },
  {
    id: "vivid",
    name: "Vivid Pop",
    dot: "#ff6fae",
    css: "saturate(1.7) contrast(1.1)",
    ff: "eq=saturation=1.7:contrast=1.1",
  },
  {
    id: "faded",
    name: "Faded Vlog",
    dot: "#c9b8a6",
    css: "saturate(0.65) contrast(0.88) brightness(1.1)",
    ff: "eq=saturation=0.65:contrast=0.88:brightness=0.08",
  },
  {
    id: "cine",
    name: "Cinematic",
    dot: "#4fd8c8",
    css: "contrast(1.2) saturate(0.88) sepia(0.12) brightness(0.9)",
    ff: "eq=contrast=1.2:saturation=0.88:brightness=-0.05,colorbalance=rs=0.05:bs=-0.04,vignette=PI/5",
  },
  {
    id: "glow",
    name: "Soft Glow",
    dot: "#ffe28a",
    css: "brightness(1.12) contrast(0.95) saturate(1.15)",
    ff: "eq=brightness=0.08:contrast=0.95:saturation=1.15",
  },
];

// ---------- config + edit storage ----------
const CONFIG_FILE = path.join(DATA, "config.json");
const EDITS_FILE = path.join(DATA, "edits.json");
const TITLES_FILE = path.join(DATA, "titles.json");
const PROGRESS_FILE = path.join(DATA, "clipdesk.progress.json");

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return fallback;
  }
}
function writeJson(file, obj) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
const MIN_SPEED = 0.1,
  MAX_SPEED = 16;
const DEFAULT_CONFIG = {
  folders: { footage: "", broll: "", clips: "" },
  speed: 1,
};
function cleanSpeed(value) {
  const r = Number(value);
  if (!Number.isFinite(r) || r <= 0) return 1;
  return Math.min(MAX_SPEED, Math.max(MIN_SPEED, Math.round(r * 100) / 100));
}
let config = readJson(CONFIG_FILE, DEFAULT_CONFIG);
config = {
  folders: { ...DEFAULT_CONFIG.folders, ...(config && config.folders) },
  speed: cleanSpeed(config && config.speed),
};
let edits = readJson(EDITS_FILE, {});
let progress = readJson(PROGRESS_FILE, {});
if (!progress || typeof progress !== "object" || Array.isArray(progress))
  progress = {};
function progressFor(file, info) {
  const rec = progress[file] || {};
  const edit = !!rec.edit || !!(edits[file] && edits[file].segments);
  const description = !!rec.description || !!(info && info.embeddedDescription);
  const ready = !!rec.ready;
  return { edit, description, ready, done: edit && description && ready };
}
function setProgress(file, patch) {
  const rec = { ...(progress[file] || {}) };
  for (const k of ["edit", "description", "ready"]) {
    if (patch[k] === undefined) continue;
    rec[k] = !!patch[k];
    if (rec[k]) rec[k + "At"] = Date.now();
    else delete rec[k + "At"];
  }
  if (patch.ai !== undefined) {
    const ai = cleanAi(patch.ai);
    if (hasAi(ai)) rec.ai = ai;
    else delete rec.ai;
  }
  rec.updated = Date.now();
  progress[file] = rec;
  writeJson(PROGRESS_FILE, progress);
  return rec;
}
let titles = readJson(TITLES_FILE, { counters: {}, files: {} });
if (!titles || typeof titles !== "object" || Array.isArray(titles)) titles = {};
if (!titles.counters || typeof titles.counters !== "object")
  titles.counters = {};
if (!titles.files || typeof titles.files !== "object") titles.files = {};

// Each folder numbers files independently. Numbers are never reused, so a title
// stays the same when other files are added, moved away or deleted.
for (const k of ["footage", "broll", "clips"]) {
  titles.counters[k] = Math.max(
    titles.counters[k] || 0,
    Number(titles.counters[k]) || 0,
  );
  for (const e of Object.values(titles.files)) {
    const m = e && e.folder === k && /^clip_(\d+)$/.exec(String(e.title || ""));
    if (m) titles.counters[k] = Math.max(titles.counters[k], Number(m[1]));
  }
}

function expandHome(p) {
  p = String(p || "").trim();
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\"))
    return path.join(os.homedir(), p.slice(2));
  return p;
}

function roots() {
  const out = [];
  for (const p of Object.values(config.folders)) {
    if (!p) continue;
    try {
      out.push(fs.realpathSync(p));
    } catch (e) {
      /* folder missing */
    }
  }
  return out;
}

// Only files inside one of the three configured folders can ever be read or written.
function safeFile(p) {
  if (!p || typeof p !== "string") throw httpError(400, "Missing path");
  let real;
  try {
    real = fs.realpathSync(p);
  } catch (e) {
    throw httpError(404, "File not found");
  }
  const ok = roots().some((r) => real === r || real.startsWith(r + path.sep));
  if (!ok) throw httpError(403, "File is outside your configured folders");
  if (!VIDEO_EXT.has(path.extname(real).toLowerCase()))
    throw httpError(400, "Not a supported video file");
  if (!fs.statSync(real).isFile()) throw httpError(400, "Not a file");
  return real;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---------- ffprobe ----------
const probeCache = new Map();
function probe(file) {
  const st = fs.statSync(file);
  const key = file + "|" + st.mtimeMs + "|" + st.size;
  if (probeCache.has(key)) return probeCache.get(key);
  const p = new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        file,
      ],
      { maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err)
          return reject(httpError(500, "ffprobe failed: " + err.message));
        try {
          const j = JSON.parse(stdout);
          const v = (j.streams || []).find((s) => s.codec_type === "video");
          const a = (j.streams || []).find((s) => s.codec_type === "audio");
          if (!v) return reject(httpError(400, "No video stream"));
          let fps = 0;
          if (v.r_frame_rate && v.r_frame_rate.includes("/")) {
            const [n, d] = v.r_frame_rate.split("/").map(Number);
            fps = d ? n / d : 0;
          }
          const tags = (j.format && j.format.tags) || {};
          resolve({
            duration: Number(j.format.duration) || Number(v.duration) || 0,
            width: v.width,
            height: v.height,
            fps: Math.round(fps * 100) / 100,
            hasAudio: !!a,
            codec: v.codec_name,
            embeddedTitle: String(tags.title || ""),
            embeddedDescription: String(tags.description || ""),
          });
        } catch (e) {
          reject(httpError(500, "Could not read ffprobe output"));
        }
      },
    );
  });
  probeCache.set(key, p);
  p.catch(() => probeCache.delete(key));
  return p;
}

// ---------- waveform ----------
// Decode one mono channel at low sample rate, then keep the loudest sample in
// each ~50ms bin. Peaks are enough to see speech pauses and cut out silence.
const waveCache = new Map();
const WAVE_HZ = 1000;
function waveform(file) {
  const st = fs.statSync(file);
  const key = file + "|" + st.mtimeMs + "|" + st.size;
  if (waveCache.has(key)) return waveCache.get(key);
  const p = new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      [
        "-v",
        "error",
        "-i",
        file,
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(WAVE_HZ),
        "-f",
        "s16le",
        "-",
      ],
      { maxBuffer: 64 * 1024 * 1024, encoding: "buffer" },
      (err, out) => {
        if (err)
          return reject(
            httpError(500, "ffmpeg waveform failed: " + err.message),
          );
        const stdout = Buffer.from(out);
        const n = Math.floor(stdout.length / 2);
        if (!n) return resolve({ rate: 0, peaks: [] });
        const bin = Math.max(
          1,
          Math.round(WAVE_HZ / Math.min(20, 12000 / (n / WAVE_HZ))),
        );
        const peaks = [];
        for (let i = 0; i < n; i += bin) {
          let max = 0;
          for (let j = i; j < Math.min(i + bin, n); j++)
            max = Math.max(max, Math.abs(stdout.readInt16LE(j * 2)));
          peaks.push(Number((max / 32768).toFixed(3)));
        }
        resolve({ rate: WAVE_HZ / bin, peaks });
      },
    );
  });
  if (waveCache.size > 8) waveCache.delete(waveCache.keys().next().value);
  waveCache.set(key, p);
  p.catch(() => waveCache.delete(key));
  return p;
}

// ---------- silence detection ----------
// Ask ffmpeg for the exact quiet ranges; this is more reliable than guessing
// from preview peaks when the dB threshold or minimum duration changes.
function detectSilences(file, noise, minDuration) {
  const args = [
    "-hide_banner",
    "-nostats",
    "-i",
    file,
    "-vn",
    "-af",
    "silencedetect=noise=" + noise + ":d=" + minDuration,
    "-f",
    "null",
    "-",
  ];
  return new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      args,
      { maxBuffer: 16 * 1024 * 1024 },
      async (err, _stdout, stderr) => {
        if (err)
          return reject(
            httpError(500, "ffmpeg silence detection failed: " + err.message),
          );
        try {
          const info = await probe(file);
          const found = [];
          let start = null;
          for (const line of String(stderr).split(/\r?\n/)) {
            let m = line.match(/silence_start:\s*([0-9.]+)/);
            if (m) {
              start = Number(m[1]);
              continue;
            }
            m = line.match(/silence_end:\s*([0-9.]+)/);
            if (m && start !== null) {
              found.push({ start, end: Math.min(Number(m[1]), info.duration) });
              start = null;
            }
          }
          if (start !== null && info.duration > start)
            found.push({ start, end: info.duration });
          resolve(found.filter((s) => s.end - s.start >= minDuration - 0.01));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

// ---------- scanning ----------
function walk(dir, base, depth, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory() && depth < 3) walk(full, base, depth + 1, out);
    else if (
      ent.isFile() &&
      VIDEO_EXT.has(path.extname(ent.name).toLowerCase())
    )
      out.push(full);
  }
}

async function scanFolder(key) {
  const dir = config.folders[key];
  if (!dir) return { configured: false, files: [] };
  if (!fs.existsSync(dir))
    return { configured: true, missing: true, files: [] };
  const real = fs.realpathSync(dir);
  const found = [];
  walk(real, real, 0, found);
  found.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const files = [];
  let i = 0;
  async function worker() {
    while (i < found.length) {
      const idx = i++;
      const f = found[idx];
      const st = fs.statSync(f);
      let info = {};
      try {
        info = await probe(f);
      } catch (e) {
        info = { error: e.message };
      }
      const description = info.embeddedDescription || "";
      files[idx] = {
        name: path.relative(real, f),
        path: f,
        size: st.size,
        mtime: st.mtimeMs,
        title: titleFor(f, key),
        description,
        parsedDescription: parseDescription(description),
        duration: info.duration || 0,
        width: info.width,
        height: info.height,
        fps: info.fps,
        hasAudio: info.hasAudio,
        error: info.error,
        edited: !!(edits[f] && edits[f].segments),
        status: progressFor(f, info),
      };
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { configured: true, files };
}

// ---------- thumbnails ----------
function thumb(file, t) {
  const st = fs.statSync(file);
  const hash = crypto
    .createHash("sha1")
    .update(file + st.mtimeMs + st.size + ":" + t)
    .digest("hex");
  const out = path.join(DATA, "thumbs", hash + ".jpg");
  return new Promise((resolve, reject) => {
    if (fs.existsSync(out)) return resolve(out);
    const args = [
      "-v",
      "error",
      "-y",
      "-ss",
      String(t),
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      "scale=320:-2",
      "-q:v",
      "5",
      out,
    ];
    execFile("ffmpeg", args, (err) =>
      err ? reject(httpError(500, "thumbnail failed")) : resolve(out),
    );
  });
}

// ---------- rendering ----------
const jobs = new Map();

function cleanMetadata(key, value) {
  const v = String(value || "").trim();
  if (!v) return "";
  if (v.length > 4096 || v.includes("\0"))
    throw httpError(400, key + " is too long or invalid");
  return v;
}

function cleanAi(value, fallbackText) {
  const v = value && typeof value === "object" ? value : {};
  const strs = (a) =>
    Array.isArray(a)
      ? a.filter((x) => typeof x === "string" && x.trim()).slice(0, 8)
      : [];
  const text =
    typeof v.emotional_description === "string"
      ? v.emotional_description.trim().slice(0, 2000)
      : String(fallbackText || "")
          .trim()
          .slice(0, 2000);
  return {
    emotions: strs(v.emotions),
    emotional_description: text,
    narration_fit: strs(v.narration_fit),
  };
}
const hasAi = (ai) =>
  !!ai &&
  (ai.emotions.length > 0 ||
    ai.narration_fit.length > 0 ||
    !!ai.emotional_description);

function notesText(segs) {
  if (!Array.isArray(segs)) return "";
  return segs
    .map((s, i) => {
      const note = cleanMetadata("note", s && s.note);
      return note ? "Clip " + (i + 1) + ": " + note : "";
    })
    .filter(Boolean)
    .join("\n");
}

// Stable labels with colons: easy to read and to split, empty fields stay explicit.
function colonDescription(ai) {
  const c = ai;
  const sentence = (s) => (s ? (/[.!?]$/.test(s) ? s : s + ".") : "");
  return (
    "Feeling: " +
    sentence(c.emotional_description) +
    " Emotions: " +
    c.emotions.join(", ") +
    " Narration: " +
    c.narration_fit.join(" / ")
  );
}

function descriptionFromSegments(segs, ai) {
  return colonDescription(cleanAi(ai, notesText(segs)));
}

// Reverse of colonDescription / notesText, for tags found while scanning.
function parseDescription(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  const m =
    /^Feeling:\s*([\s\S]*?)\s*Emotions:\s*([\s\S]*?)\s*Narration:\s*([\s\S]*)$/.exec(
      s,
    );
  if (m)
    return {
      kind: "ai",
      emotional_description: m[1].replace(/\.$/, ""),
      emotions: m[2]
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
      narration_fit: m[3]
        .split("/")
        .map((x) => x.trim())
        .filter(Boolean),
    };
  const clips = s
    .split(/\n+/)
    .map((l) => /^Clip \d+:\s*(.*)$/.exec(l.trim()))
    .filter(Boolean)
    .map((x) => x[1]);
  if (clips.length) return { kind: "notes", clips };
  return { kind: "text", text: s };
}
function aiFromDescription(text) {
  const p = parseDescription(text);
  return p && p.kind === "ai"
    ? {
        emotional_description: p.emotional_description,
        emotions: p.emotions,
        narration_fit: p.narration_fit,
      }
    : null;
}

function cleanSegments(raw, duration, fps) {
  if (!Array.isArray(raw) || !raw.length)
    throw httpError(400, "No clips to render");
  // A clip shorter than one source frame has no frame to encode; expand it to
  // one frame so fine-grained edits still render.
  const frame = fps > 0 ? 1 / fps : 0.001;
  const out = raw.map((s) => {
    let start = Number(s.start),
      end = Number(s.end);
    if (!isFinite(start) || !isFinite(end) || end - start < 0.000001)
      throw httpError(400, "Invalid clip range");
    start = Math.max(0, start);
    end = Math.min(duration, end);
    if (end - start < frame) {
      end = Math.min(duration, start + frame);
      if (end - start < frame) start = Math.max(0, duration - frame);
    }
    const preset = PRESETS.find((p) => p.id === s.preset) ? s.preset : "none";
    return {
      start,
      end,
      preset,
      note: String(s.note || ""),
    };
  });
  return out;
}

// ffmpeg's atempo only accepts 0.5-2.0, so chain filters for larger changes.
// Chaining preserves pitch, unlike changing the sample rate.
function atempoChain(speed) {
  const filters = [];
  let r = speed;
  while (r > 2 + 1e-9) {
    filters.push("atempo=2");
    r /= 2;
  }
  while (r < 0.5 - 1e-9) {
    filters.push("atempo=0.5");
    r *= 2;
  }
  filters.push("atempo=" + r.toFixed(4));
  return filters;
}

function buildGraph(segs, hasAudio, speed) {
  const parts = [];
  const audioTempo = speed === 1 ? "" : "," + atempoChain(speed).join(",");
  segs.forEach((s, i) => {
    const ff = PRESETS.find((p) => p.id === s.preset).ff;
    const vf = [
      "trim=start=" + s.start.toFixed(6) + ":end=" + s.end.toFixed(6),
      speed === 1 ? "setpts=PTS-STARTPTS" : "setpts=(PTS-STARTPTS)/" + speed,
      "setsar=1",
    ];
    if (ff) vf.push(ff);
    parts.push("[0:v]" + vf.join(",") + "[v" + i + "]");
    if (hasAudio) {
      parts.push(
        "[0:a]atrim=start=" +
          s.start.toFixed(6) +
          ":end=" +
          s.end.toFixed(6) +
          ",asetpts=PTS-STARTPTS" +
          audioTempo +
          "[a" +
          i +
          "]",
      );
    }
  });
  const ins = segs
    .map((_, i) => "[v" + i + "]" + (hasAudio ? "[a" + i + "]" : ""))
    .join("");
  parts.push(
    ins +
      "concat=n=" +
      segs.length +
      ":v=1:a=" +
      (hasAudio ? 1 : 0) +
      "[outv]" +
      (hasAudio ? "[outa]" : ""),
  );
  return parts.join(";");
}

function compressionGraph(graph, maxDim) {
  const cap = Math.max(480, Math.min(3840, Math.round(Number(maxDim) || 1920)));
  // Cap the long edge and keep even dimensions; never upscale smaller sources.
  const scale =
    "scale='if(gte(iw,ih),trunc(min(" + cap + ",iw)/2)*2,-2)':" +
    "'if(gte(iw,ih),-2,trunc(min(" + cap + ",ih)/2)*2)'";
  return graph + ";[outv]" + scale + "[cv]";
}

function compressionCodecArgs(useGpu, quality) {
  const q = Math.max(18, Math.min(28, Math.round(Number(quality) || 23)));
  if (useGpu && GPU) {
    if (GPU.encoder === "h264_nvenc")
      return ["-rc", "vbr", "-cq", String(q), "-b:v", "0"];
    if (GPU.encoder === "h264_videotoolbox")
      return ["-q:v", String(Math.round(q * 2.8))];
    if (GPU.encoder === "h264_qsv") return ["-global_quality", String(q)];
    return [...GPU.quality]; // AMF: reuse the option proven at startup.
  }
  return ["-preset", "medium", "-crf", String(q)];
}

function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p),
    base = p.slice(0, -ext.length);
  for (let n = 2; n < 1000; n++)
    if (!fs.existsSync(base + "-" + n + ext)) return base + "-" + n + ext;
  return base + "-" + Date.now() + ext;
}

async function startRender(body) {
  const src = safeFile(body.path);
  const mode = body.mode === "copy" ? "copy" : "overwrite";
  if (mode === "overwrite" && body.confirmOverwrite !== true) {
    throw httpError(403, "Overwrite needs your explicit permission");
  }
  const info = await probe(src);
  const segs = cleanSegments(body.segments, info.duration, info.fps);
  const speed = cleanSpeed(
    body.speed === undefined ? config.speed : body.speed,
  );
  const compression =
    body.compression && typeof body.compression === "object"
      ? body.compression
      : null;
  const graph = buildGraph(segs, info.hasAudio, speed);
  const fullGraph = compression
    ? compressionGraph(graph, compression.maxDim)
    : graph;
  const videoOut = compression ? "[cv]" : "[outv]";
  const unchanged =
    !compression &&
    speed === 1 &&
    segs.length === 1 &&
    segs[0].start < 0.001 &&
    segs[0].end > info.duration - 0.001 &&
    segs[0].preset === "none";
  if (unchanged && !(mode === "copy" && body.allowUnchanged === true))
    throw httpError(400, "No changes to save");

  const ext = path.extname(src);
  const dir = path.dirname(src);
  const base = path.basename(src, ext);
  const tmp = path.join(
    dir,
    ".clipdesk-" + crypto.randomBytes(5).toString("hex") + ext,
  );
  const suffix = body.suffix === "compressed" ? "_compressed" : "_edit";
  const outPath =
    mode === "copy" ? uniquePath(path.join(dir, base + suffix + ext)) : null;
  const outFolder = outPath ? folderKeyOf(outPath) : null;
  const outTitle = outFolder ? titleFor(outPath, outFolder) : null;
  const total = segs.reduce((a, s) => a + (s.end - s.start), 0) / speed;
  const id = crypto.randomBytes(8).toString("hex");
  const job = {
    id,
    status: "running",
    progress: 0,
    message: "",
    output: null,
    backup: null,
  };
  jobs.set(id, job);

  const title = cleanMetadata(
    "title",
    outTitle || (titles.files[src] && titles.files[src].title),
  );
  const incomingAi = cleanAi(body.ai);
  const savedAi = cleanAi(edits[src] && edits[src].ai);
  const description = cleanMetadata(
    "description",
    descriptionFromSegments(segs, hasAi(incomingAi) ? incomingAi : savedAi),
  );

  const buildArgs = (useGpu) => {
    const args = [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostats",
      "-progress",
      "pipe:1",
    ];
    if (useGpu && GPU && GPU.hwaccel) args.push("-hwaccel", GPU.hwaccel);
    args.push("-i", src, "-filter_complex", fullGraph, "-map", videoOut);
    if (info.hasAudio) args.push("-map", "[outa]");
    if (compression)
      args.push(
        "-c:v",
        useGpu && GPU ? GPU.encoder : "libx264",
        ...compressionCodecArgs(useGpu, compression.quality),
      );
    else if (useGpu && GPU)
      args.push("-c:v", GPU.encoder, ...GPU.quality);
    else args.push("-c:v", "libx264", "-preset", "medium", "-crf", "18");
    args.push("-pix_fmt", "yuv420p");
    if (info.hasAudio)
      args.push("-c:a", "aac", "-b:a", compression ? "128k" : "192k");
    if (title) args.push("-metadata", "title=" + title);
    if (description) args.push("-metadata", "description=" + description);
    if ([".mp4", ".mov", ".m4v"].includes(ext.toLowerCase()))
      args.push("-movflags", "+faststart");
    args.push(tmp);
    return args;
  };

  const finish = (code, stderr) => {
    if (code !== 0) {
      try {
        fs.unlinkSync(tmp);
      } catch (e) {
        /* ignore */
      }
      if (outPath) dropTitle(outPath);
      job.status = "error";
      job.message =
        "ffmpeg failed: " + stderr.trim().split("\n").slice(-3).join(" ");
      return;
    }
    try {
      if (mode === "overwrite") {
        if (body.backup) {
          job.backup = uniquePath(path.join(dir, base + ".bak" + ext));
          fs.renameSync(src, job.backup);
        }
        fs.renameSync(tmp, src); // atomic replace on the same volume
        job.output = src;
        delete edits[src];
        writeJson(EDITS_FILE, edits);
      } else {
        fs.renameSync(tmp, outPath);
        job.output = outPath;
      }
      setProgress(job.output, {
        edit: true,
        description: !!description,
        ready: false,
      });
      job.progress = 1;
      job.status = "done";
      job.message = "";
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch (e2) {
        /* ignore */
      }
      if (outPath) dropTitle(outPath);
      job.status = "error";
      job.message = "Could not replace the file: " + e.message;
    }
  };

  const launch = (useGpu) => {
    const ff = spawn("ffmpeg", buildArgs(useGpu));
    let stderr = "",
      buf = "",
      settled = false;
    const retry = (reason) => {
      if (settled) return;
      settled = true;
      try {
        fs.unlinkSync(tmp);
      } catch (e) {
        /* ignore */
      }
      job.progress = 0;
      job.message = "GPU failed (" + reason + "), retrying with CPU…";
      launch(false);
    };
    ff.stdout.on("data", (d) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
        if (m) job.progress = Math.min(0.99, Number(m[1]) / 1e6 / total);
      }
    });
    ff.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    ff.on("error", (e) => {
      if (useGpu) retry(e.message);
      else if (!settled) {
        settled = true;
        job.status = "error";
        job.message = "Could not start ffmpeg: " + e.message;
      }
    });
    ff.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0 && useGpu)
        return retry(stderr.trim().split("\n").slice(-1)[0] || "exit " + code);
      finish(code, stderr);
    });
  };

  launch(!!GPU);
  return job;
}

// ---------- preview proxy (for formats the browser cannot play) ----------
const proxyJobs = new Map();
function proxyPath(file) {
  const st = fs.statSync(file);
  const hash = crypto
    .createHash("sha1")
    .update(file + st.mtimeMs + st.size)
    .digest("hex");
  return path.join(DATA, "proxy", hash + ".mp4");
}

async function prepareProxy(file) {
  const out = proxyPath(file);
  if (fs.existsSync(out)) return { id: null, ready: true };
  if (proxyJobs.has(out)) return { id: proxyJobs.get(out).id };
  const info = await probe(file);
  const id = crypto.randomBytes(8).toString("hex");
  const job = { id, status: "running", progress: 0, message: "" };
  jobs.set(id, job);
  proxyJobs.set(out, job);
  const tmp = out + ".part.mp4";
  const buildArgs = (useGpu) => {
    const args = [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostats",
      "-progress",
      "pipe:1",
    ];
    if (useGpu && GPU && GPU.hwaccel) args.push("-hwaccel", GPU.hwaccel);
    args.push("-i", file, "-vf", "scale=-2:'min(720,ih)'");
    if (useGpu && GPU) args.push("-c:v", GPU.encoder, ...GPU.proxy);
    else args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "27");
    args.push("-pix_fmt", "yuv420p");
    if (info.hasAudio) args.push("-c:a", "aac", "-b:a", "128k");
    args.push("-movflags", "+faststart", tmp);
    return args;
  };

  const finish = (code, err) => {
    proxyJobs.delete(out);
    if (code === 0) {
      fs.renameSync(tmp, out);
      job.status = "done";
      job.progress = 1;
      job.message = "";
    } else {
      try {
        fs.unlinkSync(tmp);
      } catch (e) {
        /* ignore */
      }
      job.status = "error";
      job.message = err.trim().split("\n").slice(-2).join(" ");
    }
  };

  const launch = (useGpu) => {
    const ff = spawn("ffmpeg", buildArgs(useGpu));
    let err = "",
      buf = "",
      settled = false;
    const retry = (reason) => {
      if (settled) return;
      settled = true;
      try {
        fs.unlinkSync(tmp);
      } catch (e) {
        /* ignore */
      }
      job.progress = 0;
      job.message = "GPU proxy failed (" + reason + "), retrying with CPU…";
      launch(false);
    };
    ff.stdout.on("data", (d) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
        if (m && info.duration)
          job.progress = Math.min(0.99, Number(m[1]) / 1e6 / info.duration);
      }
    });
    ff.stderr.on("data", (d) => {
      err += d.toString();
    });
    ff.on("error", (e) => {
      if (useGpu) retry(e.message);
      else if (!settled) {
        settled = true;
        proxyJobs.delete(out);
        job.status = "error";
        job.message = e.message;
      }
    });
    ff.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0 && useGpu)
        return retry(err.trim().split("\n").slice(-1)[0] || "exit " + code);
      finish(code, err);
    });
  };

  launch(!!GPU);
  return { id };
}

// ---------- file management ----------
function validName(n) {
  n = String(n || "").trim();
  if (
    !n ||
    n.includes("/") ||
    n.includes("\\") ||
    n.startsWith(".") ||
    n.length > 200
  )
    throw httpError(400, "Invalid file name");
  return n;
}

function rootOf(real) {
  return roots().find((r) => real === r || real.startsWith(r + path.sep));
}

function folderKeyOf(real) {
  for (const key of Object.keys(config.folders)) {
    const folder = config.folders[key];
    if (!folder) continue;
    try {
      const root = fs.realpathSync(folder);
      if (real === root || real.startsWith(root + path.sep)) return key;
    } catch (e) {
      /* folder missing */
    }
  }
  return null;
}

function moveFile(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
}

function moveEdit(from, to) {
  if (edits[from]) {
    if (to) edits[to] = edits[from];
    delete edits[from];
    writeJson(EDITS_FILE, edits);
  }
}

function titleFor(file, folder) {
  const found = titles.files[file];
  if (found && found.title) return found.title;
  const n = (titles.counters[folder] || 0) + 1;
  titles.counters[folder] = n;
  const title = "clip_" + String(n).padStart(3, "0");
  titles.files[file] = { title, folder, assigned: Date.now() };
  writeJson(TITLES_FILE, titles);
  return title;
}

function moveTitle(from, to, folder) {
  const found = titles.files[from];
  if (!found) return;
  delete titles.files[from];
  if (to) {
    if (folder && folder !== found.folder) {
      // A different folder gets its own sequence; the old number stays retired.
      titles.files[to] = {
        title: titleFor(to, folder),
        folder,
        assigned: Date.now(),
      };
    } else {
      titles.files[to] = { ...found, folder: folder || found.folder };
    }
  }
  writeJson(TITLES_FILE, titles);
}

function dropTitle(file) {
  if (!titles.files[file]) return;
  delete titles.files[file]; // the counter is deliberately kept: numbers are not reused
  writeJson(TITLES_FILE, titles);
}

// Write container tags without touching the video/audio streams.
async function writeMetadata(body) {
  const src = safeFile(body.path);
  const mode = body.mode === "copy" ? "copy" : "overwrite";
  if (mode === "overwrite" && body.confirmOverwrite !== true) {
    throw httpError(403, "Overwrite needs your explicit permission");
  }
  const tags = [];
  for (const key of ["title", "description"]) {
    const value = cleanMetadata(key, body[key]);
    if (value) tags.push([key, value]);
  }
  if (!tags.length) throw httpError(400, "No metadata to write");
  const hasDescription = tags.some((t) => t[0] === "description");

  const ext = path.extname(src),
    dir = path.dirname(src),
    base = path.basename(src, ext);
  const tmp = path.join(
    dir,
    ".clipdesk-meta-" + crypto.randomBytes(5).toString("hex") + ext,
  );
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    src,
    "-map",
    "0",
    "-c",
    "copy",
  ];
  for (const [key, value] of tags) args.push("-metadata", key + "=" + value);
  if ([".mp4", ".mov", ".m4v"].includes(ext.toLowerCase()))
    args.push("-movflags", "+faststart");
  args.push(tmp);

  await new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      args,
      { maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          try {
            fs.unlinkSync(tmp);
          } catch (e) {
            /* ignore */
          }
          const msg = String(stderr || err.message)
            .trim()
            .split("\n")
            .slice(-3)
            .join(" ");
          return reject(httpError(500, "ffmpeg failed: " + msg));
        }
        resolve();
      },
    );
  });

  if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
    try {
      fs.unlinkSync(tmp);
    } catch (e) {
      /* ignore */
    }
    throw httpError(500, "ffmpeg produced an empty file");
  }

  try {
    if (mode === "overwrite") {
      if (body.backup)
        fs.renameSync(src, uniquePath(path.join(dir, base + ".bak" + ext)));
      fs.renameSync(tmp, src);
      setProgress(src, { description: hasDescription, ai: body.ai });
      return { path: src };
    }
    const out = uniquePath(path.join(dir, base + "_meta" + ext));
    fs.renameSync(tmp, out);
    setProgress(out, { description: hasDescription, ai: body.ai });
    return { path: out };
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch (e2) {
      /* ignore */
    }
    throw httpError(500, "Could not save the file: " + e.message);
  }
}

// ---------- http helpers ----------
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 5 * 1024 * 1024) {
        reject(httpError(413, "Body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(
          chunks.length
            ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
            : {},
        );
      } catch (e) {
        reject(httpError(400, "Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function streamVideo(req, res, file) {
  const st = fs.statSync(file);
  const type =
    MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : st.size - 1;
    if (m && !m[1] && m[2]) {
      start = Math.max(0, st.size - parseInt(m[2], 10));
      end = st.size - 1;
    }
    if (start >= st.size || end >= st.size || start > end) {
      res.writeHead(416, { "Content-Range": "bytes */" + st.size });
      return res.end();
    }
    res.writeHead(206, {
      "Content-Range": "bytes " + start + "-" + end + "/" + st.size,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Type": type,
      "Cache-Control": "no-store",
    });
    fs.createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      "Content-Length": st.size,
      "Content-Type": type,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(file).pipe(res);
  }
}

function serveStatic(req, res, pathname) {
  let rel = pathname === "/" ? "/index.html" : pathname;
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(data);
  });
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    // Block other websites from talking to this local server.
    const host = (req.headers.host || "").split(":")[0];
    if (host !== "localhost" && host !== "127.0.0.1")
      throw httpError(403, "Bad host");
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host)
      throw httpError(403, "Bad origin");

    if (!p.startsWith("/api/")) return serveStatic(req, res, p);

    if (p === "/api/presets")
      return send(
        res,
        200,
        PRESETS.map(({ id, name, dot, css }) => ({ id, name, dot, css })),
      );

    if (p === "/api/capabilities")
      return send(res, 200, {
        gpu: GPU
          ? { name: GPU.name, encoder: GPU.encoder, hwaccel: GPU.hwaccel }
          : null,
      });

    if (p === "/api/config" && req.method === "GET")
      return send(res, 200, config);

    if (p === "/api/config" && req.method === "POST") {
      const body = await readBody(req);
      const next = {
        folders: { ...config.folders },
        speed: cleanSpeed(config.speed),
      };
      if (body.speed !== undefined) next.speed = cleanSpeed(body.speed);
      for (const key of ["footage", "broll", "clips"]) {
        if (body.folders && typeof body.folders[key] === "string") {
          const raw = expandHome(body.folders[key]);
          if (raw === "") {
            next.folders[key] = "";
            continue;
          }
          const abs = path.resolve(raw);
          let st;
          try {
            st = fs.statSync(abs);
          } catch (e) {
            throw httpError(400, key + ": folder does not exist: " + abs);
          }
          if (!st.isDirectory())
            throw httpError(400, key + ": not a folder: " + abs);
          next.folders[key] = abs;
        }
      }
      config = next;
      writeJson(CONFIG_FILE, config);
      return send(res, 200, config);
    }

    if (p === "/api/scan") {
      const key = url.searchParams.get("folder");
      if (!["footage", "broll", "clips"].includes(key))
        throw httpError(400, "Unknown folder");
      return send(res, 200, await scanFolder(key));
    }

    if (p === "/api/video")
      return streamVideo(req, res, safeFile(url.searchParams.get("path")));

    if (p === "/api/thumb") {
      const file = safeFile(url.searchParams.get("path"));
      const info = await probe(file);
      const t = Math.min(
        Number(url.searchParams.get("t")) || info.duration * 0.1,
        Math.max(0, info.duration - 0.1),
      );
      const out = await thumb(file, t.toFixed(2));
      res.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Cache-Control": "max-age=3600",
      });
      return fs.createReadStream(out).pipe(res);
    }

    if (p === "/api/waveform") {
      const file = safeFile(url.searchParams.get("path"));
      return send(res, 200, await waveform(file));
    }

    if (p === "/api/silences") {
      const file = safeFile(url.searchParams.get("path"));
      const noiseRaw = url.searchParams.get("noise") || "-38dB";
      const minRaw = Number(url.searchParams.get("min") || 0.3);
      if (!/^-?\d+(\.\d+)?dB$/.test(noiseRaw))
        throw httpError(400, "Invalid noise threshold");
      if (!isFinite(minRaw) || minRaw < 0.05 || minRaw > 60)
        throw httpError(400, "Invalid minimum duration");
      return send(res, 200, {
        silences: await detectSilences(file, noiseRaw, minRaw),
      });
    }

    if (p === "/api/info") {
      const file = safeFile(url.searchParams.get("path"));
      const info = await probe(file);
      return send(res, 200, {
        ...info,
        title: (titles.files[file] && titles.files[file].title) || null,
        edit: edits[file] || null,
        parsedDescription: parseDescription(info.embeddedDescription),
        ai:
          (edits[file] && edits[file].ai) ||
          (progress[file] && progress[file].ai) ||
          aiFromDescription(info.embeddedDescription) ||
          null,
        status: progressFor(file, info),
      });
    }

    if (p === "/api/progress" && req.method === "GET")
      return send(res, 200, progress);

    if (p === "/api/progress" && req.method === "POST") {
      const body = await readBody(req);
      const file = safeFile(body.path);
      const rec = setProgress(file, body);
      return send(res, 200, { path: file, ...rec, ...progressFor(file) });
    }

    if (p === "/api/describe-ai" && req.method === "POST") {
      const body = await readBody(req);
      const description = String(body.description || "").trim();
      if (!description) throw httpError(400, "Description is empty");
      let describeEmotion;
      try {
        ({ describeEmotion } = await import("./emotionDescriber.js"));
      } catch (e) {
        throw httpError(500, "AI module unavailable: " + e.message);
      }
      try {
        const ai = cleanAi(await describeEmotion(description));
        if (
          !ai.emotional_description ||
          ai.emotions.length < 3 ||
          ai.narration_fit.length < 3
        )
          throw new Error("Model returned an incomplete description");
        return send(res, 200, ai);
      } catch (e) {
        throw httpError(502, e.message);
      }
    }

    if (p === "/api/edit" && req.method === "PUT") {
      const body = await readBody(req);
      const file = safeFile(body.path);
      if (!Array.isArray(body.segments))
        throw httpError(400, "segments must be a list");
      edits[file] = {
        segments: body.segments.map((s) => ({
          start: +s.start,
          end: +s.end,
          preset: String(s.preset || "none"),
          note: String(s.note || ""),
          silent: !!s.silent,
          gaps: (Array.isArray(s.gaps) ? s.gaps : [])
            .slice(0, 200)
            .map((g) => [Number(g[0]), Number(g[1])])
            .filter(
              (g) =>
                Number.isFinite(g[0]) && Number.isFinite(g[1]) && g[1] > g[0],
            ),
        })),
        saved: Date.now(),
      };
      const ai = cleanAi(body.ai);
      if (hasAi(ai)) edits[file].ai = ai;
      else delete edits[file].ai;
      writeJson(EDITS_FILE, edits);
      setProgress(file, { edit: true, ready: false, ai });
      return send(res, 200, { ok: true });
    }

    if (p === "/api/edit" && req.method === "DELETE") {
      const file = safeFile(url.searchParams.get("path"));
      delete edits[file];
      writeJson(EDITS_FILE, edits);
      setProgress(file, { edit: false, ready: false });
      return send(res, 200, { ok: true });
    }

    if (p === "/api/render" && req.method === "POST") {
      const job = await startRender(await readBody(req));
      return send(res, 200, { id: job.id });
    }

    if (p === "/api/metadata/write" && req.method === "POST") {
      return send(res, 200, await writeMetadata(await readBody(req)));
    }

    if (p === "/api/job") {
      const job = jobs.get(url.searchParams.get("id"));
      if (!job) throw httpError(404, "Unknown job");
      return send(res, 200, job);
    }

    if (p === "/api/proxy/prepare" && req.method === "POST") {
      const body = await readBody(req);
      return send(res, 200, await prepareProxy(safeFile(body.path)));
    }

    if (p === "/api/proxy") {
      const out = proxyPath(safeFile(url.searchParams.get("path")));
      if (!fs.existsSync(out)) throw httpError(404, "Preview not ready");
      return streamVideo(req, res, out);
    }

    if (p === "/api/file/rename" && req.method === "POST") {
      const body = await readBody(req);
      const src = safeFile(body.path);
      let name = validName(body.name);
      if (!path.extname(name)) name += path.extname(src);
      if (!VIDEO_EXT.has(path.extname(name).toLowerCase()))
        throw httpError(400, "Keep a video extension such as .mp4");
      const dest = path.join(path.dirname(src), name);
      if (fs.existsSync(dest))
        throw httpError(409, "A file with that name already exists");
      fs.renameSync(src, dest);
      moveEdit(src, dest);
      moveTitle(src, dest);
      return send(res, 200, { path: dest });
    }

    if (p === "/api/file/move" && req.method === "POST") {
      const body = await readBody(req);
      const src = safeFile(body.path);
      if (
        !["footage", "broll", "clips"].includes(body.to) ||
        !config.folders[body.to]
      )
        throw httpError(400, "Target folder is not set");
      const destDir = fs.realpathSync(config.folders[body.to]);
      const dest = uniquePath(path.join(destDir, path.basename(src)));
      moveFile(src, dest);
      moveEdit(src, dest);
      moveTitle(src, dest, body.to);
      return send(res, 200, { path: dest });
    }

    if (p === "/api/file/trash" && req.method === "POST") {
      const body = await readBody(req);
      const src = safeFile(body.path);
      const trashDir = path.join(rootOf(src), ".clipdesk-trash");
      fs.mkdirSync(trashDir, { recursive: true });
      const dest = uniquePath(path.join(trashDir, path.basename(src)));
      moveFile(src, dest);
      moveEdit(src, null);
      moveTitle(src, dest);
      return send(res, 200, { path: dest });
    }

    if (p === "/api/file/delete" && req.method === "POST") {
      const body = await readBody(req);
      const src = safeFile(body.path);
      if (body.confirm !== true)
        throw httpError(400, "Permanent delete needs explicit confirmation");
      let cachedProxy;
      try {
        cachedProxy = proxyPath(src);
      } catch (e) {
        /* no preview to drop */
      }
      fs.unlinkSync(src);
      if (cachedProxy) {
        try {
          fs.unlinkSync(cachedProxy);
        } catch (e) {
          /* ignore */
        }
      }
      moveEdit(src, null);
      dropTitle(src);
      return send(res, 200, { path: src });
    }

    throw httpError(404, "Unknown endpoint");
  } catch (e) {
    send(res, e.status || 500, { error: e.message || "Server error" });
  }
});

server.listen(PORT, HOST, () => {
  console.log("Clip Desk running at http://localhost:" + PORT);
});
