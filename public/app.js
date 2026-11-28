"use strict";
/* Clip Desk client. Edit times ("p") are positions on the edited timeline;
   every clip keeps its start/end in the SOURCE file, which is what ffmpeg cuts on save. */

const $ = (s, r = document) => r.querySelector(s);
const enc = encodeURIComponent;
const KEYS = ["footage", "broll", "clips"];
const NAMES = { footage: "Footage", broll: "B-roll", clips: "Clips" };
const MIN_CLIP = 0.001; // 1 ms: the smallest editable slice
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const base = (p) => String(p).split(/[\\/]/).pop();

async function api(url, opts) {
  const r = await fetch(url, opts);
  let j = {};
  try {
    j = await r.json();
  } catch (e) {
    /* no body */
  }
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const post = (url, body) =>
  api(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function fmt(s) {
  s = Math.max(0, s);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return (m < 10 ? "0" : "") + m + ":" + (r < 10 ? "0" : "") + r.toFixed(3);
}
function parseTime(s) {
  const m = String(s)
    .trim()
    .match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
  if (!m) return NaN;
  return (m[1] ? Number(m[1]) * 60 : 0) + Number(m[2]);
}
function fmtShort(s) {
  s = Math.max(0, Math.round(s));
  const m = Math.floor(s / 60),
    r = s % 60;
  return (m < 10 ? "0" : "") + m + ":" + (r < 10 ? "0" : "") + r;
}
function fmtSize(b) {
  if (b >= 1e9) return (b / 1e9).toFixed(1) + " GB";
  if (b >= 1e6) return Math.round(b / 1e6) + " MB";
  return Math.max(1, Math.round(b / 1e3)) + " KB";
}

let toastTimer = null;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.hidden = true;
  }, 3500);
}

// ---------------- state ----------------
const S = {
  view: "editor",
  config: { folders: {} },
  presets: [],
  tab: "footage",
  lists: {},
  scanning: {},
  cur: null,
  info: null,
  ai: null,
  segs: [],
  p: 0,
  sel: 0,
  playSeg: 0,
  history: [],
  playing: false,
  scrubbing: false,
  rate: 1,
  range: null,
  loopRange: false,
  proxy: false,
  bust: 0,
  wave: null,
  zoom: 1,
};
const F = { folder: "broll", filter: "" };
let uid = 0;
const vid = $("#vid");
let raf = 0,
  saveTimer = null;

const PLAY =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';
const PAUSE =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4" height="14" fill="currentColor"/><rect x="14" y="5" width="4" height="14" fill="currentColor"/></svg>';

// ---------------- model helpers ----------------
const newSeg = (start, end, preset, note, silent, gaps) => ({
  id: "s" + ++uid,
  start,
  end,
  preset: preset || "none",
  note: note || "",
  silent: !!silent,
  gaps: (gaps || []).map(([a, b]) => [a, b]),
});
const SILENCE_LEVEL = 0.02; // ~-34dB: quieter than normal room tone
const SILENCE_MIN = 0.25; // seconds
const SILENCE_PAD = 0.12; // leave a little room tone so cuts do not sound sharp

// A clip can keep excluded source spans (removed silence) inside it after a
// merge. These helpers translate between edited time and the remaining source
// spans so those gaps never come back during playback or render.
function segSpans(s) {
  const out = [];
  let p = s.start;
  const gaps = [...(s.gaps || [])].sort((a, b) => a[0] - b[0]);
  for (const [a, b] of gaps) {
    const ga = Math.max(p, Math.min(s.end, a));
    const gb = Math.max(ga, Math.min(s.end, b));
    if (gb > ga + 1e-9) {
      if (ga > p + 1e-9) out.push([p, ga]);
      p = gb;
    }
  }
  if (s.end > p + 1e-9) out.push([p, s.end]);
  return out;
}
const spanLen = (spans) => spans.reduce((a, [x, y]) => a + y - x, 0);
function srcAt(l, off) {
  let left = Math.max(0, off);
  for (const [a, b] of segSpans(l)) {
    const len = b - a;
    if (left <= len + 1e-9) return a + Math.min(len, left);
    left -= len;
  }
  return l.end;
}
function offAt(l, src) {
  let off = 0;
  for (const [a, b] of segSpans(l)) {
    if (src >= a - 1e-9 && src < b - 1e-9) return off + (src - a);
    off += b - a;
  }
  return null; // a removed gap: no edited position
}
function gapsAfter(s, ts) {
  return (s.gaps || [])
    .filter(([, b]) => b > ts + 1e-9)
    .map(([a, b]) => [Math.max(a, ts), b])
    .filter(([a, b]) => b > a + 1e-9);
}
function gapsBefore(s, ts) {
  return (s.gaps || [])
    .filter(([a]) => a < ts - 1e-9)
    .map(([a, b]) => [a, Math.min(b, ts)])
    .filter(([a, b]) => b > a + 1e-9);
}
const preset = (id) =>
  S.presets.find((p) => p.id === id) ||
  S.presets[0] || { id: "none", name: "Original", dot: "#8f9ab0", css: "none" };

function layout() {
  let t = 0;
  return S.segs.map((s) => {
    const len = spanLen(segSpans(s));
    const o = { ...s, len, t0: t, t1: t + len };
    t += len;
    return o;
  });
}
const total = () => layout().reduce((a, l) => a + l.len, 0);
function indexAt(lay, p) {
  for (let i = 0; i < lay.length; i++)
    if (p >= lay[i].t0 - 1e-6 && p < lay[i].t1 - 1e-6) return i;
  return Math.max(0, lay.length - 1);
}
// Reverse of srcAt: where a source time lands on the edited timeline.
function editPosForSource(segs, sourceTime) {
  let t = 0;
  for (const s of segs) {
    for (const [a, b] of segSpans(s)) {
      if (sourceTime < a - 1e-6) return t;
      if (sourceTime <= b + 1e-6)
        return t + Math.min(b - a, Math.max(0, sourceTime - a));
      t += b - a;
    }
  }
  return t;
}
function isFull() {
  return (
    S.cur &&
    S.segs.length === 1 &&
    S.segs[0].start < MIN_CLIP &&
    S.segs[0].end > S.info.duration - MIN_CLIP &&
    !(S.segs[0].gaps || []).length &&
    S.segs[0].preset === "none"
  );
}
const needsRender = () => !!S.cur && (!isFull() || S.rate !== 1);
const isDefault = () => isFull() && !S.segs[0].note;
function descriptionText() {
  return S.segs
    .map((s, i) => {
      const n = String(s.note || "").trim();
      return n ? "Clip " + (i + 1) + ": " + n : "";
    })
    .filter(Boolean)
    .join("\n");
}

function segmentsForRange(all) {
  const lay = layout();
  const tot = total();
  const a = !all && S.range ? Math.max(0, Math.min(tot, S.range.in)) : 0;
  const b = !all && S.range ? Math.max(a, Math.min(tot, S.range.out)) : tot;
  const out = [];
  lay.forEach((l) => {
    const from = srcAt(l, Math.max(a, l.t0) - l.t0);
    const to = srcAt(l, Math.min(b, l.t1) - l.t0);
    segSpans(l).forEach(([x, y]) => {
      const s0 = Math.max(from, x);
      const s1 = Math.min(to, y);
      if (s1 - s0 < MIN_CLIP) return;
      out.push({ start: s0, end: s1, preset: l.preset, note: l.note });
    });
  });
  return out;
}

// ---------------- list / folders ----------------
async function scan(key) {
  S.scanning[key] = true;
  renderNav();
  try {
    const r = await api("/api/scan?folder=" + key);
    r.files.forEach((f) => {
      f.folder = key;
    });
    S.lists[key] = r;
  } catch (e) {
    S.lists[key] = { configured: true, files: [], error: e.message };
  }
  S.scanning[key] = false;
  renderNav();
  renderFolders();
}
const scanAll = () => Promise.all(KEYS.map(scan));

async function applyFolder(key, value) {
  try {
    S.config = await post("/api/config", { folders: { [key]: value } });
  } catch (e) {
    toast(e.message);
    return;
  }
  await scan(key);
  syncPath();
  const n = S.lists[key].files.length;
  const d = S.lists[key].files.filter((f) => f.description).length;
  toast(
    "Found " +
      n +
      " video" +
      (n === 1 ? "" : "s") +
      (d ? " · " + d + " description(s)" : "") +
      " in " +
      NAMES[key],
  );
}

function syncPath() {
  $("#pathInput").value = S.config.folders[S.tab] || "";
  $("#fPath").value = S.config.folders[F.folder] || "";
}

function applyStatus(file, patch) {
  if (!file) return;
  file.status = { ...(file.status || {}), ...patch };
  file.status.done = !!(
    file.status.edit &&
    file.status.description &&
    file.status.ready
  );
}
function renderStatus() {
  const st = S.cur && S.cur.status;
  $("#statusInfo").textContent = st
    ? st.done
      ? "Status: Ready"
      : "Status: edit " +
        (st.edit ? "✓" : "–") +
        " · description " +
        (st.description ? "✓" : "–") +
        " · marked " +
        (st.ready ? "✓" : "–")
    : "";
  $("#aiDescBtn").disabled = !S.cur;
  $("#saveDescBtn").disabled = !S.cur;
  $("#saveDescBakBtn").disabled = !S.cur;
  const b = $("#readyBtn");
  b.disabled = !S.cur;
  b.classList.toggle("on", !!(st && st.ready));
  b.setAttribute("aria-pressed", String(!!(st && st.ready)));
}

