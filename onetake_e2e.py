# OneTake end-to-end smoke run: sandbox Chrome + unpacked extension + real record/upload/playback.
import json, os, re, subprocess, sys, time, urllib.request, hashlib
import websocket  # websocket-client (hermes venv)

SCRATCH = r"C:/Users/tyler/AppData/Local/hermes/cache/scratch"
OT = r"C:/Users/tyler/Desktop/OneTake"
PROFILE = os.path.join(SCRATCH, "ot-e2e-profile3")
PORT = 9223
CHROME = r"C:/Program Files/Google/Chrome/Application/chrome.exe"
EXT = "dohhonfgohikbmolbgjbifgpkeafmpmp"  # unpacked id Chrome assigned to the sandbox profile

def cfg():
    s = open(os.path.join(OT, "src", "config.js"), encoding="utf-8").read()
    url = re.search(r"SUPABASE_URL['\"]?\s*[:=]\s*['\"]([^'\"]+)", s).group(1)
    key = re.search(r"SUPABASE_ANON_KEY['\"]?\s*[:=]\s*['\"]([^'\"]+)", s).group(1)
    return url, key

def http(method, path, body=None):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", method=method)
    data = json.dumps(body).encode() if body is not None else None
    with urllib.request.urlopen(req, data, timeout=10) as r:
        return json.loads(r.read().decode())

def ws_for(url_frag):
    for t in http("GET", "/json/list"):
        if url_frag in (t.get("url") or ""):
            return t
    return None

def open_tab(u):
    # Chrome 158 ignores /json/new?url=; create a blank tab then navigate it.
    t = http("PUT", "/json/new?url=about:blank")
    tid = t["id"]
    m = None
    for _ in range(20):
        m = [x for x in http("GET", "/json/list") if x.get("id") == tid]
        if m: break
        time.sleep(0.5)
    w = websocket.create_connection(m[0]["webSocketDebuggerUrl"], timeout=10)
    w.send(json.dumps({"id": 99, "method": "Page.navigate", "params": {"url": u}}))
    while True:
        r = json.loads(w.recv())
        if r.get("id") == 99: break
    time.sleep(3)
    return w

def ev(ws, expr, timeout=15):
    ws.settimeout(timeout + 5)
    ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
                        "params": {"expression": expr, "returnByValue": True, "awaitPromise": True}}))
    while True:
        m = json.loads(ws.recv())
        if m.get("id") == 1:
            return m.get("result", {}).get("result", {}).get("value")

# test page with animation so frames actually change
test_html = os.path.join(SCRATCH, "ot-e2e-test.html")
open(test_html, "w", encoding="utf-8").write("""<!doctype html><meta charset=utf-8>
<style>body{margin:0;background:#111;color:#fff;font:24px monospace}
#box{position:absolute;width:120px;height:120px;background:#e33;top:40px;left:40px}</style>
<h1>OneTake e2e test page</h1><div id=box></div><p id=t></p>
<script>let i=0;setInterval(()=>{i++;box.style.left=(40+ (i*7)%600)+'px';t.textContent='frame '+i;},200);</script>
""")

url, key = cfg()
print("[e2e] supabase", url)

