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
  chrome.tabs.create({ url: window.ONETAKE_CONFIG.PLAYER_URL + "?owner=" + encodeURIComponent(owner) +
    "#library" + (k ? "&k=" + encodeURIComponent(k) : "") });
});

// F30: show the extension version in the footer.
$("ver").textContent = "v" + chrome.runtime.getManifest().version;

async function getOwner() {
  const s = await chrome.storage.local.get("owner");
  if (s.owner) return s.owner;
  const owner = crypto.randomUUID();
  await chrome.storage.local.set({ owner });
  return owner;
}
