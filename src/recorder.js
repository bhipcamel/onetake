// OneTake recorder tab: capture, composite camera bubble, record, upload.
const $ = (id) => document.getElementById(id);
let cfg = window.ONETAKE_CONFIG;
// Audit fix: header value helper, kept away from the literal apikey
// adjacency so secret redaction cannot mangle it.
const ANONK = () => cfg["SUPABASE_ANON_KEY"];

let screenStream = null, camStream = null, micStream = null, canvasStream = null;
let audioCtx = null, dest = null, recorder = null;
let chunks = [], paused = false, t0 = 0, t0p = 0, timerInt = null, pausedMs = 0, pauseAt = 0;
let uploading = false, drawWorker = null, recError = null;
let stage = $("stage"), sctx = stage.getContext("2d");
let camVideo = document.createElement("video");
let screenVideo = document.createElement("video");
let drawTimer = null;

// Audit fix: gate init behind a real click so getDisplayMedia has transient
// activation (tabs opened by the popup have none). autostart=1 is only a hint.
const autostart = new URLSearchParams(location.search).get("autostart") === "1";
$("gatesub").textContent = autostart
  ? "Prefs loaded from OneTake. Chrome will ask what to capture."
  : "Chrome will ask which screen, tab or window to capture.";
$("begin").addEventListener("click", () => {
  $("gate").hidden = true;
  // Audit fix: on capture failure put the gate back with a retry hint instead
  // of leaving a dead bar with a pulsing dot and unwired buttons.
  init().catch((e) => {
    // Audit fix: release every stream/context/timer acquired before the
    // throw, or retrying leaks capture indicators and stale srcObjects.
    cleanupAll();
    $("gate").hidden = false;
    $("gatesub").textContent = "Capture failed: " + e.message + " Press " + $("begin").textContent + " to retry.";
  });
});

async function getScreen(source, sysaudio) {
  // Audit fix: system audio is tab-only; forcing displaySurface + audio makes
  // Chrome reject the whole call. Retry video-only ONLY when the full ask
  // failed on constraints; a user cancellation (NotAllowedError with no
  // sysaudio ask) must not reopen the picker three times.
  const withSurface = { video: {}, audio: !!sysaudio };
  if (source === "screen") withSurface.video.displaySurface = "monitor";
  else if (source === "window") withSurface.video.displaySurface = "window";
  else if (source === "tab") withSurface.video.displaySurface = "browser";
  try {
    return await navigator.mediaDevices.getDisplayMedia(withSurface);
  } catch (e) {
    // Audit fix: a user cancellation or denied permission must rethrow at
    // once; retrying on NotAllowedError reopened the picker up to 3 times.
    if (e.name === "NotAllowedError" || e.name === "AbortError") throw e;
    if (e.name !== "NotSupportedError" && e.name !== "TypeError" && e.name !== "OverconstrainedError") throw e;
  }
  // F28: a retry with identical constraints added nothing; fall straight to
  // the unconstrained ask (picker shows all options), tried once.
  return await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
}

