# WxLogger field app (Chrome web app for Android)

Six files, no build step, no libraries, no network needed after the first load.

| File | What it is |
|---|---|
| index.html | screens and styles |
| app.js | Bluetooth link, download/resume, storage, graphs, clocks |
| core.js | pure logic: CSV parsing, solar noon, RH over ice (tested separately) |
| sw.js | offline cache. **Bump `VERSION` whenever you change any file** |
| manifest.webmanifest, icon-*.png | lets Chrome install it to the home screen |

## Set up (once, while you still have internet)

Web Bluetooth only runs on an `https://` page, so the files have to be hosted somewhere once.
GitHub Pages is free and simple:

1. Make a new public GitHub repo, e.g. `wxlogger-app`, and upload all six files to the top level.
2. Repo → Settings → Pages → Source: *Deploy from a branch*, branch `main`, folder `/ (root)` → Save.
3. After a minute, open `https://<your-user>.github.io/wxlogger-app/` in **Chrome on the Android phone**.
4. Chrome menu (⋮) → **Add to home screen** / **Install app**.
5. Open it once from the home-screen icon, then turn on airplane mode and open it again to confirm it works offline.
6. Give it the "Nearby devices" (and, if asked, location) permission the first time you tap Connect.

Do this on **every phone** going south, and test against the real logger before you leave.

## Using it

- **Connect**: pick "WxLogger". The app sends STATUS and then `TIME <phone time>`, as wx_sync.py does
  (you can turn this off on the Logger tab). If the phone's clock is earlier than data you've already
  downloaded, it refuses to set the logger's clock and tells you why.
- **Now**: "Read now" sends NOW. Auto-refresh is optional (15/30/60 s). The 2-minute logged record also
  appears on its own while you're connected.
- **Data → Download new records**: sends `DUMP <newest saved + 1>`. If the link drops, the app reconnects
  and resumes, up to 6 tries. Records logged before the clock was set are re-sent on every DUMP and kept once.
- **Export CSV / Import CSV**: same format as wx_sync.py, so you can merge laptop and phone downloads.
- **Clocks**: UTC, the site's local time (pick the camp's zone), solar noon, sun elevation and true bearing, and midnight sun / sunrise-sunset.
  Lat/lon come from "Use phone GPS" or typed in.
- **Logger**: STATUS, VANE, SCAN, WIND, set the clock, raw commands, and ERASE YES (you have to type YES).

## Things to know

- Only one Bluetooth connection at a time: disconnect the laptop first.
- Keep the app in the foreground during a download. It holds the screen awake, but Android may suspend a
  backgrounded browser tab.
- Data lives in Chrome's storage for this site. Clearing Chrome's site data or uninstalling the app deletes it.
  **Export after every download.**
- Wind on the Now screen from "Read now" is the mean *so far* in the logger's current 2-minute interval (firmware behaviour).
- RH over ice uses the Magnus formula with WMO coefficients and is shown only below 0 °C.
- Updating: edit, bump `VERSION` in sw.js, push. Phones pick up the change after opening the app twice while online.
