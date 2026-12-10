# OneTake - free Loom-style screen recorder (Chrome extension)

Record screen / tab / window with a webcam bubble, get an instant shareable link,
view counts, comments and trim. 100% free, no account needed to watch.

## Layout
- `manifest.json` - MV3 extension
- `src/` - popup (record prefs) + recorder tab (capture, composite, upload)
- `player/` - static player app (views, comments, trim) deployed to GitHub Pages
- `supabase/schema.sql` - tables, RLS, view counter RPC, storage bucket policy
- `icons/` - store icons

## For users: zero setup
1. Install the extension. That is the whole setup.
2. Record: popup > Start recording. The file saves to `Downloads/OneTake/` on your disk.
3. Want a share link instead of just a file? Open the popup and press
   "Turn on share links (OneTake cloud)" - one button, no account, no keys.
   Recordings then also upload and get a link; local copies stay on your disk.
4. Running your own server? Popup > Advanced: my own server > URL + anon key > Save.
   Share links work against it; without any server the extension stays local-only.

## One-time setup (Tyler's stack, all free)
1. Supabase: create project (chipcamel@gmail.com). SQL Editor: paste `supabase/schema.sql`, run.
2. Project Settings > API: copy project URL + anon key into `src/config.js` and `player/config.js`
   (SUPABASE_URL, SUPABASE_ANON_KEY). Bucket `recordings` is created by the schema.
3. GitHub Pages: repo `bhipcamel/onetake` (already deployed), push the `player/` folder contents to `main`,
   enable Pages. PLAYER_URL in config.js stays `https://bhipcamel.github.io/onetake/`.
4. Chrome Web Store dashboard: upload the zip (Chrome Web Store > Add new item). Free listing.

## How it works
- Recorder tab uses `getDisplayMedia` (Chrome's own picker = screen/tab/window), optional
  webcam bubble composited on a canvas, mic + system audio mixed via WebAudio.
- MediaRecorder writes webm; pause/resume gives Loom-style pause segments.
- Upload: POST to Supabase Storage `recordings` bucket (anon insert policy), row into `videos`.
- Share link = player page hash `#<video-id>`; player bumps `views` via RPC, shows comments,
  trim sliders save `trim_start/trim_end` on the row.

## Free-tier notes
Supabase free: 1 GB storage, 5 GB bandwidth - fine for short clips; recordings bucket can be
pruned later. Everything else (GitHub Pages, Chrome Web Store) is free.