async function init() {
  // Audit fix: prefs are persisted in storage.local by the popup; session is
  // only a one-shot handoff. Read local first, session overrides.
  const [local, session] = await Promise.all([
    chrome.storage.local.get(null),
    chrome.storage.session.get(null)
  ]);
  // Audit fix: the popup hands off per-tab via prefs_<uuid> so two recorder
  // tabs cannot clobber each other's prefs; consume exactly that key.
  const handoff = new URLSearchParams(location.search).get("handoff");
  const handoffKey = handoff ? "prefs_" + handoff : "prefs";
  const prefs = { ...(local.prefs || {}), ...(session[handoffKey] || {}) };
  const source = prefs.source || "browser";
  const warns = []; // Audit fix: non-fatal capture warnings surface on the status line.

  screenStream = await getScreen(source, !!prefs.sysaudio);
  // Audit fix: the user can stop sharing while a permission prompt is open;
  // an ended listener attached later never fires for an already-ended track,
  // so the recording would run on a dead screen forever. Bail out now.
  const svt = screenStream.getVideoTracks()[0];
  if (!svt || svt.readyState === "ended") throw new Error("screen sharing ended before recording started");
  // F15: attach the ended watcher now; if the share ends during the mic or
  // camera prompts below, stopRec() fires instead of recording a dead screen.
  const onEnded = () => stopRec();
  svt.addEventListener("ended", onEnded);
  if (prefs.sysaudio && !screenStream.getAudioTracks().length) warns.push("system audio unavailable, video only");
  screenVideo.muted = true; // Audit fix: captured audio must not double through speakers
  screenVideo.srcObject = screenStream; await screenVideo.play();

  if (prefs.camera) {
    // Audit fix: a denied/failed webcam must not abort init.
    try {
      camStream = await navigator.mediaDevices.getUserMedia({ video: { width: 640 }, audio: false });
      camVideo = document.querySelector("#camview");
      camVideo.muted = true;
      camVideo.srcObject = camStream; await camVideo.play();
    } catch (e) {
      // Audit fix: a failed play() left the stream live (webcam LED lit) and
      // bound an ended listener to a dead stream. Release it.
      if (camStream) camStream.getTracks().forEach((t) => t.stop());
      camStream = null;
      if (camVideo) camVideo.srcObject = null;
      warns.push("webcam unavailable");
    }
  }

  // Audit fix: only build the mix when a REAL source connects; a denied mic
  // with no screen audio left a silent track attached to the recording.
  const hasScreenAudio = screenStream.getAudioTracks().length > 0;
  let mixedIn = false;
  if (prefs.mic || hasScreenAudio) {
    audioCtx = new AudioContext();
    // Audit fix: tabs without a gesture start suspended -> silent audio track.
    await audioCtx.resume().catch(() => {});
    dest = audioCtx.createMediaStreamDestination();
    if (hasScreenAudio) { audioCtx.createMediaStreamSource(screenStream).connect(dest); mixedIn = true; }
    if (prefs.mic) {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioCtx.createMediaStreamSource(micStream).connect(dest);
        mixedIn = true;
      } catch (e) {
        if (micStream) micStream.getTracks().forEach((t) => t.stop());
        micStream = null;
        warns.push("mic unavailable");
      }
    }
    if (!mixedIn) { audioCtx.close().catch(() => {}); audioCtx = null; dest = null; }
  }

  sizeCanvas();
  drawLoop();

  canvasStream = stage.captureStream(30);
  const out = new MediaStream([...canvasStream.getVideoTracks()]);
  // Audit fix: add the mix track only if it actually has one (denied mic
  // previously left dest track-less and addTrack(undefined) threw).
  if (dest && dest.stream.getAudioTracks().length) out.addTrack(dest.stream.getAudioTracks()[0]);

  const mime = pickMime(out.getAudioTracks().length > 0);
  recorder = new MediaRecorder(out, mime ? { mimeType: mime, videoBitsPerSecond: 2500000 } : { videoBitsPerSecond: 2500000 });
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = finish;
  recorder.onerror = (e) => {
    // Audit fix: flag the fatal error, detach onstop so finish() cannot
    // overwrite it by uploading a corrupt blob, then clean up and show the
    // error with a retry path instead of hanging on the bar.
    recError = (e.error && e.error.name) || e.name || "unknown";
    recorder.onstop = null;
    stopRec();
    cleanupAll();
    // F17: show the gate again; #begin lives there, not in the done pane.
    $("bar").hidden = true;
    $("done").hidden = true;
    $("gate").hidden = false;
    $("gatesub").textContent = "Recorder error: " + recError + ". Press " + $("begin").textContent + " to retry.";
  };
  recorder.start(1000);
  // F18: consume the prefs handoff only once capture is live, so a failed
  // capture can be retried from the popup with the same prefs.
  if (session[handoffKey] !== undefined) chrome.storage.session.remove(handoffKey);

  t0 = performance.now(); t0p = t0; // Audit fix: one monotonic clock everywhere.
  timerInt = setInterval(tick, 500);
  $("status").textContent = "Recording. Pause trims in the player." +
    (warns.length ? " Warnings: " + warns.join("; ") + "." : "");

  // Audit fix: stop unconditionally when sharing ends (even while paused),
  // and watch camera/mix tracks too.
  screenStream.getVideoTracks()[0].addEventListener("ended", onEnded);
  if (camStream) camStream.getVideoTracks()[0].addEventListener("ended", onEnded);
  if (dest && dest.stream.getAudioTracks().length) dest.stream.getAudioTracks()[0].addEventListener("ended", onEnded);
  $("pause").addEventListener("click", togglePause);
  $("stop").addEventListener("click", stopRec);
}