function renderNav() {
  $("#tabs").innerHTML = KEYS.map((k) => {
    const n = S.lists[k] ? S.lists[k].files.length : 0;
    return (
      '<button class="tab ' +
      (S.tab === k ? "on" : "") +
      '" data-tab="' +
      k +
      '" aria-pressed="' +
      (S.tab === k) +
      '">' +
      NAMES[k] +
      "<small>" +
      n +
      "</small></button>"
    );
  }).join("");
  const L = S.lists[S.tab];
  const list = $("#list");
  if (S.scanning[S.tab]) {
    list.innerHTML = '<div class="hint">Scanning folder…</div>';
    return;
  }
  if (!L || !L.configured) {
    list.innerHTML =
      '<div class="hint">No folder set for ' +
      NAMES[S.tab] +
      ". Type a path above and press Scan.</div>";
    return;
  }
  if (L.missing) {
    list.innerHTML =
      '<div class="hint err">This folder no longer exists. Check the path.</div>';
    return;
  }
  if (L.error) {
    list.innerHTML = '<div class="hint err">' + esc(L.error) + "</div>";
    return;
  }
  if (!L.files.length) {
    list.innerHTML = '<div class="hint">No videos found in this folder.</div>';
    return;
  }
  list.innerHTML = L.files
    .map((f) => {
      const on = S.cur && S.cur.path === f.path;
      const meta = f.error
        ? "unreadable"
        : (f.title ? f.title + " · " : "") +
          fmtShort(f.duration) +
          (f.width ? " · " + f.height + "p" : "") +
          " · " +
          fmtSize(f.size) +
          (f.description
            ? " · " + f.description.replace(/\s+/g, " ").slice(0, 60)
            : "");
      return (
        '<button class="vrow ' +
        (on ? "on" : "") +
        '" data-path="' +
        esc(f.path) +
        '" aria-pressed="' +
        !!on +
        '"' +
        (f.description ? ' title="' + esc(f.description) + '"' : "") +
        ">" +
        '<img src="/api/thumb?path=' +
        enc(f.path) +
        '" loading="lazy" alt="" onerror="this.style.visibility=\'hidden\'">' +
        '<div class="t"><div class="n">' +
        esc(f.name) +
        '</div><div class="m">' +
        esc(meta) +
        "</div></div>" +
        (f.edited
          ? '<span class="dot" role="img" aria-label="Has saved edits"></span>'
          : "") +
        (f.status && f.status.done
          ? '<span class="badge ok">Ready</span>'
          : f.status && f.status.edit
            ? '<span class="badge">Edit</span>'
            : "") +
        "</button>"
      );
    })
    .join("");
}

// ---------------- opening a video ----------------
function srcUrl() {
  const q = "?path=" + enc(S.cur.path) + "&v=" + S.bust;
  return (S.proxy ? "/api/proxy" : "/api/video") + q;
}

async function openVideo(file) {
  stopPlay();
  let info;
  try {
    info = await api("/api/info?path=" + enc(file.path));
  } catch (e) {
    toast(e.message);
    return;
  }
  S.cur = file;
  S.info = info;
  S.ai = info.ai || (info.edit && info.edit.ai) || null;
  if (info.title) file.title = info.title;
  if (info.status) applyStatus(file, info.status);
  S.range = null;
  S.history = [];
  S.proxy = false;
  S.wave = null;
  S.zoom = 1;
  $("#proxyMsg").hidden = true;
  const stored =
    info.edit && info.edit.segments && info.edit.segments.length
      ? info.edit.segments
      : null;
  S.segs = stored
    ? stored.map((s) =>
        newSeg(
          Math.max(0, s.start),
          Math.min(info.duration, s.end),
          s.preset,
          s.note,
          s.silent,
          s.gaps || [],
        ),
      )
    : [newSeg(0, info.duration, "none", "")];
  // Recover a description embedded in the file if no saved note exists.
  const tag = info.parsedDescription;
  const embeddedText = tag
    ? tag.kind === "notes"
      ? tag.clips.join("\n")
      : info.embeddedDescription
    : "";
  if (
    embeddedText &&
    !S.segs.some((s) => String(s.note || "").trim())
  )
    S.segs[0].note = embeddedText;
  S.p = 0;
  S.sel = 0;
  S.playSeg = 0;
  $("#empty").hidden = true;
  vid.src = srcUrl();
  vid.playbackRate = S.rate;
  renderAll();
  seekEdit(0);
  const opened = file.path;
  api("/api/waveform?path=" + enc(file.path))
    .then((w) => {
      if (S.cur && S.cur.path === opened) {
        S.wave = w;
        drawWave();
      }
    })
    .catch(() => {}); // no audio stream: timeline still works without peaks
}

function closeVideo() {
  stopPlay();
  S.cur = null;
  S.info = null;
  S.segs = [];
  S.range = null;
  S.p = 0;
  S.sel = 0;
  S.wave = null;
  S.zoom = 1;
  $("#track").scrollLeft = 0;
  vid.removeAttribute("src");
  vid.load();
  $("#empty").hidden = false;
  renderAll();
}

vid.addEventListener("loadedmetadata", () => {
  vid.playbackRate = S.rate;
  if (S.cur) seekEdit(S.p);
});
vid.addEventListener("error", () => {
  if (!S.cur) return;
  if (S.proxy) {
    toast("This file cannot be previewed");
    return;
  }
  prepareProxy();
});

async function prepareProxy() {
  S.proxy = true;
  const msg = $("#proxyMsg");
  msg.hidden = false;
  msg.textContent =
    "This format cannot play in the browser. Preparing a preview copy…";
  try {
    const r = await post("/api/proxy/prepare", { path: S.cur.path });
    if (r.id)
      await waitJob(r.id, (p) => {
        msg.textContent =
          "Preparing a preview copy… " + Math.round(p * 100) + "%";
      });
    vid.src = srcUrl();
    msg.hidden = true;
  } catch (e) {
    msg.textContent = "Preview failed: " + e.message;
  }
}

async function waitJob(id, onProgress) {
  for (;;) {
    const j = await api("/api/job?id=" + id);
    if (onProgress) onProgress(j.progress || 0);
    if (j.status === "done") return j;
    if (j.status === "error") throw new Error(j.message || "Job failed");
    await new Promise((r) => setTimeout(r, 400));
  }
}

// ---------------- position, selection, playback ----------------
function seekEdit(p) {
  if (!S.cur || !S.segs.length) return;
  const lay = layout();
  const tot = total();
  p = Math.max(0, Math.min(tot, p));
  S.p = p;
  const i = indexAt(lay, p);
  S.playSeg = i;
  const t = srcAt(lay[i], p - lay[i].t0);
  if (isFinite(t) && vid.readyState > 0) vid.currentTime = t;
  onPos();
}

function onPos() {
  const tot = total();
  const lay = layout();
  const i = lay.length ? indexAt(lay, S.p) : 0;
  $("#playhead").style.left =
    (tot ? Math.min(100, (S.p / tot) * 100) : 0) + "%";
  $("#tcNow").textContent = fmt(S.p);
  if (document.activeElement !== $("#posInput"))
    $("#posInput").value = fmt(S.p);
  const tr = $("#track");
  tr.setAttribute("aria-valuenow", S.p.toFixed(3));
  tr.setAttribute("aria-valuemax", tot.toFixed(3));
  if (i !== S.sel) {
    S.sel = i;
    refreshSelection();
  }
  applyPreview();
}

function jumpClipStart() {
  if (!S.cur || !S.segs.length) return;
  const lay = layout();
  seekEdit(lay[indexAt(lay, S.p)].t0);
}

function jumpClipEnd() {
  if (!S.cur || !S.segs.length) return;
  const lay = layout();
  const l = lay[indexAt(lay, S.p)];
  seekEdit(Math.max(0, Math.min(l.t1 - MIN_CLIP, total() - MIN_CLIP)));
}

function applyPreview() {
  const s = S.segs[S.sel];
  const pr = s ? preset(s.preset) : preset("none");
  vid.style.filter = pr.css;
  const chip = $("#chipPreset");
  chip.hidden = !S.cur;
  chip.innerHTML = '<i style="background:' + pr.dot + '"></i>' + esc(pr.name);
}

function refreshSelection() {
  renderTimeline();
  renderNote();
  renderPresets();
  renderSelInfo();
}

