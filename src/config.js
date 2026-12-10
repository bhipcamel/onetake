// OneTake shared config. Supabase project keys are public by design (anon key).
// Local-first: these are the BUILT-IN OneTake cloud defaults. The user may
// instead connect their own server from the popup; chrome.storage.local
// "server" = {on, url, key} overrides them when on+url+key are set.
window.ONETAKE_CONFIG = {
  SUPABASE_URL: "https://ytvvutlvwvlitpwkdvov.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_RJXyANA_gUaPVrsEJy1iVw_p48NdGzG",
  BUCKET: "recordings",
  PLAYER_URL: "https://bhipcamel.github.io/onetake/"
};

// Audit r3: effective server for this install. enabled=false means local-only.
window.resolveOnetakeServer = async function () {
  try {
    const st = await chrome.storage.local.get("server");
    const s = st.server || {};
    if (s.on && s.url && s.key) {
      return { enabled: true, url: String(s.url).replace(/\/+$/, ""), key: String(s.key) };
    }
  } catch (e) { /* storage unavailable: stay local-only */ }
  return { enabled: false };
};