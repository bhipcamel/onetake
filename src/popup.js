// OneTake popup: stores record prefs, opens the recorder tab.
const $ = (id) => document.getElementById(id);

async function loadPrefs() {
  // Audit fix: prefs persist in storage.local (survive browser restarts);
  // storage.session is only the one-shot handoff to the recorder tab.
  const [local, session] = await Promise.all([
    chrome.storage.local.get(null),
    chrome.storage.session.get(null)
  ]);
  const prefs = { ...(local.prefs || {}), ...(session.prefs || {}) };
  for (const k of ["camera", "mic", "sysaudio"]) {
    if (prefs[k] !== undefined) $(k).checked = !!prefs[k];
  }
  if (prefs.source) $("source").value = prefs.source;
}
// Audit fix: keep Start disabled until prefs load and while the recorder tab
// opens, so a double-click cannot spawn two recorder tabs.
$("start").disabled = true;
// F6: surface a broken/placeholder config.js instead of failing silently.
const CFGOK = typeof window.ONETAKE_CONFIG !== "undefined" &&
  window.ONETAKE_CONFIG.SUPABASE_URL && window.ONETAKE_CONFIG.PLAYER_URL &&
  !String(window.ONETAKE_CONFIG.SUPABASE_URL).includes("REPLACE") &&
  !String(window.ONETAKE_CONFIG.PLAYER_URL).includes("REPLACE");
if (!CFGOK) {
  $("hint").textContent = "Config needed: src/config.js still has placeholder URLs. Set SUPABASE_URL, SUPABASE_ANON_KEY and PLAYER_URL, then reload the extension.";
} else {
  loadPrefs().catch(() => {}).finally(() => { $("start").disabled = false; });
}

$("start").addEventListener("click", async () => {
  if ($("start").disabled || !CFGOK) return;
  $("start").disabled = true;
  try {
    const prefs = {
      source: $("source").value,
      camera: $("camera").checked,
      mic: $("mic").checked,
      sysaudio: $("sysaudio").checked,
      owner: await getOwner(),
      startedAt: Date.now()
    };
    // Audit fix: await the write before opening the tab, and persist to local
    // so prefs survive a browser restart. Session copy is the handoff.
    await chrome.storage.local.set({ prefs });
    // Audit fix: per-tab handoff nonce so two recorder tabs opened before
    // either clicks Start cannot clobber each other's prefs.
    const handoff = crypto.randomUUID();
    await chrome.storage.session.set({ ["prefs_" + handoff]: prefs });
    const url = chrome.runtime.getURL("src/recorder.html") + "?autostart=1&handoff=" + handoff;
    await chrome.tabs.create({ url });
    window.close();
  } catch (e) {
    // Audit fix: a rejected storage/tabs call left Start disabled forever.
    $("hint").textContent = "Could not start: " + e.message;
    $("start").disabled = false;
  }
});

$("lib").addEventListener("click", async (e) => {
  e.preventDefault();
  if (!CFGOK) return;
  const owner = await getOwner();
  // Audit fix: include the capability secret in the fragment so the owner
  // can trim/delete from a fresh profile; the player strips it on load.
  const st = await chrome.storage.local.get("osecret");
  const k = st.osecret || "";
  // Audit r3: point the library at the connected server when there is one.
  const sv = await chrome.storage.local.get("server");
  const s = sv.server || {};
  const su = (s.on && s.url) ? s.url : window.ONETAKE_CONFIG.SUPABASE_URL;
  const sa = (s.on && s.key) ? s.key : window.ONETAKE_CONFIG.SUPABASE_ANON_KEY;
  chrome.tabs.create({ url: window.ONETAKE_CONFIG.PLAYER_URL + "?owner=" + encodeURIComponent(owner) +
    "&u=" + encodeURIComponent(su) + "&a=" + encodeURIComponent(sa) +
    "#library" + (k ? "&k=" + encodeURIComponent(k) : "") });
});

// F30: show the extension version in the footer.
$("ver").textContent = "v" + chrome.runtime.getManifest().version;

// Audit r3: optional server connection. Local-first default; the popup lets
// the user attach their own Supabase (or the built-in OneTake cloud) for
// share links. Recordings always save to disk either way.
async function loadServer() {
  const st = await chrome.storage.local.get("server");
  const s = st.server || {};
  $("srv_on").checked = !!s.on;
  $("srv_url").value = s.url || "";
  $("srv_key").value = s.key || "";
  if (s.on && s.url && s.key) $("srv_status").textContent = "Connected: " + s.url;
}
$("srv_use").addEventListener("click", () => {
  $("srv_url").value = window.ONETAKE_CONFIG.SUPABASE_URL;
  $("srv_key").value = window.ONETAKE_CONFIG.SUPABASE_ANON_KEY;
  $("srv_on").checked = true;
  $("srv_status").textContent = "OneTake cloud filled in. Save to connect.";
});
$("srv_save").addEventListener("click", async () => {
  const url = $("srv_url").value.trim().replace(/\/+$/, "");
  const key = $("srv_key").value.trim();
  const on = $("srv_on").checked;
  if (on && (!url || !key)) { $("srv_status").textContent = "Need both URL and anon key."; return; }
  await chrome.storage.local.set({ server: { on, url, key } });
  $("srv_status").textContent = on ? ("Connected: " + url) : "Disconnected. Local only.";
});
$("srv_test").addEventListener("click", async () => {
  const url = $("srv_url").value.trim().replace(/\/+$/, "");
  const key = $("srv_key").value.trim();
  $("srv_status").textContent = "Testing...";
  try {
    const r = await fetch(url + "/rest/v1/videos?select=id&limit=1",
      { headers: { apikey: key, Authorization: "***" + key } });
    $("srv_status").textContent = r.ok
      ? "Server OK (" + r.status + "). Share links will work."
      : "Server answered " + r.status + " - wrong URL or key?";
  } catch (e) {
    $("srv_status").textContent = "Unreachable: " + e.message;
  }
});
loadServer().catch(() => {});

async function getOwner() {
  const s = await chrome.storage.local.get("owner");
  if (s.owner) return s.owner;
  const owner = crypto.randomUUID();
  await chrome.storage.local.set({ owner });
  return owner;
}