function togglePlay() {
  S.playing ? stopPlay() : play();
}
function play() {
  if (!S.cur) return;
  const end = S.range ? S.range.out : total();
  if (S.range && (S.p < S.range.in - MIN_CLIP || S.p >= end - MIN_CLIP)) {
    seekEdit(S.range.in + MIN_CLIP);
  } else if (!S.range && S.p >= total() - MIN_CLIP) {
    seekEdit(0);
  }
  S.playing = true;
  const p = vid.play();
  if (p && p.catch) p.catch(() => stopPlay());
  updatePlayBtn();
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(loop);
}
function stopPlay() {
  S.playing = false;
  cancelAnimationFrame(raf);
  if (vid.src) vid.pause();
  updatePlayBtn();
}
function loop() {
  if (!S.playing) return;
  const lay = layout();
  let i = Math.min(S.playSeg, lay.length - 1);
  let ct = vid.currentTime;
  if (ct >= lay[i].end - 0.02) {
    if (i + 1 < lay.length) {
      const n = lay[i + 1];
      S.playSeg = i = i + 1;
      if (Math.abs(n.start - ct) > 0.06) vid.currentTime = n.start;
      ct = n.start;
    } else {
      stopPlay();
      seekEdit(Math.max(0, total() - MIN_CLIP));
      return;
    }
  }
  S.p = lay[i].t0 + Math.max(0, ct - lay[i].start);
  if (S.range && S.p >= S.range.out - 0.02) {
    if (S.loopRange) {
      seekEdit(S.range.in + MIN_CLIP);
      raf = requestAnimationFrame(loop);
    } else {
      stopPlay();
      seekEdit(Math.max(0, S.range.out - MIN_CLIP));
    }
    return;
  }
  onPos();
  raf = requestAnimationFrame(loop);
}
function updatePlayBtn() {
  $("#playBtn").innerHTML = S.playing ? PAUSE : PLAY;
}

const MIN_RATE = 0.1,
  MAX_RATE = 16;