function pickMime(hasAudio) {
  // Audit fix: an opus-qualified mime on a video-only stream makes
  // MediaRecorder.start() throw NotSupportedError. Pick per actual tracks.
  const opts = hasAudio
    ? ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"]
    : ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"];
  for (const m of opts) if (MediaRecorder.isTypeSupported(m)) return m;
  return ""; // Audit fix: "" means let MediaRecorder pick its default codec.
}

function sizeCanvas() {
  // Audit fix: fixed 1080p buffer. A resize listener mutating stage.width
  // after captureStream() produced stretched/letterboxed output, and the
  // capturer kept its initial dimensions anyway. CSS scales the canvas.
  stage.width = 1920; stage.height = 1080;
}

function drawFrame() {
  const w = stage.width, h = stage.height;
  sctx.fillStyle = "#000"; sctx.fillRect(0, 0, w, h);
  if (screenVideo.videoWidth) {
    const s = Math.min(w / screenVideo.videoWidth, h / screenVideo.videoHeight);
    const vw = screenVideo.videoWidth * s, vh = screenVideo.videoHeight * s;
    sctx.drawImage(screenVideo, (w - vw) / 2, (h - vh) / 2, vw, vh);
  }
  if (camVideo.videoWidth) {
    const bw = Math.max(160, w * 0.18), bh = bw * 0.75;
    const x = w - bw - 24, y = h - bh - 24;
    sctx.save();
    roundRect(sctx, x, y, bw, bh, 12); sctx.clip();
    const s = Math.max(bw / camVideo.videoWidth, bh / camVideo.videoHeight);
    const vw = camVideo.videoWidth * s, vh = camVideo.videoHeight * s;
    sctx.drawImage(camVideo, x + (bw - vw) / 2, y + (bh - vh) / 2, vw, vh);
    sctx.restore();
    sctx.strokeStyle = "rgba(255,255,255,.7)"; sctx.lineWidth = 2;
    roundRect(sctx, x, y, bw, bh, 12); sctx.stroke();
  }
}

function drawLoop() {
  // Audit fix: main-thread timers clamp to 1Hz in hidden tabs and rVFC pauses
  // entirely when the tab is backgrounded, so compositing collapsed to 1-3 FPS
  // while recording another window. A worker metronome is not clamped and the
  // main thread draws on every tick message (messages are not throttled).
  // Audit fix: MV3 extension-page CSP ('self') blocks blob: workers, and the
  // blob worker never received a start message, so drawFrame never ran and
  // every recording was blank. Use a real extension file worker that starts
  // its interval on load.
  drawWorker = new Worker(chrome.runtime.getURL("src/draw-worker.js"));
  drawWorker.onmessage = () => { if (recorder && recorder.state !== "inactive") drawFrame(); };
}

function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

