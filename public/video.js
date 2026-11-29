(() => {
  const $ = (s) => document.querySelector(s);
  const enc = encodeURIComponent;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const S = { path: "", info: null, presets: [], preset: "none", silences: null, caps: null };

  async function api(url, opts) {
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || data.message || ("Request failed (" + r.status + ")"));
    return data;
  }
  const post = (url, body) => api(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  let toastTimer;
  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
  }
  function say(msg) { $("#msg").textContent = msg; }
  function setBusy(on, label, kind) {
    $("#loadBtn").disabled = on;
    $("#saveBtn").disabled = on || !S.info;
    $("#compressBtn").disabled = on || !S.info;
    $("#saveBtn").textContent = kind === "compress" ? "Save cleaned video" : (label || "Save cleaned video");
    $("#compressBtn").textContent = kind === "compress" ? (label || "Compress & save") : "Compress & save";
    if (on && label) $("#bar").style.width = "0%";
  }

  function renderFilters() {
    const thumb = S.path ? "/api/thumb?path=" + enc(S.path) : "";
    $("#filters").innerHTML = S.presets.map((p) =>
      '<button class="preset ' + (p.id === S.preset ? "on" : "") + '" data-preset="' + esc(p.id) +
      '" aria-pressed="' + (p.id === S.preset) + '">' +
      '<div class="sw">' + (thumb ? '<img alt="" src="' + thumb + '" style="filter:' + p.css + '">' :
        '<span class="dot" style="background:' + esc(p.dot) + '"></span>') + "</div>" +
      "<span>" + esc(p.name) + "</span></button>"
    ).join("");
  }

  function renderFacts() {
    if (!S.info) { $("#facts").innerHTML = ""; return; }
    const i = S.info;
    $("#facts").innerHTML =
      "<span>" + esc(i.width) + "×" + esc(i.height) + "</span>" +
      "<span>" + Number(i.duration || 0).toFixed(1) + " s</span>" +
      "<span>" + (i.fps ? Number(i.fps).toFixed(1) + " fps" : "—") + "</span>" +
      "<span>" + (i.hasAudio ? "audio" : "no audio") + "</span>";
  }

  function renderCaps() {
    const g = S.caps && S.caps.gpu;
    $("#gpuInfo").textContent = g
      ? "GPU: " + g.name + " (" + g.encoder + ")"
      : "GPU: none detected — using CPU";
  }

  function silenceQuery() {
    return "?path=" + enc(S.path) + "&noise=" + enc($("#noise").value + "dB") + "&min=" + enc($("#minSilence").value);
  }
  async function loadSilences() {
    if (!S.path) return;
    S.silences = null;
    $("#silenceInfo").textContent = "Checking for silence…";
    try {
      const { silences } = await api("/api/silences" + silenceQuery());
      S.silences = silences;
      const secs = silences.reduce((a, s) => a + Math.max(0, s.end - s.start), 0);
      $("#silenceInfo").textContent = silences.length + " silent part(s), " + secs.toFixed(1) + " s total";
    } catch (e) { $("#silenceInfo").textContent = "Silence check failed: " + e.message; }
  }

  async function load() {
    const path = $("#path").value.trim();
    setBusy(true);
    say("Loading…");
    try {
      const info = await api("/api/info?path=" + enc(path));
      S.path = path;
      S.info = info;
      S.silences = null;
      renderFacts();
      renderFilters();
      $("#saveBtn").disabled = $("#compressBtn").disabled = false;
      say("Loaded. Choose a filter and save options.");
      if ($("#removeSilence").checked) await loadSilences();
      else $("#silenceInfo").textContent = "";
    } catch (e) {
      S.info = null;
      S.path = "";
      renderFacts();
      renderFilters();
      $("#saveBtn").disabled = $("#compressBtn").disabled = true;
      say("Could not load video: " + e.message);
    } finally { setBusy(false); }
  }

  function buildSegments(silences) {
    const duration = S.info.duration;
    const pad = 0.03, keep = 0.08;
    let spans = [[0, duration]];
    for (const s of [...silences].sort((a, b) => a.start - b.start)) {
      const a = Math.max(0, Math.min(duration, s.start - pad));
      const b = Math.max(0, Math.min(duration, s.end + pad));
      const out = [];
      for (const [start, end] of spans) {
        if (b <= start || a >= end) { out.push([start, end]); continue; }
        if (a - start >= keep) out.push([start, a]);
        if (end - b >= keep) out.push([b, end]);
      }
      spans = out;
    }
    if (!spans.length) spans = [[0, duration]];
    return spans.map(([start, end]) => ({ start, end, preset: S.preset, note: "" }));
  }

  async function run(kind) {
    if (!S.info) return;
    const compress = kind === "compress";
    const infoEl = compress ? $("#compressInfo") : $("#saveInfo");
    setBusy(true, compress ? "Compressing…" : "Saving…", kind);
    infoEl.textContent = compress ? "Preparing compressed video…" : "Preparing video…";
    try {
      let silences = [];
      if ($("#removeSilence").checked) {
        if (!S.silences) await loadSilences();
        if (!S.silences) throw new Error("Silence detection did not complete");
        silences = S.silences;
      }
      const segments = buildSegments(silences);
      const unchanged = segments.length === 1 && segments[0].start < 0.001 &&
        segments[0].end > S.info.duration - 0.001 && S.preset === "none";
      if (unchanged && !compress && $("#overwrite").checked)
        throw new Error("Choose a filter or enable silence removal first");

      const overwrite = $("#overwrite").checked;
      const body = {
        path: S.path, segments, speed: 1,
        mode: overwrite ? "overwrite" : "copy",
        backup: overwrite, confirmOverwrite: overwrite,
        allowUnchanged: true, suffix: compress ? "compressed" : "edit",
      };
      if (compress)
        body.compression = { maxDim: $("#maxDim").value, quality: $("#quality").value };

      const { id } = await post("/api/render", body);
      infoEl.textContent = "Rendering…";
      for (;;) {
        const job = await api("/api/job?id=" + enc(id));
        $("#bar").style.width = Math.round((job.progress || 0) * 100) + "%";
        if (job.status === "done") {
          infoEl.textContent = "Saved: " + job.output;
          toast("Saved: " + job.output);
          if (overwrite) await load();
          return;
        }
        if (job.status === "error") throw new Error(job.message || "Job failed");
        await new Promise((r) => setTimeout(r, 400));
      }
    } catch (e) {
      infoEl.textContent = (compress ? "Compression failed: " : "Save failed: ") + e.message;
      toast((compress ? "Compression failed: " : "Save failed: ") + e.message);
    } finally { setBusy(false); }
  }

  $("#loadBtn").addEventListener("click", load);
  $("#saveBtn").addEventListener("click", () => run("save"));
  $("#compressBtn").addEventListener("click", () => run("compress"));
  $("#path").addEventListener("keydown", (e) => { if (e.key === "Enter") load(); });
  $("#filters").addEventListener("click", (e) => {
    const b = e.target.closest("[data-preset]");
    if (!b) return;
    S.preset = b.dataset.preset;
    renderFilters();
  });
  $("#removeSilence").addEventListener("change", () => {
    if ($("#removeSilence").checked && S.path) loadSilences();
    else $("#silenceInfo").textContent = "";
  });
  for (const id of ["#noise", "#minSilence"])
    $(id).addEventListener("change", () => {
      if ($("#removeSilence").checked && S.path) loadSilences();
    });

  Promise.all([api("/api/presets"), api("/api/capabilities")])
    .then(([presets, caps]) => {
      S.presets = presets;
      S.caps = caps;
      renderFilters();
      renderCaps();
    })
    .catch((e) => {
      $("#filters").textContent = "Could not load settings: " + e.message;
      renderCaps();
    });
})();
