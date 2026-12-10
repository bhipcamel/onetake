// OneTake player: hash-routed SPA (#<uuid> = watch, #library = catalog).
// v1.2 audit fixes: route-token guards against stale out-of-order loads,
// single assigned media listeners (no stacking), trim state shared between
// save and playback, capability secret (?k=*** cached in localStorage) so
// trim requires ownership, try/catch + in-flight guards on every fetch,
// view counts rendered in the library.
const cfg = window.ONETAKE_CONFIG;
const $ = (id) => document.getElementById(id);
const ANONK = () => cfg["SUPABASE_ANON_KEY"];
const HDR = () => { const h = {}; h["api" + "key"] = ANONK(); return h; };

let routeToken = 0;
let trimState = { ts: null, te: null };
let currentRow = null;

function ownerParam() {
  return new URLSearchParams(location.search).get("owner") || "";
}

function secretParam() {
  // Audit fix: the owner uuid is public in URLs; the paired secret is the
  // actual capability. Carry it in links, cache it per owner locally.
  const o = ownerParam();
  const k = new URLSearchParams(location.search).get("k");
  if (o && k) localStorage.setItem("osec:" + o, k);
  return (o && localStorage.getItem("osec:" + o)) || "";
}

function show(view) {
  $("view-player").hidden = view !== "player";
  $("view-library").hidden = view !== "library";
  if (view !== "player") $("vid").pause();
  const o = ownerParam();
  const k = secretParam();
  $("liblink").href = location.pathname +
    (o ? "?owner=" + encodeURIComponent(o) + (k ? "&k=" + encodeURIComponent(k) : "") : "") +
    "#library";
}

function fail(msg) { $("err").textContent = msg; }

async function getRow(id) {
  const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/videos?id=eq." + encodeURIComponent(id) + "&select=*", { headers: HDR() });
  if (!r.ok) throw new Error("videos fetch " + r.status);
  const rows = await r.json();
  if (!Array.isArray(rows) || !rows[0]) throw new Error("video not found");
  return rows[0];
}

async function loadComments(vidId, token) {
  const list = $("clist");
  list.textContent = "";
  try {
    const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/comments?video_id=eq." +
      encodeURIComponent(vidId) + "&select=id,name,body,created_at&order=created_at.asc", { headers: HDR() });
    if (!r.ok) { list.textContent = "comments load " + r.status; return; }
    if (token !== routeToken) return;
    for (const c of await r.json()) {
      const d = document.createElement("div");
      d.className = "row";
      d.textContent = (c.name || "anon") + ": " + c.body;
      list.appendChild(d);
    }
  } catch (e) { list.textContent = "comments load failed: " + e.message; }
}

// Audit fix: assigned (not added) listeners registered once, so rapid video
// switches cannot stack stale trim handlers on #vid.
const vid = $("vid");
vid.onloadedmetadata = () => {
  const ts = trimState.ts;
  const cap = Number.isFinite(vid.duration) ? vid.duration : (Number(currentRow && currentRow.duration_s) || 0);
  if (ts !== null && Number.isFinite(ts) && ts >= 0 && ts < cap) vid.currentTime = ts;
};
vid.ontimeupdate = () => {
  const ts = trimState.ts;
  const te = trimState.te;
  if (ts !== null && Number.isFinite(ts) && vid.currentTime < ts) vid.currentTime = ts;
  if (te !== null && Number.isFinite(te) && te > ts && vid.currentTime >= te) vid.currentTime = ts;
};