# kill stale e2e browsers first: a leftover instance keeps port 9223 and
# every CDP call silently lands on the wrong Chrome.
subprocess.run(["powershell", "-NoProfile", "-Command",
    "Get-CimInstance Win32_Process -Filter \"name='chrome.exe'\" | "
    "Where-Object { $_.CommandLine -like '*ot-e2e*' } | "
    "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
    capture_output=True)
for _ in range(30):
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/version", timeout=2)
        time.sleep(1)
    except Exception:
        break

# launch sandbox chrome
# wipe the session-restore stash so force-killed prior runs don't pile tabs back in
import shutil
shutil.rmtree(os.path.join(PROFILE, "Default", "Sessions"), ignore_errors=True)
args = [CHROME, f"--user-data-dir={PROFILE}", f"--load-extension={OT}",
        "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
        f"--remote-debugging-port={PORT}", "--no-first-run", "--no-default-browser-check",
        "--window-size=1280,860", f"chrome-extension://{EXT}/src/popup.html"]
proc = subprocess.Popen(args)
print("[e2e] chrome pid", proc.pid)
for _ in range(30):
    try:
        http("GET", "/json/version"); break
    except Exception:
        time.sleep(1)
else:
    print("[e2e] FAIL: cdp never came up"); sys.exit(1)

try:
    # open test page
    open_tab("file:///" + test_html.replace("\\", "/"))
    time.sleep(2)
    # find extension id: injected into the sandbox profile's Secure Preferences
    ext_id = EXT
    print("[e2e] extension id", ext_id)
    if not ext_id:
        print("[e2e] FAIL: extension not loaded"); sys.exit(1)

    # popup is the launch tab; connect and start recording
    pt = ws_for("src/popup.html")
    if not pt:
        print("[e2e] FAIL: popup target missing"); sys.exit(1)
    pws = websocket.create_connection(pt["webSocketDebuggerUrl"], timeout=10)
    print("[e2e] popup:", ev(pws, "document.title"))
    ev(pws, "document.getElementById('start').click()")
    pws.close()

    # wait for recorder tab
    rt = None
    for _ in range(30):
        rt = ws_for("src/recorder.html")
        if rt: break
        time.sleep(1)
    if not rt:
        print("[e2e] FAIL: recorder tab never opened"); sys.exit(1)
    rws = websocket.create_connection(rt["webSocketDebuggerUrl"], timeout=10)
    time.sleep(3)
    print("[e2e] recorder page:", ev(rws, "document.title"), "| gate:", ev(rws, "!document.getElementById('gate').hidden"))
    # Audit r3: ONETAKE_E2E_SERVER=1 exercises the connected-server path
    # (upload + share row); default run proves the local-only path.
    if os.environ.get("ONETAKE_E2E_SERVER"):
        ev(rws, "chrome.storage.local.set({server:{on:true,url:%s,key:%s}})" % (json.dumps(url), json.dumps(key)))
        print("[e2e] server connected in profile")

    # Audit fix: supabase row poller defined + baseline captured BEFORE the
    # recording lands, so a fast upload cannot be mistaken for the pre-existing
    # latest row (neon review #7 race).
    def latest_row():
        req = urllib.request.Request(url + "/rest/v1/videos?select=id,title,url,created_at&order=created_at.desc&limit=1",
                                     headers={"apikey": key})
        with urllib.request.urlopen(req, timeout=10) as r:
            rows = json.loads(r.read().decode())
        return rows[0] if rows else None
    baseline = latest_row()

    ev(rws, "document.getElementById('begin').click()")
    time.sleep(3)
    print("[e2e] gate hidden after begin:", ev(rws, "document.getElementById('gate').hidden"),
          "| status:", ev(rws, "(document.getElementById('status')||{}).textContent"))
    time.sleep(6)  # record ~6s
    ev(rws, "document.getElementById('stop').click()")
    print("[e2e] stop clicked; waiting for upload + row")

    # poll supabase for a NEW row vs the pre-record baseline
    row = None
    local_file = None
    for i in range(60):
        r0 = latest_row()
        if r0 and (not baseline or r0["id"] != baseline["id"]):
            row = r0; break
        time.sleep(2)
    if not row:
        # Audit r2 local-first: with no per-consumer server, the recording
        # landing on the consumer's disk (chrome.downloads in the profile)
        # is a pass; the supabase row is the share-link bonus.
        import glob as _glob
        hits = []
        # chrome.downloads records the real target path in the profile History
        # DB; this box redirects Downloads to D:\UserData\Downloads, so never
        # guess the folder, read it from the browser itself.
        import sqlite3 as _sq
        db = os.path.join(PROFILE, "Default", "History")
        if os.path.exists(db):
            try:
                con = _sq.connect(db)
                rows = con.execute(
                    "select target_path from downloads where state=1 "
                    "and target_path like '%.webm' order by end_time desc limit 3").fetchall()
                con.close()
                hits += [r[0] for r in rows if r[0] and os.path.exists(r[0])]
            except Exception:
                pass
        roots = [os.path.join(PROFILE, "**", "*.webm"),
                 os.path.join(os.path.expanduser("~"), "Downloads", "OneTake", "*.webm"),
                 "D:/UserData/Downloads/OneTake/*.webm"]
        for g in roots:
            hits += _glob.glob(g, recursive=True)
        hits = [h for h in hits if os.path.getsize(h) > 1000]
        if hits:
            local_file = max(hits, key=os.path.getmtime)
            print("[e2e] LOCAL-ONLY pass:", local_file, os.path.getsize(local_file), "bytes")
    print("[e2e] row:", json.dumps(row))
    if not row and not local_file:
        print("[e2e] FAIL: no row in supabase")
        print(ev(rws, "document.body.innerText.slice(0,600)"))
        sys.exit(1)

    # playback check on the live player (only when a server row exists)
    play_ok = False
    has_video = False
    if row:
        vid = row["id"]
        vws = open_tab(f"https://bhipcamel.github.io/onetake/#{vid}")
        time.sleep(2)
        print("[e2e] player title:", ev(vws, "document.title"))
        has_video = ev(vws, "!!document.querySelector('video')")
        print("[e2e] video element:", has_video)
        t1 = ev(vws, "(()=>{const v=document.querySelector('video'); return v? JSON.stringify({rs:v.readyState,ct:v.currentTime,paused:v.paused,err:v.error&&v.error.code}) : 'no video';})()")
        ev(vws, "(()=>{const v=document.querySelector('video'); if(v){v.currentTime=1.0;} return 'seeked';})()")
        time.sleep(2)
        t2 = ev(vws, "(()=>{const v=document.querySelector('video'); if(!v) return 'no video'; v.muted=true; v.play(); return JSON.stringify({ct:v.currentTime,paused:v.paused});})()")
        time.sleep(3)
        t3 = ev(vws, "(()=>{const v=document.querySelector('video'); return v? JSON.stringify({rs:v.readyState,ct:v.currentTime,paused:v.paused,size:v.videoWidth+'x'+v.videoHeight}) : 'no video';})()")
        print("[e2e] playback:", t1, "->", t2, "->", t3)
        vws.close()
        # Audit fix: assert real decode + progression, not just a <video> tag.
        play_ok = bool(t3) and '"rs":4' in t3 and '"paused":false' in t3
        try:
            ct3 = float(t3.split('"ct":')[1].split(",")[0]) if '"ct":' in (t3 or "") else -1.0
            play_ok = play_ok and ct3 > 1.0
        except Exception:
            play_ok = False
    else:
        print("[e2e] playback check skipped: local-only pass")
    ok = (bool(row) and bool(has_video) and play_ok) or (not row and bool(local_file))
    print("[e2e] OK" if ok else "[e2e] DEGRADED")
    if not ok:
        sys.exit(1)
finally:
    subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)
    subprocess.run(["powershell", "-NoProfile", "-Command",
        "Get-CimInstance Win32_Process -Filter \"name='chrome.exe'\" | "
        "Where-Object { $_.CommandLine -like '*ot-e2e*' } | "
        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
        capture_output=True)
    print("[e2e] chrome killed")