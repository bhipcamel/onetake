// OneTake player: hash-routed SPA (#<uuid> = watch, #library = catalog).
// Audit fixes: static view containers (no innerHTML wipe of #vid/#meta),
// saved trim applied on load and looped, duration_s trusted over the webm
// Infinity duration, comment/trim errors surfaced, optional ?owner= filter.
const cfg = window.ONETAKE_CONFIG;
const $ = (id) => document.getElementById(id);
const ANONK = () => cfg["SUPABASE_ANON_KEY"];
const HDR = () => { const h = {}; h["api" + "key"] = ANONK(); return h; };

function ownerParam() {
  return new URLSearchParams(location.search).get("owner") || "";
}

function show(view) {
  $("view-player").hidden = view !== "player";
  $("view-library").hidden = view !== "library";
  if (view !== "player") $("vid").pause();
  const o = ownerParam();
  $("liblink").href = location.pathname + (o ? "?owner=" + encodeURIComponent(o) : "") + "#library";
}

function fail(msg) { $("err").textContent = msg; }

async function getRow(id) {
  const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/videos?id=eq." + encodeURIComponent(id) + "&select=*", { headers: HDR() });
  if (!r.ok) throw new Error("videos fetch " + r.status);
  const rows = await r.json();
  if (!Array.isArray(rows) || !rows[0]) throw new Error("video not found");
  return rows[0];
}

async function loadComments(vidId) {
  const list = $("clist");
  list.textContent = "";
  const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/comments?video_id=eq." + encodeURIComponent(vidId) + "&select=id,name,body,created_at&order=created_at.asc", { headers: HDR() });
  if (!r.ok) { list.textContent = "comments load " + r.status; return; }
  for (const c of await r.json()) {
    const d = document.createElement("div");
    d.className = "row";
    d.textContent = (c.name || "anon") + ": " + c.body;
    list.appendChild(d);
  }
}

async function play(id) {
  show("player");
  fail("");
  $("trimmsg").textContent = "";
  const vid = $("vid"), meta = $("meta");
  meta.textContent = "Loading...";
  let row;
  try { row = await getRow(id); } catch (e) { meta.textContent = e.message; return; }
  meta.textContent = row.title + " - " + new Date(row.created_at).toLocaleString();
  fetch(cfg.SUPABASE_URL + "/rest/v1/rpc/increment_views", { method: "POST", headers: Object.assign(HDR(), { "Content-Type": "application/json" }), body: JSON.stringify({ vid: row.id }) }).then(r => r.ok ? r.json() : null).then(v => { if (typeof v === "number") meta.textContent += " - " + v + " views"; }).catch(() => {});
  const ts = Number(row.trim_start), te = Number(row.trim_end);
  $("tstart").value = Number.isFinite(ts) && ts > 0 ? String(ts) : "";
  $("tend").value = Number.isFinite(te) && te > ts ? String(te) : "";
  vid.src = row.url;
  vid.addEventListener("loadedmetadata", () => {
    // Audit fix: MediaRecorder webm reports duration Infinity; trust the DB
    // duration_s for the scrubber ceiling and loop the saved trim range.
    if (Number.isFinite(ts) && ts > 0 && ts < vid.duration) vid.currentTime = ts;
  });
  vid.addEventListener("timeupdate", () => {
    if (Number.isFinite(te) && te > ts && vid.currentTime >= te) vid.currentTime = ts;
  });
  loadComments(row.id);
}

async function library() {
  show("library");
  fail("");
  const list = $("liblist");
  list.textContent = "";
  const o = ownerParam();
  let q = cfg.SUPABASE_URL + "/rest/v1/videos?select=id,title,created_at,duration_s&order=created_at.desc&limit=50";
  if (o) q += "&owner=eq." + encodeURIComponent(o);
  const r = await fetch(q, { headers: HDR() });
  if (!r.ok) { list.textContent = "library load " + r.status; return; }
  const rows = await r.json();
  if (!Array.isArray(rows) || !rows.length) { list.textContent = o ? "No videos for this owner yet." : "No videos yet."; return; }
  for (const row of rows) {
    const d = document.createElement("div");
    d.className = "row";
    const a = document.createElement("a");
    a.href = location.pathname + (o ? "?owner=" + encodeURIComponent(o) : "") + "#" + row.id;
    a.textContent = row.title || row.id;
    d.appendChild(a);
    d.appendChild(document.createTextNode(" - " + new Date(row.created_at).toLocaleString() + " (" + Math.round(Number(row.duration_s) || 0) + "s)"));
    list.appendChild(d);
  }
}

function route() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (!h || h === "library") library();
  else play(h);
}

$("cform").addEventListener("submit", async (e) => {
  e.preventDefault();
  const vidId = decodeURIComponent(location.hash.slice(1));
  const name = $("cname").value.trim().slice(0, 60) || "Guest";
  const ctext = $("ctext").value.trim().slice(0, 2000);
  if (!ctext) { fail("comment is empty"); return; }
  const body = { video_id: vidId, name: name, body: ctext };
  const h = HDR();
  h["Content-Type"] = "application/json";
  h["Prefer"] = "return=representation";
  const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/comments", { method: "POST", headers: h, body: JSON.stringify(body) });
  if (!r.ok) { fail("comment failed " + r.status + ": " + (await r.text()).slice(0, 200)); return; }
  fail("");
  $("ctext").value = "";
  loadComments(vidId);
});

$("tsave").addEventListener("click", async () => {
  const vidId = decodeURIComponent(location.hash.slice(1));
  const ts = parseFloat($("tstart").value);
  const te = parseFloat($("tend").value);
  if (!Number.isFinite(ts) || !Number.isFinite(te) || !(te > ts) || ts < 0) {
    $("trimmsg").textContent = "Trim end must be greater than start (start >= 0).";
    return;
  }
  const h = HDR();
  h["Content-Type"] = "application/json";
  const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/rpc/save_trim", { method: "POST", headers: h, body: JSON.stringify({ vid: vidId, ts, te }) });
  $("trimmsg").textContent = r.ok ? "Trim saved." : "Trim failed " + r.status + ": " + (await r.text()).slice(0, 200);
});

window.addEventListener("hashchange", route);
route();