const RATE_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 8, 16];
const rateText = (r) => String(Math.round(r * 100) / 100);
function cleanRate(value) {
  const r = Number(value);
  if (!Number.isFinite(r) || r <= 0) return 1;
  return Math.min(MAX_RATE, Math.max(MIN_RATE, Math.round(r * 100) / 100));
}
let rateSaveTimer = null;
function saveRate(rate) {
  clearTimeout(rateSaveTimer);
  rateSaveTimer = setTimeout(async () => {
    try {
      await post("/api/config", { speed: rate });
    } catch (e) {
      toast("Could not save playback speed: " + e.message);
    }
  }, 400);
}
function setRate(rate, opts) {
  const { quiet = false, persist = true } = opts || {};
  S.rate = cleanRate(rate);
  vid.playbackRate = S.rate;
  document.querySelectorAll("#speedBtns [data-rate]").forEach((b) => {
    const on = Number(b.dataset.rate) === S.rate;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  $("#speedInput").value = rateText(S.rate);
  if (persist) saveRate(S.rate);
  if (!quiet)
    toast(
      S.rate === 1 ? "Normal speed" : "Playing at " + rateText(S.rate) + "×",
    );
}
function nudgeRate(dir) {
  const steps = dir > 0 ? RATE_STEPS : [...RATE_STEPS].reverse();
  const next = steps.find((r) =>
    dir > 0 ? r > S.rate + 1e-6 : r < S.rate - 1e-6,
  );
  setRate(next === undefined ? (dir > 0 ? MAX_RATE : MIN_RATE) : next);
}

// ---------------- editing operations ----------------
function snapshot() {
  S.history.push(JSON.stringify({ segs: S.segs, p: S.p }));
  if (S.history.length > 60) S.history.shift();
}

function afterEdit() {
  const lay = layout();
  S.sel = indexAt(lay, S.p);
  S.playSeg = S.sel;
  renderAll();
  scheduleSave();
}

function split() {
  if (!S.cur) return;
  const lay = layout();
  const i = indexAt(lay, S.p);
  const l = lay[i];
  const off = S.p - l.t0;
  if (off < MIN_CLIP || l.len - off < MIN_CLIP) {
    toast("Move the playhead inside the clip to split it");
    return;
  }
  const ts = srcAt(l, off);
  clearRange(true);
  snapshot();
  const s = S.segs[i];
  S.segs.splice(
    i,
    1,
    { ...s, end: ts, gaps: gapsBefore(s, ts) },
    newSeg(ts, s.end, s.preset, s.note, s.silent, gapsAfter(s, ts)),
  );
  afterEdit();
  toast("Split at " + fmt(S.p));
}

function merge() {
  if (!S.cur) return;
  const lay = layout();
  if (lay.length < 2) {
    toast("Need at least two clips to merge");
    return;
  }
  let i = S.sel;
  let j = i + 1;
  if (j >= lay.length) {
    j = i;
    i -= 1;
  }
  const a = S.segs[i],
    b = S.segs[j];
  const note = [String(a.note || "").trim(), String(b.note || "").trim()]
    .filter(Boolean)
    .join("\n");
  // Keep any removed source audio between the clips as an excluded gap.
  const between = b.start > a.end + MIN_CLIP ? [[a.end, b.start]] : [];
  const gaps = [...(a.gaps || []), ...between, ...(b.gaps || [])];
  clearRange(true);
  snapshot();
  S.segs.splice(i, 2, newSeg(a.start, b.end, a.preset, note, false, gaps));
  afterEdit();
  toast("Merged Clip " + (i + 1) + " and Clip " + (j + 1));
}

function deleteLeft() {
  if (!S.cur) return;
  const lay = layout();
  const i = indexAt(lay, S.p);
  const l = lay[i];
  const off = S.p - l.t0;
  if (off < MIN_CLIP) {
    toast("Playhead is at the start of the clip, nothing to remove");
    return;
  }
  if (l.len - off < MIN_CLIP) {
    toast("Move the playhead earlier in the clip");
    return;
  }
  clearRange(true);
  snapshot();
  const ts = srcAt(l, off);
  S.segs[i] = { ...S.segs[i], start: ts, gaps: gapsAfter(l, ts) };
  S.p = l.t0;
  afterEdit();
  toast("Removed " + off.toFixed(3) + "s from the left of Clip " + (i + 1));
}

function deleteRight() {
  if (!S.cur) return;
  const lay = layout();
  const i = indexAt(lay, S.p);
  const l = lay[i];
  const off = S.p - l.t0;
  if (l.len - off < MIN_CLIP) {
    toast("Playhead is at the end of the clip, nothing to remove");
    return;
  }
  if (off < MIN_CLIP) {
    toast("Move the playhead further into the clip");
    return;
  }
  clearRange(true);
  snapshot();
  const ts = srcAt(l, off);
  S.segs[i] = { ...S.segs[i], end: ts, gaps: gapsBefore(l, ts) };
  S.p = l.t0 + Math.max(0, off - MIN_CLIP);
  afterEdit();
  toast(
    "Removed " +
      (l.len - off).toFixed(3) +
      "s from the right of Clip " +
      (i + 1),
  );
}

function undo() {
  const h = S.history.pop();
  if (!h) {
    toast("Nothing to undo");
    return;
  }
  clearRange(true);
  const o = JSON.parse(h);
  S.segs = o.segs;
  S.p = o.p;
  afterEdit();
  seekEdit(o.p);
}

// Split one clip at an edited-timeline position, keeping its silent marker.
function splitAtEdit(p) {
  const lay = layout();
  const i = indexAt(lay, p);
  const l = lay[i];
  const off = p - l.t0;
  if (off < MIN_CLIP || l.len - off < MIN_CLIP) return;
  const s = S.segs[i];
  const ts = srcAt(l, off);
  S.segs.splice(
    i,
    1,
    { ...s, end: ts, gaps: gapsBefore(s, ts) },
    newSeg(ts, s.end, s.preset, s.note, s.silent, gapsAfter(s, ts)),
  );
}

// Button: find quiet runs, split at every boundary, mark those clips silent.
async function isolateSilences() {
  if (!S.cur) return;
  const path = S.cur.path;
  if (!S.wave) {
    toast("Reading audio…");
    try {
      S.wave = await api("/api/waveform?path=" + enc(path));
    } catch (e) {
      toast(e.message);
      return;
    }
  }
  if (S.cur.path !== path) return;
  const wave = S.wave;
  if (!wave.peaks.length) {
    toast("This file has no audio track");
    return;
  }
  const tot = total();
  const lay = layout();
  const interval = 1 / wave.rate;
  // Map source-time peaks onto the edited timeline (skipping cut-out audio).
  const pts = [];
  let si = 0;
  for (let k = 0; k < wave.peaks.length; k++) {
    const st = k * interval;
    while (si < lay.length - 1 && st >= lay[si].end) si++;
    const off = offAt(lay[si], st);
    if (off === null) continue;
    pts.push([lay[si].t0 + off, wave.peaks[k]]);
  }
  const runs = [];
  let open = null;
  for (const [t, amp] of pts) {
    if (amp <= SILENCE_LEVEL) {
      if (!open) open = { a: t, b: t + interval };
      else open.b = t + interval;
    } else if (open) {
      if (open.b - open.a >= SILENCE_MIN) runs.push(open);
      open = null;
    }
  }
  if (open && open.b - open.a >= SILENCE_MIN) runs.push(open);
  if (!runs.length) {
    toast("No silences found (below -34dB for 0.25s or more)");
    return;
  }
  // Keep a little room tone on both sides so the cut is not a hard edit.
  runs.forEach((r) => {
    if (r.b - r.a > SILENCE_PAD * 2 + MIN_CLIP) {
      r.a += SILENCE_PAD;
      r.b -= SILENCE_PAD;
    }
    r.b = Math.min(r.b, tot);
  });
  clearRange(true);
  snapshot();
  runs.forEach((r) => {
    splitAtEdit(r.a);
    splitAtEdit(r.b);
  });
  const after = layout();
  runs.forEach((r) =>
    after.forEach((l, i) => {
      if (l.t1 > r.a + MIN_CLIP && l.t0 < r.b - MIN_CLIP)
        S.segs[i] = { ...S.segs[i], silent: true };
    }),
  );
  afterEdit();
  stepSilence(1, true);
  toast(
    runs.length +
      " silence" +
      (runs.length === 1 ? "" : "s") +
      " isolated · " +
      SILENCE_PAD.toFixed(2) +
      "s padding kept",
  );
}

// Remove the isolated silent clips; neighboring clips keep their room tone.
function dropSilences() {
  if (!S.cur) return;
  const n = S.segs.filter((s) => s.silent).length;
  if (!n) {
    toast("Click Silences first to isolate them");
    return;
  }
  snapshot();
  S.segs = S.segs.filter((s) => !s.silent);
  if (!S.segs.length) S.segs = [newSeg(0, S.info.duration, "none", "")];
  S.p = Math.min(S.p, total());
  clearRange(true);
  afterEdit();
  toast(n + " silence" + (n === 1 ? "" : "s") + " removed");
}

// Select the next/previous isolated silence clip.
function stepSilence(dir, first) {
  const lay = layout();
  const ids = S.segs.map((s, i) => (s.silent ? i : -1)).filter((i) => i >= 0);
  if (!ids.length) {
    toast("No isolated silences yet — click Silences first");
    return;
  }
  let i = first
    ? ids[0]
    : dir > 0
      ? ids.find((j) => lay[j].t0 > S.p + MIN_CLIP) ?? ids[0]
      : [...ids].reverse().find((j) => lay[j].t1 < S.p - MIN_CLIP) ?? ids.at(-1);
  const l = lay[i];
  S.range = { in: l.t0, out: l.t1 };
  seekEdit((l.t0 + l.t1) / 2);
  renderRange();
  renderSelInfo();
  toast(
    "Silence " +
      (ids.indexOf(i) + 1) +
      " of " +
      ids.length +
      " · " +
      fmt(l.t0) +
      "–" +
      fmt(l.t1),
  );
}

// Button: use ffmpeg silencedetect to remove every quiet gap from all kept clips.
async function autoDeleteSilences() {
  if (!S.cur || !S.info) return;
  if (!S.info.hasAudio) {
    toast("This video has no audio track");
    return;
  }
  const path = S.cur.path;
  const btn = $("#autoSilenceBtn");
  const rawDb = Number($("#silenceDb").value);
  const rawMin = Number($("#silenceMin").value);
  const db = Number.isFinite(rawDb) && rawDb < 0 ? rawDb : -38;
  const min = Number.isFinite(rawMin) && rawMin >= 0.05 && rawMin <= 60 ? rawMin : 0.3;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Scanning…";
  try {
    const q =
      "path=" +
      enc(path) +
      "&noise=" +
      enc(db + "dB") +
      "&min=" +
      enc(min);
    const { silences } = await api("/api/silences?" + q);
    if (S.cur.path !== path) return;
    if (!silences.length) {
      toast("No silences found with these settings");
      return;
    }
    const lay = layout();
    const idx = indexAt(lay, S.p);
    const srcTime = lay[idx] ? srcAt(lay[idx], S.p - lay[idx].t0) : 0;
    const before = total();
    const pad = 0.03;
    const keep = 0.08;
    const next = [];
    for (const seg of S.segs) {
      let parts = segSpans(seg).map(([start, end]) => ({ start, end }));
      for (const s of silences) {
        const out = [];
        for (const part of parts) {
          const a = Math.max(part.start, s.start - pad);
          const b = Math.min(part.end, s.end + pad);
          if (b <= a) {
            out.push(part);
            continue;
          }
          if (a - part.start >= keep) out.push({ start: part.start, end: a });
          if (part.end - b >= keep) out.push({ start: b, end: part.end });
        }
        parts = out;
      }
      for (const part of parts)
        if (part.end - part.start >= MIN_CLIP)
          next.push({ ...seg, start: part.start, end: part.end, gaps: [], silent: false });
    }
    const after = next.reduce((sum, s) => sum + s.end - s.start, 0);
    const removed = before - after;
    if (removed < 0.005) {
      toast("No removable silences found");
      return;
    }
    clearRange(true);
    snapshot();
    S.segs = next;
    S.p = editPosForSource(next, srcTime);
    afterEdit();
    seekEdit(S.p);
    toast(
      "Removed " + silences.length + " silence(s) · " + removed.toFixed(3) + "s",
    );
  } catch (e) {
    if (S.cur && S.cur.path === path) toast("Silence scan failed: " + e.message);
  } finally {
    if (S.cur && S.cur.path === path) {
      btn.disabled = false;
      btn.textContent = label;
    }
  }
}

function setIn() {
  if (!S.cur) return;
  const p = S.p;
  const out = S.range ? S.range.out : total();
  if (p >= out - MIN_CLIP) {
    toast("In point must be before the out point");
    return;
  }
  S.range = { in: p, out };
  renderRange();
  renderSelInfo();
  toast("Range starts at " + fmt(p));
}

function setOut() {
  if (!S.cur) return;
  const p = S.p;
  const inn = S.range ? S.range.in : 0;
  if (p <= inn + MIN_CLIP) {
    toast("Out point must be after the in point");
    return;
  }
  S.range = { in: inn, out: p };
  renderRange();
  renderSelInfo();
  toast("Range ends at " + fmt(p));
}

function clearRange(silent) {
  if (!S.range) return;
  S.range = null;
  renderRange();
  renderSelInfo();
  if (!silent) toast("Playing the whole timeline");
}

function toggleLoopRange() {
  S.loopRange = !S.loopRange;
  $("#loopRangeBtn").classList.toggle("on", S.loopRange);
  $("#loopRangeBtn").setAttribute("aria-pressed", String(S.loopRange));
  toast(S.loopRange ? "Range will loop" : "Range plays once");
}

function colonDescription(ai) {
  const c = ai || {
    emotions: [],
    emotional_description: "",
    narration_fit: [],
  };
  const sentence = (s) => (s ? (/[.!?]$/.test(s) ? s : s + ".") : "");
  return (
    "Feeling: " +
    sentence(c.emotional_description) +
    " Emotions: " +
    (c.emotions || []).join(", ") +
    " Narration: " +
    (c.narration_fit || []).join(" / ")
  );
}

function renderAiState() {
  $("#aiState").textContent = S.ai ? "AI JSON ready to embed" : "";
}

async function generateAiDescription() {
  if (!S.cur) return toast("Open a video first");
  const description = descriptionText();
  if (!description) return toast("Write a note first");
  const b = $("#aiDescBtn");
  b.disabled = true;
  b.textContent = "Thinking…";
  try {
    const ai = await post("/api/describe-ai", { description });
    S.ai = ai;
    await post("/api/progress", { path: S.cur.path, ai });
    snapshot();
    S.segs[S.sel].note = ai.emotional_description;
    afterEdit();
    toast("AI description ready");
  } catch (e) {
    toast(e.message);
  } finally {
    b.disabled = false;
    b.textContent = "AI description";
    renderAiState();
  }
}

async function saveAiDescription(backup) {
  if (!S.cur) return toast("Open a video first");
  const ai = S.ai || {
    emotions: [],
    emotional_description: descriptionText(),
    narration_fit: [],
  };
  const path = S.cur.path;
  dialog(
    '<h2>Saving description into the file</h2><p class="muted">Stream-copying metadata…</p>',
    {},
    { locked: true },
  );
  try {
    await post("/api/metadata/write", {
      path,
      description: colonDescription(ai),
      ai,
      mode: "overwrite",
      backup: !!backup,
      confirmOverwrite: true,
    });
    closeDialog();
    await scanAll();
    const fresh = findFile(path);
    if (fresh) await openVideo(fresh);
    toast("Description saved into the file");
  } catch (e) {
    dialog(
      '<h2>Save failed</h2><p class="err">' +
        esc(e.message) +
        '</p><div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Close</button></div>',
      { cancel: closeDialog },
    );
  }
}

async function toggleReady() {
  if (!S.cur) return;
  const ready = !(S.cur.status && S.cur.status.ready);
  try {
    const rec = await post("/api/progress", {
      path: S.cur.path,
      ready,
    });
    applyStatus(S.cur, rec);
    const f = findFile(S.cur.path);
    if (f) applyStatus(f, rec);
    renderNav();
    renderStatus();
    toast(S.cur.status.done ? "Clip is ready" : "Ready marker updated");
  } catch (e) {
    toast(e.message);
  }
}

function setPreset(id) {
  if (!S.cur) return;
  snapshot();
  S.segs[S.sel] = { ...S.segs[S.sel], preset: id };
  afterEdit();
}
function applyAll() {
  if (!S.cur) return;
  const id = S.segs[S.sel].preset;
  snapshot();
  S.segs = S.segs.map((s) => ({ ...s, preset: id }));
  afterEdit();
  toast("Applied " + preset(id).name + " to every clip");
}

function scheduleSave() {
  clearTimeout(saveTimer);
  const file = S.cur;
  if (!file) return;
  const path = file.path;
  const segs = S.segs.map((s) => ({
    start: s.start,
    end: s.end,
    preset: s.preset,
    note: s.note,
    silent: !!s.silent,
    gaps: s.gaps || [],
  }));
  const ai = S.ai;
  const def = isDefault() && !ai;
  file.edited = !def;
  applyStatus(file, { edit: !def });
  saveTimer = setTimeout(async () => {
    try {
      if (def) await api("/api/edit?path=" + enc(path), { method: "DELETE" });
      else
        await api("/api/edit", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path, segments: segs, ai }),
        });
      renderNav();
    } catch (e) {
      /* the file may have been moved; ignore */
    }
  }, 500);
}

