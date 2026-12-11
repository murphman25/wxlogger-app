# WxLogger field app · High Latitude Logistics (Chrome web app for Android)

No build step, no libraries, no network needed after the first load.

| File | What it is |
|---|---|
| index.html | screens, branding and styles |
| app.js | Bluetooth link, download/resume, storage, graphs, clocks, units |
| core.js | pure logic: CSV parsing, solar noon and sun position, RH over ice |
| wmm.js | World Magnetic Model 2025 (NOAA/BGS), for magnetic declination offline. Valid to 2030 |
| sw.js | offline cache. **Bump `VERSION` here and `APP_VERSION` in app.js whenever you change any file** |
| manifest.webmanifest, icon-192.png, icon-512.png, logo-96.png | home-screen install and HLL icon |
| fonts/ (folder) | Barlow Condensed for the header, card titles and footer, bundled so it works offline (SIL Open Font License) |

## Set up or update (while you still have internet)

1. On a computer, open the **public** GitHub repo → **Add file → Upload files**. Drag in all the files above,
   **including the `fonts` folder itself** (drag the folder; Chrome and Edge keep it as a folder). Commit.
   README.md is optional.
2. First time only: the repo's **Settings → Pages** (left sidebar, under "Code and automation") →
   Source: **Deploy from a branch**, branch `main`, folder `/ (root)` → Save.
3. After a minute, open the app on each phone while online. The version next to the title should read **v7**.
4. First install: Chrome menu (⋮) → **Add to home screen** / **Install app**. Then test once in airplane mode.
5. Chrome needs Android's **Nearby devices** permission (Settings → Apps → Chrome → Permissions), and Bluetooth on.
   After granting it, fully close and reopen the app.

## Tabs

- **Now**: current conditions (Read now / auto-refresh), UTC, site local time with magnetic declination,
  and the sun: solar noon, elevation, true bearing (plus magnetic), how fast the bearing is changing, and midnight sun or sunrise/sunset.
- **Graphs**: temperature, RH, pressure, wind, direction and battery, from 24 h to all data. Tap a graph to read values.
- **Settings**: clock check, site (name, lat/lon or phone GPS, time zone), units, CSV export/import, phone storage.
- **Logger**: status, download, commands, log, erase.

## Things to know

- Units default to °C, kt and hPa. They change the display only: exported CSVs stay in °C, m/s and hPa (same as wx_sync.py).
- Declination comes from WMM2025 at the site's lat/lon, sea level, today's date. The app warns inside
  NOAA's caution zone (horizontal field under 6000 nT) and blackout zone (under 2000 nT) near the magnetic poles,
  and when the model passes its 2030 end date. WMM does not include local magnetic anomalies or magnetic storms.
- Only one Bluetooth connection at a time: disconnect the laptop first.
- Keep the app in the foreground during a download.
- Data lives in Chrome's storage for this site. **Export after every download.**
- Wind from "Read now" is the mean *so far* in the logger's current 2-minute interval (firmware behaviour).