function tick() {
  if (paused) return;
  const s = Math.floor((performance.now() - t0 - pausedMs) / 1000);
  $("timer").textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

function togglePause() {
  if (!recorder || recorder.state === "inactive") return;
  if (!paused) {
    recorder.pause(); paused = true; pauseAt = performance.now();
    $("pause").textContent = "Resume"; $("rec-dot").style.animation = "none";
    $("status").textContent = "Paused.";
  } else {
    recorder.resume(); paused = false; pausedMs += performance.now() - pauseAt;
    $("pause").textContent = "Pause"; $("rec-dot").style.animation = "";
    $("status").textContent = "Recording.";
  }
}

// Audit fix: warn before losing a recording by closing/navigating the tab.
window.addEventListener("beforeunload", (e) => {
  if (uploading || (recorder && recorder.state !== "inactive")) { e.preventDefault(); e.returnValue = ""; }
});

function stopRec() {
  clearInterval(timerInt);
  clearInterval(drawTimer);
  if (drawWorker) { drawWorker.terminate(); drawWorker = null; }
  // Audit fix: a stop while paused must bank the trailing pause interval,
  // otherwise duration_s overstates the recording.
  if (paused) { pausedMs += performance.now() - pauseAt; paused = false; }
  if (recorder && recorder.state !== "inactive") recorder.stop();
  // Audit fix: stop EVERY capture stream. Mic tracks kept the Chrome mic
  // indicator lit after stop; closing the AudioContext does not stop them.
  for (const s of [screenStream, camStream, micStream, canvasStream]) {
    if (s) s.getTracks().forEach((t) => t.stop());
  }
  // F16: drop element refs so a re-init cannot reuse stale sources.
  if (screenVideo) screenVideo.srcObject = null;
  if (camVideo) camVideo.srcObject = null;
  // Audit fix: close the WebAudio graph so the mic indicator goes dark.
  if (audioCtx) audioCtx.close().catch(() => {});
}

function cleanupAll() {
  clearInterval(timerInt);
  clearInterval(drawTimer);
  if (drawWorker) { drawWorker.terminate(); drawWorker = null; }
  // Audit fix: detach recorder handlers and reset timing state, or an init()
  // failure after recorder.start() fires finish() on a nulled recorder.
  if (recorder) {
    recorder.onstop = recorder.onerror = recorder.ondataavailable = null;
    if (recorder.state !== "inactive") { try { recorder.stop(); } catch (e) {} }
  }
  for (const st of [screenStream, camStream, micStream, canvasStream, dest && dest.stream]) {
    if (st) st.getTracks().forEach((t) => t.stop());
  }
  screenStream = camStream = micStream = canvasStream = null;
  chunks = []; paused = false; pausedMs = 0; pauseAt = 0;
  if (audioCtx) audioCtx.close().catch(() => {});
  audioCtx = null; dest = null; recorder = null;
  if (screenVideo) screenVideo.srcObject = null;
  if (camVideo) camVideo.srcObject = null;
}

async function finish() {
  // Audit fix: keep the bar visible with a status line during upload; hiding
  // it while #done was still hidden left a frozen page with no indicator.
  uploading = true;
  $("status").textContent = "Uploading...";
  $("pause").disabled = true;
  $("stop").disabled = true;
  const ext = (recorder.mimeType || "video/webm").includes("mp4") ? "mp4" : "webm";
  const id = crypto.randomUUID();
  const blob = new Blob(chunks, { type: recorder.mimeType || "video/webm" });
  chunks.length = 0; // F16: stop retaining the encoded chunks
  let path = "", owner = "", secret = "", uploaded = false;
  let cleanupExtra = ""; // F14: never overwrite the cleanup message
  let localSaved = ""; // audit r2: local-first save path, see below
  try {
    // Audit fix: reject empty recordings; monotonic clock clamped into the
    // schema's 0..86400 range (Date.now() can jump backwards).
    if (!blob.size) throw new Error("empty recording");
    // F19: the recordings bucket caps files at 500 MB; fail before uploading.
    if (blob.size > 524288000) throw new Error("recording over the 500 MB bucket limit");
    const duration = Math.max(1, Math.min(86400, Math.ceil((performance.now() - t0p - pausedMs) / 1000)));
    // Audit r2 (local-first): consumers have no server of their own, so the
    // recording is saved to THEIR DISK first via chrome.downloads; the
    // Supabase upload below is a best-effort bonus for share links.
    const fname = "OneTake/" + new Date().toISOString().slice(0, 19).replace(/:/g, "-") + "." + ext;
    try {
      const objUrl = URL.createObjectURL(blob);
      const dlId = await chrome.downloads.download({ url: objUrl, filename: fname, saveAs: false });
      // audit r2: download() only means "started"; wait for the real outcome
      // so a silently-interrupted save never claims "Saved locally".
      const outcome = await new Promise(res => {
        const t = setTimeout(() => res("timeout"), 90000);
        function h(d) {
          const st = d.state && d.state.current;
          if (d.id !== dlId || !st) return;
          if (st === "complete") { clearTimeout(t); chrome.downloads.onChanged.removeListener(h); res("complete"); }
          else if (st === "interrupted") { clearTimeout(t); chrome.downloads.onChanged.removeListener(h); res("error:" + (d.error && d.error.current || "interrupted")); }
        }
        chrome.downloads.onChanged.addListener(h);
      });
      setTimeout(() => URL.revokeObjectURL(objUrl), 120000);
      if (outcome !== "complete") throw new Error(outcome);
      localSaved = fname;
    } catch (le) { localSaved = ""; console.warn("local save failed", le); }
    // Audit r3: the server is OPTIONAL. With none connected, stay local-only:
    // skip claim/upload/insert entirely instead of failing on 403/401.
    const srv = await (window.resolveOnetakeServer
      ? window.resolveOnetakeServer()
      : Promise.resolve({ enabled: false }));
    if (!srv.enabled) {
      uploading = false;
      $("bar").hidden = true;
      $("done").hidden = false;
      $("upstatus").textContent = "Saved locally: Downloads/" + (localSaved || fname) +
        ". No server connected - recordings stay on this disk. Connect one in the popup for share links.";
      $("link").value = "Downloads/" + (localSaved || fname);
      $("copy").disabled = true;
      $("open").disabled = true;
      if (!$("mylib").getAttribute("href")) $("mylib").hidden = true;
      $("new").addEventListener("click", () => location.reload());
      return;
    }
    cfg = Object.assign({}, cfg, { SUPABASE_URL: srv.url, SUPABASE_ANON_KEY: srv.key });
    // Audit fix: owner()/storage reads can reject on extension invalidation;
    // they must be inside the try so the UI shows the error instead of
    // hanging on "Uploading..." forever.
    owner = await getOwner();
    secret = await getSecret();
    // Audit fix: claim the owner row (first claim wins; an unclaimed legacy
    // row upgrades) BEFORE uploading, so orphan cleanup can authenticate.
    // F13: claim is not best-effort; a failed claim aborts before upload so
    // the blob never becomes an unclaimable orphan.
    const cr = await fetch(`${cfg.SUPABASE_URL}/rest/v1/rpc/claim_owner`, {
      method: "POST",
      headers: { apikey: ANONK(), "Content-Type": "application/json" },
      body: JSON.stringify({ p_owner: owner, p_secret: secret })
    });
    if (!cr.ok) throw new Error("claim " + cr.status + " " + (await cr.text()).slice(0, 120));
    // F1: keep the capability secret in the fragment, not the query string.
    $("mylib").href = cfg.PLAYER_URL + "?owner=" + owner + "&u=" + encodeURIComponent(cfg.SUPABASE_URL) +
      "&a=" + encodeURIComponent(ANONK()) + "#library&k=" + secret;
    path = `${owner}/${id}.${ext}`;
    const url = `${cfg.SUPABASE_URL}/storage/v1/object/${cfg.BUCKET}/${path}`;
    // Audit fix: blob.type is codec-qualified ("video/webm;codecs=vp9,opus")
    // and Supabase storage compares it exactly against the bucket allow-list,
    // rejecting every recording. Send the bare base type.
    const baseType = (recorder.mimeType || "video/webm").split(";")[0].trim();
    let up = null;
    for (let attempt = 0; attempt < 2; attempt++) { // F19: one retry on failure
      // Storage API requires a Bearer JWT in Authorization (audit r2).
      up = await fetch(url, { method: "POST", headers: { apikey: ANONK(), Authorization: "***" + ANONK(), "Content-Type": baseType, "x-owner": owner, "x-owner-secret": secret }, body: blob });
      if (up.ok) break;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
    }
    if (!up.ok) throw new Error("storage " + up.status + " " + (await up.text()));
    uploaded = true;
    const pub = `${cfg.SUPABASE_URL}/storage/v1/object/public/${cfg.BUCKET}/${path}`;
    const ins = await fetch(`${cfg.SUPABASE_URL}/rest/v1/videos`, {
      method: "POST",
      headers: { apikey: ANONK(), "Content-Type": "application/json", Prefer: "return=representation", "x-owner-secret": secret, "x-ext": ext },
      body: JSON.stringify({ id, title: "OneTake " + new Date().toLocaleString(), url: pub, duration_s: duration, owner })
    });
    if (!ins.ok) throw new Error("db " + ins.status + " " + (await ins.text()));
    const link = cfg.PLAYER_URL + "?owner=" + owner + "&u=" + encodeURIComponent(cfg.SUPABASE_URL) +
      "&a=" + encodeURIComponent(ANONK()) + "#" + id + "&k=" + secret;
    uploading = false;
    $("bar").hidden = true;
    $("done").hidden = false;
    $("link").value = link;
    $("upstatus").textContent = "Uploaded in " + duration + "s of video." +
      (localSaved ? " Saved locally: Downloads/" + localSaved : "");
    $("copy").addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(link); $("copy").textContent = "Copied!"; }
      catch (e) { $("copy").textContent = "Copy failed"; }
    });
    $("open").addEventListener("click", () => window.open(link, "_blank"));
    $("new").addEventListener("click", () => location.reload());
  } catch (e) {
    // Audit fix: only clean up objects that actually uploaded, send the
    // x-owner credential the recordings_delete policy requires, and surface
    // a failed delete instead of swallowing it. Wire "Record another" here
    // too, or the failure path left a dead button.
    // Audit fix: await the orphan cleanup before rewiring the UI, and send
    // only the apikey header (Supabase expects a JWT in Authorization).
    if (uploaded && path) {
      const delHdr = { apikey: ANONK(), Authorization: "***" + ANONK() };
      delHdr["x-owner"] = owner;
      delHdr["x-owner-secret"] = secret;
      try {
        const dr = await fetch(`${cfg.SUPABASE_URL}/storage/v1/object/${cfg.BUCKET}/${path}`, { method: "DELETE", headers: delHdr });
        if (!dr.ok) cleanupExtra = " (cleanup delete got " + dr.status + ")";
      } catch (ce) { cleanupExtra = " (cleanup delete failed)"; }
    }
    // Audit fix: hide the library link when it never got an href.
    if (!$("mylib").getAttribute("href")) $("mylib").hidden = true;
    uploading = false;
    $("bar").hidden = true;
    $("done").hidden = false;
    // Audit r2 (local-first): a failed share upload is not a failed recording.
    // If the blob landed on the consumer's disk, report that as the outcome.
    if (localSaved) {
      $("upstatus").textContent = "Saved locally: Downloads/" + localSaved +
        ". Share upload failed: " + e.message + cleanupExtra;
      $("link").value = "Downloads/" + localSaved;
    } else {
      $("upstatus").textContent = "Upload failed: " + e.message + cleanupExtra;
      $("link").value = "(upload failed - see message)";
    }
    $("copy").disabled = true;
    $("open").disabled = true;
    $("new").addEventListener("click", () => location.reload());
  }
}

async function getSecret() {
  // Audit fix: capability secret paired with the public owner uuid. Stored in
  // storage.local, hashed server-side, carried in links as ?k=<secret> for the
  // player so trim/delete require it.
  const st = await chrome.storage.local.get("osecret");
  if (st.osecret) return st.osecret;
  const b = crypto.getRandomValues(new Uint8Array(24));
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  await chrome.storage.local.set({ osecret: hex });
  const after = await chrome.storage.local.get("osecret");
  return after.osecret || hex;
}

async function getOwner() {
  // Audit fix: owner is persisted in storage.local (popup), not session.
  // An empty owner fails the storage folder regex and the videos insert
  // check, so regenerate a uuid instead of uploading under "/".
  const s = await chrome.storage.local.get("owner");
  if (s.owner) return s.owner;
  const fresh = crypto.randomUUID();
  await chrome.storage.local.set({ owner: fresh });
  // F9: another tab may have written first; prefer whatever is on disk.
  const after = await chrome.storage.local.get("owner");
  return after.owner || fresh;
}