// ---------------- rendering ----------------
function renderAll() {
  renderHeader();
  renderNav();
  renderTimeline();
  renderNote();
  renderPresets();
  renderSelInfo();
  renderControls();
  renderStatus();
  onPos();
  updatePlayBtn();
}

function renderHeader() {
  const c = S.cur;
  const title = c && (c.title || base(c.name));
  $("#crumb").innerHTML = c
    ? esc(NAMES[c.folder] || "") +
      " / <b>" +
      esc(title) +
      "</b> " +
      '<span class="muted small">' +
      esc(c.name) +
      "</span>"
    : "";
  $("#pill").hidden = !needsRender();
  $("#chipName").hidden = !c;
  if (c) $("#chipName").textContent = title;
}

function renderControls() {
  const on = !!S.cur;
  [
    "#splitBtn",
    "#mergeBtn",
    "#silenceBtn",
    "#dropSilBtn",
    "#silPrevBtn",
    "#silNextBtn",
    "#silenceDb",
    "#silenceMin",
    "#autoSilenceBtn",
    "#delLeftBtn",
    "#delRightBtn",
    "#setInBtn",
    "#setOutBtn",
    "#clearRangeBtn",
    "#loopRangeBtn",
    "#playBtn",
    "#applyAll",
    "#titleBtn",
    "#descBtn",
    "#saveAsBtn",
    "#saveBtn",
    "#undoBtn",
  ].forEach((s) => {
    $(s).disabled = !on;
  });
  $("#loopRangeBtn").classList.toggle("on", S.loopRange);
  $("#loopRangeBtn").setAttribute("aria-pressed", String(S.loopRange));
  document.querySelectorAll("#speedBtns button, #speedInput").forEach((el) => {
    el.disabled = !on;
  });
  $("#note").disabled = !on;
}

function renderTimeline() {
  const lay = layout();
  const tot = total();
  const inner = $("#tlInner");
  inner.style.width = S.zoom * 100 + "%";
  $("#zoomLevel").textContent = Number(S.zoom.toFixed(2)) + "×";
  $("#tlTotal").textContent = fmt(tot);
  $("#tcTotal").textContent = fmt(tot);
  $("#segs").innerHTML = lay
    .map((s, i) => {
      const pr = preset(s.preset);
      return (
        '<div class="seg ' +
        (i === S.sel ? "on" : "") +
        (s.silent ? " silent" : "") +
        '" style="flex:' +
        s.len +
        ' 1 0%"><b>Clip ' +
        (i + 1) +
        '</b><span class="d">' +
        fmtShort(s.len) +
        '</span><span class="p"><i style="background:' +
        pr.dot +
        '"></i>' +
        esc(pr.name) +
        (s.silent ? " · silence" : "") +
        (s.note ? " · note" : "") +
        "</span></div>"
      );
    })
    .join("");
  // Keep ruler labels roughly 110px apart at any zoom level.
  const want = tot ? 110 * tot / Math.max(1, inner.clientWidth) : 10;
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find((s) => s >= want) || Math.ceil(want / 3600) * 3600;
  let ticks = "";
  for (let t = 0; t < tot; t += step)
    ticks +=
      '<div class="tick" style="left:' +
      (t / tot) * 100 +
      '%">' +
      fmtShort(t) +
      "</div>";
  $("#ruler").innerHTML = ticks;
  renderRange();
  drawWave();
  renderHeader();
}

// Draw audio peaks on the edited timeline, skipping cut-out sections.
function drawWave() {
  const cv = $("#wave");
  const w = $("#tlInner").clientWidth;
  const h = cv.clientHeight;
  const wave = S.wave;
  const tot = total();
  if (!wave || !wave.rate || !wave.peaks.length || !tot || !w) {
    cv.hidden = true;
    return;
  }
  cv.hidden = false;
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(w * dpr);
  cv.height = Math.round(h * dpr);
  const cx = cv.getContext("2d");
  cx.setTransform(dpr, 0, 0, dpr, 0, 0);
  cx.clearRect(0, 0, w, h);
  cx.fillStyle = "#2f3848";
  cx.fillRect(0, h / 2, w, 1);
  cx.fillStyle = "#4fd8c8";
  const lay = layout();
  const pxSec = w / tot;
  const interval = 1 / wave.rate;
  const bar = Math.max(1, Math.min(6, pxSec * interval));
  let si = 0;
  for (let k = 0; k < wave.peaks.length; k++) {
    const st = k * interval;
    while (si < lay.length - 1 && st >= lay[si].end) si++;
    const off = offAt(lay[si], st);
    if (off === null) continue;
    const x = ((lay[si].t0 + off) / tot) * w;
    const bh = Math.max(1, wave.peaks[k] * (h - 4));
    cx.fillRect(x, (h - bh) / 2, bar, bh);
  }
}

function zoomBy(factor) {
  if (!S.cur) return;
  const tr = $("#track");
  const tot = total();
  const ratio = tot ? S.p / tot : 0;
  const anchor = ratio * $("#tlInner").clientWidth - tr.scrollLeft;
  S.zoom = Math.max(1, Math.min(64, S.zoom * factor));
  renderTimeline();
  tr.scrollLeft = Math.max(0, ratio * $("#tlInner").clientWidth - anchor);
  onPos();
}

function renderRange() {
  const el = $("#range");
  const tot = total();
  if (!S.cur || !S.range || tot <= 0) {
    el.hidden = true;
    return;
  }
  const a = Math.max(0, Math.min(tot - MIN_CLIP, S.range.in));
  const b = Math.max(a + MIN_CLIP, Math.min(tot, S.range.out));
  S.range.in = a;
  S.range.out = b;
  el.hidden = false;
  el.style.left = (a / tot) * 100 + "%";
  el.style.width = ((b - a) / tot) * 100 + "%";
  el.innerHTML =
    '<b class="l">' + fmt(a) + '</b><b class="r">' + fmt(b) + "</b>";
}

function renderNote() {
  const s = S.segs[S.sel];
  $("#note").value = s ? s.note : "";
  $("#noteFor").textContent = s ? "Clip " + (S.sel + 1) : "clip";
  $("#noteCount").textContent = (s ? s.note.length : 0) + " chars";
  renderAiState();
}

function renderSelInfo() {
  const lay = layout();
  const l = lay[S.sel];
  $("#presetFor").textContent = l ? "Clip " + (S.sel + 1) : "clip";
  $("#selInfo").textContent = l
    ? "Clip " +
      (S.sel + 1) +
      " of " +
      lay.length +
      " selected" +
      (S.range ? " · playing " + fmt(S.range.in) + "–" + fmt(S.range.out) : "")
    : "";
  $("#toolHint").innerHTML = l
    ? "Acts on <b>Clip " +
      (S.sel + 1) +
      '</b> <span class="mono">' +
      fmtShort(l.t0) +
      " to " +
      fmtShort(l.t1) +
      "</span> at the playhead"
    : "Open a video to start";
}

function renderPresets() {
  const s = S.segs[S.sel];
  const thumb = S.cur ? "/api/thumb?path=" + enc(S.cur.path) : "";
  $("#presets").innerHTML = S.presets
    .map(
      (p) =>
        '<button class="preset ' +
        (s && s.preset === p.id ? "on" : "") +
        '" data-preset="' +
        p.id +
        '" aria-pressed="' +
        !!(s && s.preset === p.id) +
        '"' +
        (S.cur ? "" : " disabled") +
        ">" +
        '<div class="sw">' +
        (thumb
          ? '<img alt="" src="' + thumb + '" style="filter:' + p.css + '">'
          : "") +
        "</div><span>" +
        esc(p.name) +
        "</span></button>",
    )
    .join("");
}

// ---------------- save dialog ----------------
let dlgHandlers = {};
function dialog(html, handlers, opts) {
  dlgHandlers = handlers || {};
  const host = $("#dialogHost");
  host.innerHTML =
    '<div class="overlay"><div class="dlg" role="dialog" aria-modal="true">' +
    html +
    "</div></div>";
  host.dataset.locked = opts && opts.locked ? "1" : "";
  const f = host.querySelector("[data-focus]");
  if (f) f.focus();
}
function closeDialog() {
  $("#dialogHost").innerHTML = "";
  dlgHandlers = {};
}

