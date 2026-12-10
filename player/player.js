// OneTake player: fetch video row, bump views, trim, comments, library.
const cfg = window.ONETAKE_CONFIG;
const $ = (id) => document.getElementById(id);
let vid = null;

const hash = location.hash.replace("#", "");
if (hash && hash !== "library") boot(hash);
else if (hash === "library") library();
else { $("player").innerHTML = "<p>Open a recording link to watch it.</p>"; }

// Audit fix: library links are href="#<id>"; without a hashchange listener,
// clicking one while already on the page did nothing.
window.addEventListener("hashchange", () => {
  const h = location.hash.replace("#", "");
  vid = null;
  if (h && h !== "library") boot(h);
  else if (h === "library") library();
  else { $("player").innerHTML = "<p>Open a recording link to watch it.</p>"; }
});

function supaOk(row) {
  // Audit fix: the url column is DB-controlled; only accept our own bucket.
  return typeof row.url === "string" && row.url.startsWith(cfg.SUPABASE_URL + "/storage/v1/object/public/" + cfg.BUCKET + "/");
}

async function library() {
  // Audit fix: #library used to render the empty state; now lists recent videos.
  const res = await fetch(
    cfg.SUPABASE_URL + "/rest/v1/videos?select=id,title,created_at,views&order=created_at.desc&limit=20",
    { headers: { apikey: cfg.SUPABASE_ANON_KEY, Authorization: "Bearer " + cfg.SUPABASE_ANON_KEY } }
  );
  const rows = await res.json().catch(() => []);
  const items = Array.isArray(rows) ? rows : [];
  $("player").innerHTML = items.length
    ? "<h2 style='margin-top:0'>Recent recordings</h2><ul class='lib'>" + items.map((r) =>
        "<li><a href='#" + r.id + "'>" + esc(r.title || "OneTake") + "</a> <span class='when'>" +
        new Date(r.created_at).toLocaleString() + " &middot; " + (r.views || 0) + " views</span></li>").join("") + "</ul>"
    : "<p>No recordings yet.</p>";
}

async function boot(id) {
  const res = await fetch(cfg.SUPABASE_URL + "/rest/v1/videos?id=eq." + encodeURIComponent(id) + "&select=*", {
    headers: { apikey: cfg.SUPABASE_ANON_KEY, Authorization: "Bearer " + cfg.SUPABASE_ANON_KEY }
  });
  const rows = await res.json();
  if (!rows.length) { $("player").innerHTML = "<p class='err'>Recording not found.</p>"; return; }
  vid = rows[0];
  if (!supaOk(vid)) { $("player").innerHTML = "<p class='err'>Recording not found.</p>"; return; }
  $("vid").src = vid.url;
  $("meta").textContent = vid.title;
  $("views").textContent = (vid.views || 0) + " views";
  fetch(cfg.SUPABASE_URL + "/rest/v1/rpc/increment_views", {
    method: "POST",
    headers: { apikey: cfg.SUPABASE_ANON_KEY, Authorization: "Bearer " + cfg.SUPABASE_ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ vid: vid.id })
  }).then((r) => r.json()).then((v) => { $("views").textContent = v + " views"; }).catch(() => {});
  setupTrim();
  loadComments();
}

function fmt(s) { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }

function setupTrim() {
  const v = $("vid");
  const max = () => vid.duration_s || v.duration || 0;
  const fill = () => { $("tstart").max = $("tend").max = max(); $("tstart").value = vid.trim_start || 0; $("tend").value = vid.trim_end || max(); $("tl").textContent = fmt($("tstart").value); $("tr").textContent = fmt($("tend").value); };
  v.addEventListener("loadedmetadata", fill);
  if (v.readyState >= 1) fill();
  $("tstart").addEventListener("input", () => { $("tl").textContent = fmt($("tstart").value); v.currentTime = Math.min(+$("tstart").value, +$("tend").value - 0.1); });
  $("tend").addEventListener("input", () => { $("tr").textContent = fmt($("tend").value); });
  v.addEventListener("timeupdate", () => { if (+$("tend").value && v.currentTime >= +$("tend").value) v.pause(); });
  $("savetrim").addEventListener("click", async () => {
    // Audit fix: save via the definer RPC so anon cannot rewrite other columns.
    const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/rpc/save_trim", {
      method: "POST",
      headers: { apikey: cfg.SUPABASE_ANON_KEY, Authorization: "Bearer " + cfg.SUPABASE_ANON_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ vid: vid.id, ts: +$("tstart").value, te: +$("tend").value })
    });
    $("msg").textContent = r.ok ? "Trim saved." : "Trim save failed: " + r.status;
  });
}

async function loadComments() {
  // Audit fix: bounded fetch.
  const res = await fetch(cfg.SUPABASE_URL + "/rest/v1/comments?video_id=eq." + encodeURIComponent(vid.id) + "&select=*&order=created_at.desc&limit=50", {
    headers: { apikey: cfg.SUPABASE_ANON_KEY, Authorization: "Bearer " + cfg.SUPABASE_ANON_KEY }
  });
  const rows = await res.json();
  $("comments").innerHTML = rows.map((c) =>
    "<div class=\"comment\"><span class=\"who\">" + esc(c.name) + "</span><span class=\"when\">" + new Date(c.created_at).toLocaleString() + "</span><div>" + esc(c.body) + "</div></div>").join("") || "<p>No comments yet.</p>";
}

$("cform").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!vid) return;
  const name = e.target.name.value.trim() || "Guest";
  const body = e.target.body.value.trim();
  const r = await fetch(cfg.SUPABASE_URL + "/rest/v1/comments", {
    method: "POST",
    headers: { apikey: cfg.SUPABASE_ANON_KEY, Authorization: "Bearer " + cfg.SUPABASE_ANON_KEY, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ video_id: vid.id, name, body })
  });
  $("msg").textContent = r.ok ? "Comment posted." : "Post failed: " + r.status;
  if (r.ok) { e.target.body.value = ""; loadComments(); }
});

function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