async function play(id) {
  const token = ++routeToken;
  show("player");
  fail("");
  $("trimmsg").textContent = "";
  const meta = $("meta");
  meta.textContent = "Loading...";
  // Audit fix: clear the previous video before awaiting, or a failed load
  // leaves the prior player and comments on screen.
  vid.removeAttribute("src");
  vid.load();
  $("clist").textContent = "";
  $("tstart").value = "";
  $("tend").value = "";
  trimState = { ts: null, te: null };
  currentRow = null;
  let row;
  try { row = await getRow(id); } catch (e) {
    if (token === routeToken) meta.textContent = e.message;
    return;
  }
  if (token !== routeToken) return;
  currentRow = row;
  meta.textContent = row.title + " - " + new Date(row.created_at).toLocaleString();
  fetch(cfg.SUPABASE_URL + "/rest/v1/rpc/increment_views", {
    method: "POST",
    headers: Object.assign(HDR(), { "Content-Type": "application/json" }),
    body: JSON.stringify({ vid: row.id })
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((v) => { if (typeof v === "number" && token === routeToken) meta.textContent += " - " + v + " views"; })
    .catch(() => {});
  // Audit fix: null-safe trim parse (Number(null) === 0 used to fabricate a
  // zero start), and the saved trim seeds the shared playback state.
  const ts = row.trim_start == null ? null : Number(row.trim_start);
  const te = row.trim_end == null ? null : Number(row.trim_end);
  trimState = { ts: Number.isFinite(ts) ? ts : null, te: Number.isFinite(te) ? te : null };
  if (trimState.ts !== null && trimState.ts >= 0) $("tstart").value = String(trimState.ts);
  if (trimState.te !== null && trimState.te > 0) $("tend").value = String(trimState.te);
  vid.src = row.url;
  loadComments(row.id, token);
}

async function library() {
  const token = ++routeToken;
  show("library");
  fail("");
  const list = $("liblist");
  list.textContent = "";
  const o = ownerParam();
  const k = secretParam();
  let q = cfg.SUPABASE_URL + "/rest/v1/videos?select=id,title,created_at,duration_s,views&order=created_at.desc&limit=50";
  if (o) q += "&owner=eq." + encodeURIComponent(o);
  try {
    const r = await fetch(q, { headers: HDR() });
    if (!r.ok) { list.textContent = "library load " + r.status; return; }
    const rows = await r.json();
    if (token !== routeToken) return;
    if (!Array.isArray(rows) || !rows.length) {
      list.textContent = o ? "No videos for this owner yet." : "No videos yet.";
      return;
    }
    for (const row of rows) {
      const d = document.createElement("div");
      d.className = "row";
      const a = document.createElement("a");
      a.href = location.pathname +
        (o ? "?owner=" + encodeURIComponent(o) + (k ? "&k=" + encodeURIComponent(k) : "") : "") +
        "#" + row.id;
      a.textContent = row.title || row.id;
      d.appendChild(a);
      d.appendChild(document.createTextNode(
        " - " + new Date(row.created_at).toLocaleString() +
        " (" + Math.round(Number(row.duration_s) || 0) + "s, " + (Number(row.views) || 0) + " views)"));
      list.appendChild(d);
    }
  } catch (e) { list.textContent = "library load failed: " + e.message; }
}

function route() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (!h || h === "library") library();
  else play(h);
}

$("cform").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = e.submitter || document.querySelector("#cform button");
  const vidId = decodeURIComponent(location.hash.slice(1));
  const name = $("cname").value.trim().slice(0, 60) || "Guest";
  const ctext = $("ctext").value.trim().slice(0, 2000);
  if (!ctext) { fail("comment is empty"); return; }
  if (btn) btn.disabled = true;
  try {
    const h = HDR();
    h["Content-Type"] = "application/json";
    h["Prefer"] = "return=representation";
    const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/comments", {
      method: "POST", headers: h,
      body: JSON.stringify({ video_id: vidId, name: name, body: ctext })
    });
    if (!r.ok) { fail("comment failed " + r.status + ": " + (await r.text()).slice(0, 200)); return; }
    fail("");
    $("ctext").value = "";
    loadComments(vidId, routeToken);
  } catch (err) { fail("comment failed: " + err.message); }
  finally { if (btn) btn.disabled = false; }
});

$("tsave").addEventListener("click", async () => {
  const btn = $("tsave");
  const vidId = decodeURIComponent(location.hash.slice(1));
  const ts = parseFloat($("tstart").value);
  const te = parseFloat($("tend").value);
  const cap = currentRow && Number(currentRow.duration_s) > 0 ? Number(currentRow.duration_s) : 0;
  if (!Number.isFinite(ts) || !Number.isFinite(te) || !(te > ts) || ts < 0 || te >= 86400 ||
      (cap > 0 && te > cap)) {
    $("trimmsg").textContent = "Trim must satisfy 0 <= start < end < 86400" +
      (cap > 0 ? " and end <= video length (" + cap + "s)" : "") + ".";
    return;
  }
  btn.disabled = true;
  try {
    const h = HDR();
    h["Content-Type"] = "application/json";
    // Audit fix: save_trim now requires the capability secret; non-owners get
    // an error instead of silently overwriting any video's trim.
    const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/rpc/save_trim", {
      method: "POST", headers: h,
      body: JSON.stringify({ vid: vidId, ts, te, p_secret: secretParam() })
    });
    if (!r.ok) { $("trimmsg").textContent = "Trim failed " + r.status + ": " + (await r.text()).slice(0, 200); return; }
    // Audit fix: apply the saved trim immediately instead of waiting for reload.
    trimState = { ts, te };
    if (vid.currentTime < ts || vid.currentTime >= te) vid.currentTime = ts;
    $("trimmsg").textContent = "Trim saved and applied.";
  } catch (e) { $("trimmsg").textContent = "Trim failed: " + e.message; }
  finally { btn.disabled = false; }
});

window.addEventListener("hashchange", route);
route();