function showShortcuts() {
  const rows = [
    ["Space", "Play / pause (works anywhere, even with a button focused)"],
    ["S / M", "Split / merge selected clip"],
    ["Silences button", "Split at every quiet gap and isolate those clips"],
    ["Auto delete button", "Remove all quiet gaps with ffmpeg using the Silence/Min settings"],
    [", / .", "Select previous / next isolated silence"],
    ["Q / W", "Delete left / right of playhead"],
    ["I / O", "Set range in / out"],
    ["R / L", "Clear range / toggle loop"],
    ["K", "Toggle Ready marker"],
    ["A", "Apply selected filter to all clips"],
    ["[ / ]", "Slower / faster preview and export speed"],
    ["← / →", "Step one frame (Shift = 1s, Alt = 1ms)"],
    ["↑ / ↓", "Jump to clip start / end"],
    ["Ctrl/Cmd + / -", "Zoom the timeline in / out around the playhead"],
    ["Ctrl/Cmd+Z", "Undo last edit"],
    ["Ctrl/Cmd+S", "Save to disk"],
    ["Ctrl/Cmd+Shift+S", "Save as new clip"],
    ["G / D / B", "AI description / Save description / Save with backup"],
    ["T / E", "Embed title / embed description"],
    ["V / F", "Toggle views / focus folder path"],
    ["?", "This shortcut list"],
  ];
  dialog(
    '<h2>Keyboard shortcuts</h2><div class="keys-grid">' +
      rows
        .map(
          ([key, label]) =>
            '<span class="key">' +
            esc(key) +
            '</span><span class="muted small">' +
            esc(label) +
            "</span>",
        )
        .join("") +
      '</div><div class="dlg-actions"><button class="btn primary" data-act="cancel" data-focus>Close</button></div>',
    { cancel: closeDialog },
  );
}

$("#dialogHost").addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (b && dlgHandlers[b.dataset.act]) dlgHandlers[b.dataset.act](b);
});
$("#dialogHost").addEventListener("submit", (e) => {
  e.preventDefault();
  if (dlgHandlers.submit) dlgHandlers.submit(e.target);
});
document.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    $("#dialogHost").innerHTML &&
    !$("#dialogHost").dataset.locked
  )
    closeDialog();
});

function deleteFile() {
  if (!S.cur) {
    toast("Open a video first");
    return;
  }
  stopPlay();
  const path = S.cur.path;
  dialog(
    "<h2>Delete this file permanently?</h2>" +
      '<div class="pathbox">' +
      esc(path) +
      "</div>" +
      '<p class="err small">This deletes the video from disk, not to trash. It cannot be undone, and any saved edits for this file will be discarded.</p>' +
      '<div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Cancel</button><button class="btn warn" data-act="ok">Delete permanently</button></div>',
    {
      cancel: closeDialog,
      ok: () => {
        closeDialog();
        post("/api/file/delete", { path, confirm: true })
          .then(() => {
            clearTimeout(saveTimer);
            closeVideo();
            toast("Deleted " + base(path));
            return scanAll();
          })
          .catch((e) => toast(e.message));
      },
    },
  );
}

function openSave() {
  if (!S.cur) {
    toast("Open a video first");
    return;
  }
  if (!needsRender()) {
    toast(
      "Nothing to render yet. Notes are saved automatically; cuts and filters get written into the file on save.",
    );
    return;
  }
  stopPlay();
  const nFilters = S.segs.filter((s) => s.preset !== "none").length;
  const hasNotes = !!descriptionText();
  const ext = S.cur.path.slice(S.cur.path.lastIndexOf("."));
  const bak = base(S.cur.path).replace(/\.[^.]+$/, "") + ".bak" + ext;
  dialog(
    "<h2>Overwrite the original file?</h2>" +
      '<p class="muted">Clip Desk needs your permission to replace this file on disk with the edited version.</p>' +
      '<div class="pathbox">' +
      esc(S.cur.path) +
      "</div>" +
      '<div class="facts"><span>' +
      S.segs.length +
      " clip" +
      (S.segs.length === 1 ? "" : "s") +
      "</span><span>New length " +
      fmtShort(total() / S.rate) +
      " (was " +
      fmtShort(S.info.duration) +
      ")</span><span>Filters on " +
      nFilters +
      " clip" +
      (nFilters === 1 ? "" : "s") +
      "</span></div>" +
      (S.rate === 1
        ? ""
        : '<p class="muted small">Saved at ' +
          rateText(S.rate) +
          "× speed; audio pitch is preserved.</p>") +
      '<label class="check"><input type="checkbox" id="bakChk">Keep a backup copy next to it (' +
      esc(bak) +
      ")</label>" +
      (hasNotes
        ? '<p class="muted small">Clip notes are written into the file\'s description tag.</p>'
        : "") +
      '<p class="err small">Without a backup, the original cannot be restored. The video is re-encoded, so saving takes a while on long files.</p>' +
      '<div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Cancel</button><button class="btn" data-act="copy">Save as new file</button><button class="btn warn" data-act="over">Overwrite file</button></div>',
    {
      cancel: closeDialog,
      copy: () => doRender("copy", false),
      over: () => doRender("overwrite", $("#bakChk").checked),
    },
  );
}

async function doRender(mode, backup) {
  const file = S.cur;
  const path = file.path;
  // Overwrite writes the whole edit; Save As honours the selected range.
  const segments = segmentsForRange(mode !== "copy");
  dialog(
    '<h2>Rendering with ffmpeg</h2><p class="muted" id="rProg">Starting…</p><div class="bar"><i id="rBar"></i></div><p class="muted small">Keep this tab open until it finishes.</p>',
    {},
    { locked: true },
  );
  try {
    const { id } = await post("/api/render", {
      path,
      segments,
      mode,
      backup,
      speed: S.rate,
      ai: S.ai,
      confirmOverwrite: mode === "overwrite",
    });
    const job = await waitJob(id, (p) => {
      const bar = $("#rBar");
      if (bar) bar.style.width = Math.round(p * 100) + "%";
      const t = $("#rProg");
      if (t) t.textContent = Math.round(p * 100) + "% done";
    });
    closeDialog();
    await scanAll();
    if (mode === "overwrite") {
      toast(
        "Saved. Original overwritten" +
          (job.backup ? ", backup kept as " + base(job.backup) : ""),
      );
      S.bust = Date.now();
      const fresh = findFile(path);
      if (fresh) await openVideo(fresh);
      else closeVideo();
    } else {
      toast("Saved as " + base(job.output));
    }
  } catch (e) {
    dialog(
      '<h2>Save failed</h2><p class="err">' +
        esc(e.message) +
        '</p><p class="muted">Your original file was not changed.</p><div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Close</button></div>',
      { cancel: closeDialog },
    );
  }
}

function saveAs() {
  if (!S.cur) {
    toast("Open a video first");
    return;
  }
  const segments = segmentsForRange();
  if (!segments.length) {
    toast("Nothing to save in this range");
    return;
  }
  stopPlay();
  const dur = segments.reduce((a, s) => a + (s.end - s.start), 0) / S.rate;
  const what = S.range ? "the selected range" : "the whole edited timeline";
  dialog(
    "<h2>Save as a new clip?</h2>" +
      '<p class="muted">This saves ' +
      what +
      " to a separate file. The original stays untouched.</p>" +
      '<div class="facts"><span>' +
      segments.length +
      " clip" +
      (segments.length === 1 ? "" : "s") +
      "</span><span>New length " +
      fmtShort(dur) +
      "</span></div>" +
      (S.rate === 1
        ? ""
        : '<p class="muted small">Saved at ' +
          rateText(S.rate) +
          "× speed; audio pitch is preserved.</p>") +
      '<div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Cancel</button><button class="btn primary" data-act="ok">Save clip</button></div>',
    {
      cancel: closeDialog,
      ok: () => runSaveAs(S.cur.path, segments),
    },
  );
}

async function runSaveAs(path, segments) {
  dialog(
    '<h2>Rendering new clip</h2><p class="muted">Saving to a new file…</p><p class="muted small">Keep this tab open until it finishes.</p>',
    {},
    { locked: true },
  );
  try {
    const { id } = await post("/api/render", {
      path,
      segments,
      mode: "copy",
      speed: S.rate,
      ai: S.ai,
      allowUnchanged: true,
    });
    const job = await waitJob(id);
    closeDialog();
    await scanAll();
    toast("Saved as " + base(job.output));
  } catch (e) {
    dialog(
      '<h2>Save failed</h2><p class="err">' +
        esc(e.message) +
        '</p><p class="muted">Your original file was not changed.</p><div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Close</button></div>',
      { cancel: closeDialog },
    );
  }
}

async function embedTitle(mode, backup) {
  const file = S.cur;
  const path = file.path;
  const title = file.title || base(path);
  dialog(
    '<h2>Writing title into the file</h2><p class="muted">Stream-copying metadata…</p><p class="muted small">Video and audio streams are copied unchanged; nothing is re-encoded.</p>',
    {},
    { locked: true },
  );
  try {
    const out = await post("/api/metadata/write", {
      path,
      title,
      mode,
      backup,
      confirmOverwrite: mode === "overwrite",
    });
    closeDialog();
    await scanAll();
    if (mode === "overwrite") {
      S.bust = Date.now();
      const fresh = findFile(path);
      if (fresh) await openVideo(fresh);
      toast("Embedded title " + title);
    } else {
      toast("Saved as " + base(out.path));
    }
  } catch (e) {
    dialog(
      '<h2>Could not write title</h2><p class="err">' +
        esc(e.message) +
        '</p><div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Close</button></div>',
      { cancel: closeDialog },
    );
  }
}

function openTitle() {
  if (!S.cur) {
    toast("Open a video first");
    return;
  }
  stopPlay();
  const path = S.cur.path;
  const title = S.cur.title || base(path);
  const embedded = S.info && S.info.embeddedTitle;
  const ext = path.slice(path.lastIndexOf("."));
  const bak = base(path).replace(/\.[^.]+$/, "") + ".bak" + ext;
  dialog(
    "<h2>Embed title in file metadata?</h2>" +
      '<p class="muted">This title comes from the folder\'s count. The tag is written with a stream copy, so picture and sound stay untouched.</p>' +
      '<div class="facts"><span>' +
      esc(title) +
      "</span><span>" +
      (embedded ? "Current file tag: " + esc(embedded) : "No title tag yet") +
      "</span></div>" +
      '<label class="check"><input type="checkbox" id="mBakChk"> Keep a backup copy next to it (' +
      esc(bak) +
      ")</label>" +
      '<p class="err small">Without a backup, the original cannot be restored.</p>' +
      '<div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Cancel</button><button class="btn" data-act="copy">Save as new file</button><button class="btn warn" data-act="over">Overwrite file</button></div>',
    {
      cancel: closeDialog,
      copy: () => embedTitle("copy", false),
      over: () => embedTitle("overwrite", $("#mBakChk").checked),
    },
  );
}

async function embedDescription(mode, backup) {
  const file = S.cur;
  const path = file.path;
  const description = descriptionText();
  const count = S.segs.filter((s) => String(s.note || "").trim()).length;
  dialog(
    '<h2>Writing description into the file</h2><p class="muted">Stream-copying metadata…</p><p class="muted small">Video and audio streams are copied unchanged; nothing is re-encoded.</p>',
    {},
    { locked: true },
  );
  try {
    const out = await post("/api/metadata/write", {
      path,
      description,
      mode,
      backup,
      confirmOverwrite: mode === "overwrite",
    });
    closeDialog();
    await scanAll();
    if (mode === "overwrite") {
      S.bust = Date.now();
      const fresh = findFile(path);
      if (fresh) await openVideo(fresh);
      toast(
        "Embedded description from " +
          count +
          " clip note" +
          (count === 1 ? "" : "s"),
      );
    } else {
      toast("Saved as " + base(out.path));
    }
  } catch (e) {
    dialog(
      '<h2>Could not write description</h2><p class="err">' +
        esc(e.message) +
        '</p><div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Close</button></div>',
      { cancel: closeDialog },
    );
  }
}

function openDescription() {
  if (!S.cur) {
    toast("Open a video first");
    return;
  }
  const description = descriptionText();
  if (!description) {
    toast("Write a note on at least one clip first");
    return;
  }
  stopPlay();
  const path = S.cur.path;
  const embedded = S.info && S.info.embeddedDescription;
  const ext = path.slice(path.lastIndexOf("."));
  const bak = base(path).replace(/\.[^.]+$/, "") + ".bak" + ext;
  const preview =
    description.length > 240 ? description.slice(0, 240) + "…" : description;
  dialog(
    "<h2>Embed description in file metadata?</h2>" +
      '<p class="muted">Built from your clip notes and written into the file with a stream copy, so picture and sound stay untouched.</p>' +
      '<pre class="pathbox">' +
      esc(preview) +
      "</pre>" +
      '<div class="facts"><span>' +
      S.segs.filter((s) => String(s.note || "").trim()).length +
      " note(s)</span><span>" +
      (embedded
        ? "Current file tag: " + esc(embedded)
        : "No description tag yet") +
      "</span></div>" +
      '<label class="check"><input type="checkbox" id="dBakChk"> Keep a backup copy next to it (' +
      esc(bak) +
      ")</label>" +
      '<p class="err small">Without a backup, the original cannot be restored.</p>' +
      '<div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Cancel</button><button class="btn" data-act="copy">Save as new file</button><button class="btn warn" data-act="over">Overwrite file</button></div>',
    {
      cancel: closeDialog,
      copy: () => embedDescription("copy", false),
      over: () => embedDescription("overwrite", $("#dBakChk").checked),
    },
  );
}

function findFile(path) {
  for (const k of KEYS) {
    const f = S.lists[k] && S.lists[k].files.find((x) => x.path === path);
    if (f) return f;
  }
  return null;
}

// ---------------- folders admin ----------------
function renderFolders() {
  $("#folderCards").innerHTML = KEYS.map((k) => {
    const L = S.lists[k];
    const files = L ? L.files : [];
    const bytes = files.reduce((a, f) => a + f.size, 0);
    const path = S.config.folders[k];
    const ok = path && L && !L.missing && !L.error;
    const desc = {
      footage: "Raw source files you edit",
      broll: "Cutaway shots to drop over footage",
      clips: "Finished clips cut from your edits",
    }[k];
    return (
      '<button class="fcard ' +
      (F.folder === k ? "on" : "") +
      '" data-folder="' +
      k +
      '" aria-pressed="' +
      (F.folder === k) +
      '">' +
      '<div class="h"><span>' +
      NAMES[k] +
      '</span><span class="badge ' +
      (ok ? "" : "off") +
      '">' +
      (ok ? "Connected" : path ? "Missing" : "Not set") +
      "</span></div>" +
      '<span class="muted">' +
      desc +
      '</span><span class="mono small">' +
      esc(path || "No path yet") +
      "</span>" +
      '<span class="muted small">' +
      files.length +
      " videos · " +
      fmtSize(bytes) +
      "</span></button>"
    );
  }).join("");
  $("#fPathLabel").textContent = NAMES[F.folder] + " folder path";
  const L = S.lists[F.folder];
  const q = F.filter.trim().toLowerCase();
  const files = (L ? L.files : []).filter(
    (f) => !q || f.name.toLowerCase().includes(q),
  );
  let html =
    '<div class="trow head"><span>Name</span><span>Length</span><span>Size</span><span>Actions</span></div>';
  if (!files.length)
    html +=
      '<div class="hint">' +
      (L && L.configured
        ? "No videos to show."
        : "Set a path above to list videos here.") +
      "</div>";
  html += files
    .map((f) => {
      const moves = KEYS.filter((k) => k !== F.folder && S.config.folders[k])
        .map(
          (k) =>
            '<button class="btn" data-fa="move" data-to="' +
            k +
            '" data-path="' +
            esc(f.path) +
            '">To ' +
            NAMES[k] +
            "</button>",
        )
        .join("");
      return (
        '<div class="trow"><div class="nm"><img loading="lazy" alt="" src="/api/thumb?path=' +
        enc(f.path) +
        '" onerror="this.style.visibility=\'hidden\'"><span>' +
        (f.title ? esc(f.title) + " · " : "") +
        esc(f.name) +
        "</span></div>" +
        '<span class="mono small">' +
        fmtShort(f.duration) +
        '</span><span class="mono small">' +
        fmtSize(f.size) +
        "</span>" +
        '<div class="acts"><button class="btn" data-fa="edit" data-path="' +
        esc(f.path) +
        '">Edit</button><button class="btn" data-fa="rename" data-path="' +
        esc(f.path) +
        '">Rename</button>' +
        moves +
        '<button class="btn danger" data-fa="trash" data-path="' +
        esc(f.path) +
        '">Trash</button></div></div>'
      );
    })
    .join("");
  $("#fTable").innerHTML = html;
}

function afterFileOp(oldPath) {
  if (S.cur && S.cur.path === oldPath) closeVideo();
  return scanAll();
}

$("#fTable").addEventListener("click", (e) => {
  const b = e.target.closest("[data-fa]");
  if (!b) return;
  const path = b.dataset.path;
  const f = findFile(path);
  if (!f) return;
  const act = b.dataset.fa;
  if (act === "edit") {
    S.tab = f.folder;
    syncPath();
    setView("editor");
    openVideo(f);
  }
  if (act === "rename") {
    dialog(
      '<h2>Rename file</h2><form id="rnForm"><input type="text" id="rnInput" style="width:100%" value="' +
        esc(base(path)) +
        '" data-focus></form><div class="dlg-actions"><button class="btn" data-act="cancel">Cancel</button><button class="btn primary" data-act="ok">Rename</button></div>',
      {
        cancel: closeDialog,
        ok: () => doRename(path),
        submit: () => doRename(path),
      },
    );
  }
  if (act === "move") {
    post("/api/file/move", { path, to: b.dataset.to })
      .then(() => {
        toast("Moved to " + NAMES[b.dataset.to]);
        return afterFileOp(path);
      })
      .catch((err) => toast(err.message));
  }
  if (act === "trash") {
    dialog(
      '<h2>Move to trash?</h2><div class="pathbox">' +
        esc(path) +
        '</div><p class="muted">The file is moved into a .clipdesk-trash folder inside this folder. Nothing is permanently deleted.</p><div class="dlg-actions"><button class="btn" data-act="cancel" data-focus>Cancel</button><button class="btn warn" data-act="ok">Move to trash</button></div>',
      {
        cancel: closeDialog,
        ok: () => {
          closeDialog();
          post("/api/file/trash", { path })
            .then(() => {
              toast("Moved to trash");
              return afterFileOp(path);
            })
            .catch((err) => toast(err.message));
        },
      },
    );
  }
});

function doRename(path) {
  const name = $("#rnInput").value;
  post("/api/file/rename", { path, name })
    .then(() => {
      closeDialog();
      toast("Renamed");
      return afterFileOp(path);
    })
    .catch((err) => toast(err.message));
}

$("#folderCards").addEventListener("click", (e) => {
  const b = e.target.closest("[data-folder]");
  if (!b) return;
  F.folder = b.dataset.folder;
  syncPath();
  renderFolders();
});
$("#fSave").addEventListener("click", () =>
  applyFolder(F.folder, $("#fPath").value),
);
$("#fPath").addEventListener("keydown", (e) => {
  if (e.key === "Enter") applyFolder(F.folder, $("#fPath").value);
});
$("#fFilter").addEventListener("input", (e) => {
  F.filter = e.target.value;
  renderFolders();
});

// ---------------- wiring ----------------
function setView(v) {
  S.view = v;
  $("#editorView").hidden = v !== "editor";
  $("#foldersView").hidden = v !== "folders";
  $("#viewEditor").classList.toggle("on", v === "editor");
  $("#viewFolders").classList.toggle("on", v === "folders");
  $("#viewEditor").setAttribute("aria-pressed", v === "editor");
  $("#viewFolders").setAttribute("aria-pressed", v === "folders");
  $("#undoBtn").hidden =
    $("#saveBtn").hidden =
    $("#saveAsBtn").hidden =
    $("#titleBtn").hidden =
    $("#descBtn").hidden =
    $("#deleteBtn").hidden =
      v !== "editor";
  if (v === "folders") {
    stopPlay();
    renderFolders();
    syncPath();
  }
}
$("#helpBtn").addEventListener("click", showShortcuts);
$("#viewEditor").addEventListener("click", () => setView("editor"));
$("#viewFolders").addEventListener("click", () => setView("folders"));

$("#tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tab]");
  if (!b) return;
  S.tab = b.dataset.tab;
  syncPath();
  renderNav();
});
$("#list").addEventListener("click", (e) => {
  const b = e.target.closest("[data-path]");
  if (!b) return;
  const f = findFile(b.dataset.path);
  if (f) openVideo(f);
});
$("#scanBtn").addEventListener("click", () =>
  applyFolder(S.tab, $("#pathInput").value),
);
$("#pathInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") applyFolder(S.tab, $("#pathInput").value);
});

$("#playBtn").addEventListener("click", togglePlay);
$("#posInput").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const p = parseTime($("#posInput").value);
  if (!Number.isFinite(p))
    return toast("Enter a time like 12.345 or 01:02.345");
  seekEdit(p);
  $("#posInput").blur();
});
$("#speedBtns").addEventListener("click", (e) => {
  const b = e.target.closest("[data-rate]");
  if (b) setRate(b.dataset.rate);
});
$("#speedInput").addEventListener("change", () => {
  const raw = $("#speedInput").value;
  setRate(raw === "" ? 1 : raw);
});
$("#splitBtn").addEventListener("click", split);
$("#mergeBtn").addEventListener("click", merge);
$("#silenceBtn").addEventListener("click", isolateSilences);
$("#autoSilenceBtn").addEventListener("click", autoDeleteSilences);
$("#dropSilBtn").addEventListener("click", dropSilences);
$("#silPrevBtn").addEventListener("click", () => stepSilence(-1));
$("#silNextBtn").addEventListener("click", () => stepSilence(1));
$("#delLeftBtn").addEventListener("click", deleteLeft);
$("#delRightBtn").addEventListener("click", deleteRight);
$("#setInBtn").addEventListener("click", setIn);
$("#setOutBtn").addEventListener("click", setOut);
$("#clearRangeBtn").addEventListener("click", () => clearRange());
$("#loopRangeBtn").addEventListener("click", toggleLoopRange);
$("#readyBtn").addEventListener("click", toggleReady);
$("#undoBtn").addEventListener("click", undo);

$("#deleteBtn").addEventListener("click", deleteFile);
$("#titleBtn").addEventListener("click", openTitle);
$("#descBtn").addEventListener("click", openDescription);
$("#aiDescBtn").addEventListener("click", generateAiDescription);
$("#saveDescBtn").addEventListener("click", () => saveAiDescription(false));
$("#saveDescBakBtn").addEventListener("click", () => saveAiDescription(true));
$("#saveAsBtn").addEventListener("click", saveAs);
$("#saveBtn").addEventListener("click", openSave);
$("#applyAll").addEventListener("click", applyAll);
$("#presets").addEventListener("click", (e) => {
  const b = e.target.closest("[data-preset]");
  if (b) setPreset(b.dataset.preset);
});
$("#note").addEventListener("input", (e) => {
  const s = S.segs[S.sel];
  if (!s) return;
  s.note = e.target.value;
  $("#noteCount").textContent = s.note.length + " chars";
  scheduleSave();
});

const track = $("#track");
let rangeStart = null;
function posFromEvent(e) {
  const r = $("#tlInner").getBoundingClientRect();
  return Math.max(
    0,
    Math.min(total(), ((e.clientX - r.left) / r.width) * total()),
  );
}

$("#zoomInBtn").addEventListener("click", () => zoomBy(2));
$("#zoomOutBtn").addEventListener("click", () => zoomBy(0.5));
window.addEventListener("resize", () => {
  if (S.cur) renderTimeline();
});
function scrubTo(e) {
  seekEdit(posFromEvent(e));
}
track.addEventListener("pointerdown", (e) => {
  if (!S.cur) return;
  track.setPointerCapture(e.pointerId);
  if (e.shiftKey) {
    rangeStart = posFromEvent(e);
    S.range = { in: rangeStart, out: rangeStart };
    renderRange();
  } else {
    S.scrubbing = true;
    scrubTo(e);
  }
});
track.addEventListener("pointermove", (e) => {
  if (rangeStart !== null) {
    const p = posFromEvent(e);
    S.range = { in: Math.min(rangeStart, p), out: Math.max(rangeStart, p) };
    renderRange();
  } else if (S.scrubbing) {
    scrubTo(e);
  }
});
function endPointer() {
  if (rangeStart !== null) {
    rangeStart = null;
    if (S.range && S.range.out - S.range.in < MIN_CLIP) S.range = null;
    renderRange();
    renderSelInfo();
  }
  S.scrubbing = false;
}
track.addEventListener("pointerup", endPointer);
track.addEventListener("pointercancel", endPointer);

document.addEventListener("keydown", (e) => {
  const tag = e.target.tagName;
  const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  const k = e.key.toLowerCase();
  const modal = $("#dialogHost").innerHTML;

  if (e.key === "Escape" && modal && $("#dialogHost").dataset.locked !== "1") {
    e.preventDefault();
    closeDialog();
    return;
  }
  if (k === "?" && !typing && !modal) {
    e.preventDefault();
    showShortcuts();
    return;
  }
  if (typing || modal) return;

  // Play/pause is global: it works in both views and even when a button has focus.
  if (k === " " && S.cur) {
    e.preventDefault();
    if (tag === "BUTTON") e.target.blur();
    togglePlay();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && k === "s") {
    e.preventDefault();
    if (S.cur) {
      if (e.shiftKey) saveAs();
      else openSave();
    }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && ["+", "=", "-", "_"].includes(k)) {
    e.preventDefault();
    zoomBy(k === "-" || k === "_" ? 0.5 : 2);
    return;
  }
  if (!S.cur) {
    if (k === "v") setView(S.view === "editor" ? "folders" : "editor");
    return;
  }

  if ((e.ctrlKey || e.metaKey) && k === "z") {
    e.preventDefault();
    undo();
    return;
  }
  if (e.altKey && (k === "arrowleft" || k === "arrowright")) {
    e.preventDefault();
    seekEdit(S.p + (k === "arrowleft" ? -MIN_CLIP : MIN_CLIP));
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  if (k === "v") setView(S.view === "editor" ? "folders" : "editor");
  else if (k === "f") {
    setView("folders");
    $("#fPath").focus();
    $("#fPath").select();
  } else if (S.view !== "editor") return;
  else if (k === "s") split();
  else if (k === "m") merge();
  else if (k === ",") stepSilence(-1);
  else if (k === ".") stepSilence(1);
  else if (k === "q") deleteLeft();
  else if (k === "w") deleteRight();
  else if (k === "i") setIn();
  else if (k === "o") setOut();
  else if (k === "r") clearRange();
  else if (k === "l") toggleLoopRange();
  else if (k === "k") toggleReady();
  else if (k === "a") applyAll();
  else if (k === "g") generateAiDescription();
  else if (k === "d") saveAiDescription(false);
  else if (k === "b") saveAiDescription(true);
  else if (k === "t") openTitle();
  else if (k === "e") openDescription();
  else if (k === "[") nudgeRate(-1);
  else if (k === "]") nudgeRate(1);
  else if (k === "arrowup") {
    e.preventDefault();
    jumpClipStart();
  } else if (k === "arrowdown") {
    e.preventDefault();
    jumpClipEnd();
  } else if (k === "arrowleft" || k === "arrowright") {
    e.preventDefault();
    const step = e.shiftKey ? 1 : 1 / (S.info.fps || 25);
    seekEdit(S.p + (k === "arrowleft" ? -step : step));
  }
});

(async function init() {
  try {
    S.config = await api("/api/config");
    S.presets = await api("/api/presets");
    S.tab = KEYS.find((k) => S.config.folders[k]) || "footage";
  } catch (e) {
    toast("Cannot reach the Clip Desk server");
  }
  setView("editor");
  setRate(S.config.speed, { quiet: true, persist: false });
  syncPath();
  renderAll();
  await scanAll();
  if (!KEYS.some((k) => S.config.folders[k]))
    toast("Welcome. Type a folder path on the left and press Scan.");
})();
