/* app.js - WxLogger field app: Bluetooth link, storage, screens. */
'use strict';
const C = window.WxCore;
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const NUS_SVC = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX  = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';   // we write commands here
const NUS_TX  = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';   // logger notifies lines here
const DEVICE_NAME = 'WxLogger';
const APP_VERSION = 'v5';
const GAP_S = 3 * 120;                                     // break graph lines at gaps longer than this

// ================================================================ settings
const S = (() => {
  const def = { name: '', lat: '', lon: '', tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
                poll: 30, autoTime: true, rangeH: 168, uT: 'C', uW: 'kt', uP: 'hPa' };
  let s = def;
  try { s = Object.assign({}, def, JSON.parse(localStorage.getItem('wx.settings') || '{}')); } catch (e) {}
  return new Proxy(s, { set(o, k, v) { o[k] = v; try { localStorage.setItem('wx.settings', JSON.stringify(o)); } catch (e) {} return true; } });
})();
const siteLat = () => (S.lat === '' || isNaN(+S.lat)) ? null : +S.lat;
const siteLon = () => (S.lon === '' || isNaN(+S.lon)) ? null : +S.lon;

// ================================================================ units (display only; data stay °C, m/s, hPa)
const U = {
  t(c)  { return c == null ? null : S.uT === 'F' ? c * 9 / 5 + 32 : c; },
  w(ms) { return ms == null ? null : { kt: ms / 0.514444, ms, kmh: ms * 3.6, mph: ms / 0.44704 }[S.uW] ?? ms; },
  p(h)  { return h == null ? null : { hPa: h, inHg: h / 33.8639, mmHg: h / 1.333224 }[S.uP] ?? h; },
  tl() { return S.uT === 'F' ? '°F' : '°C'; },
  wl() { return { kt: 'kt', ms: 'm/s', kmh: 'km/h', mph: 'mph' }[S.uW] || 'm/s'; },
  pl() { return S.uP; },
  pd() { return S.uP === 'inHg' ? 2 : 1; },
};

// ================================================================ storage (IndexedDB)
const DB = {
  db: null,
  open() {
    return this.db ? Promise.resolve(this.db) : new Promise((res, rej) => {
      const rq = indexedDB.open('wxlogger', 1);
      rq.onupgradeneeded = () => { const st = rq.result.createObjectStore('rows', { keyPath: 'k' }); st.createIndex('t', 't'); };
      rq.onsuccess = () => { this.db = rq.result; res(this.db); };
      rq.onerror = () => rej(rq.error);
    });
  },
  // Adds rows, skipping ones already stored (same raw line). Resolves to the number added.
  async add(rows) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('rows', 'readwrite'), st = tx.objectStore('rows');
      let added = 0;
      for (const r of rows) {
        const rq = st.add(r);
        rq.onsuccess = () => added++;
        rq.onerror = e => { e.preventDefault(); e.stopPropagation(); };   // duplicate: ignore
      }
      tx.oncomplete = () => { if (added) Data.dirty = true; res(added); };
      tx.onerror = () => rej(tx.error);
    });
  },
  async all() {
    const db = await this.open();
    return new Promise((res, rej) => {
      const rq = db.transaction('rows').objectStore('rows').index('t').getAll();
      rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
    });
  },
  // Newest timestamp among rows logged with the clock set (same rule as wx_sync.py).
  async newestReal() {
    const db = await this.open();
    return new Promise((res, rej) => {
      const rq = db.transaction('rows').objectStore('rows').index('t').openCursor(null, 'prev');
      rq.onsuccess = () => {
        const c = rq.result;
        if (!c) return res(0);
        if (C.realTime(c.value)) return res(c.value.t);
        c.continue();
      };
      rq.onerror = () => rej(rq.error);
    });
  },
  async clear() {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('rows', 'readwrite'); tx.objectStore('rows').clear();
      tx.oncomplete = () => { Data.dirty = true; res(); }; tx.onerror = () => rej(tx.error);
    });
  }
};

// Cached copy of stored rows for the graphs.
const Data = {
  dirty: true, rows: [], real: [], bootRows: 0, gen: 0,
  async load() {
    if (!this.dirty) return;
    const gen = ++this.gen;
    this.dirty = false;                                    // a save during the read sets it again
    const rows = await DB.all();
    if (gen !== this.gen) return;
    this.rows = rows;
    this.real = rows.filter(C.realTime);                   // sorted by t (index order)
    this.bootRows = rows.length - this.real.length;
  }
};

// ================================================================ log
const logLines = [];
function log(s, cls) {
  const t = new Date().toISOString().slice(11, 19);
  logLines.push(`${t} ${s}`);
  if (logLines.length > 500) logLines.splice(0, logLines.length - 500);
  const el = $('log');
  if (el) { el.textContent = logLines.join('\n'); el.scrollTop = el.scrollHeight; }
  if (cls === 'err') console.warn(s);
}

// ================================================================ Bluetooth link
const Link = {
  dev: null, rx: null, tx: null, connected: false, busy: false, downloading: false,
  q: [], waiter: null, buf: '', dec: new TextDecoder(), quiet: false,
  status: null,                                           // last parsed STATUS + phone time it arrived

  onNotify(e) {
    const v = e.target.value;
    Link.buf += Link.dec.decode(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), { stream: true });
    let i;
    while ((i = Link.buf.indexOf('\n')) >= 0) {
      const line = Link.buf.slice(0, i).replace(/[\r ]+$/, '').replace(/^[\r ]+/, '');
      Link.buf = Link.buf.slice(i + 1);
      if (line) Link.onLine(line);
    }
  },
  onLine(line) {
    if (!(this.quiet && C.isDataLine(line))) log('< ' + line);
    if (this.busy) {
      if (this.waiter) { const w = this.waiter; this.waiter = null; w.ok(line); }
      else this.q.push(line);
    } else if (C.isDataLine(line)) {
      // Unrequested row = the record the logger just logged (every 2 min while connected).
      // Shown only. Not stored: storing it would make the next "download new" skip older records.
      const r = C.parseRow(line);
      if (r) Now.show(r, 'logged record');
    }
  },
  nextLine(timeoutMs) {
    if (this.q.length) return Promise.resolve(this.q.shift());
    if (!this.connected) return Promise.reject(new Error('disconnected'));
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => { this.waiter = null; fail(new Error('timeout')); }, timeoutMs);
      this.waiter = { ok: l => { clearTimeout(timer); ok(l); }, fail: e => { clearTimeout(timer); fail(e); } };
    });
  },
  // Gather reply lines until done(line) or the logger goes quiet (like wx_sync.collect_until).
  async collect(done, firstMs = 10000, idleMs = 3000) {
    const lines = []; let t = firstMs;
    for (;;) {
      let l;
      try { l = await this.nextLine(t); } catch (e) { return { lines, ok: false, err: e.message }; }
      lines.push(l);
      if (done(l)) return { lines, ok: true };
      t = idleMs;
    }
  },
  async send(cmd) {
    if (cmd.length + 1 > 20) throw new Error('command too long for one BLE packet');
    log('> ' + cmd);
    const data = new TextEncoder().encode(cmd + '\n');
    if (this.rx.writeValueWithResponse) await this.rx.writeValueWithResponse(data);
    else await this.rx.writeValue(data);
  },
  // Run fn with exclusive use of the link (one command conversation at a time).
  async exclusive(fn) {
    while (this.busy) await sleep(100);
    this.busy = true; this.q = [];
    try { return await fn(); }
    finally { this.busy = false; this.q = []; this.waiter = null; }
  },

  async pick() {
    this.dev = await navigator.bluetooth.requestDevice({ filters: [{ name: DEVICE_NAME }], optionalServices: [NUS_SVC] });
    this.dev.addEventListener('gattserverdisconnected', () => this.onDisconnect());
  },
  async open() {
    const gatt = await Promise.race([this.dev.gatt.connect(),
      sleep(20000).then(() => { throw new Error('connect timed out'); })]);
    const svc = await gatt.getPrimaryService(NUS_SVC);
    this.rx = await svc.getCharacteristic(NUS_RX);
    this.tx = await svc.getCharacteristic(NUS_TX);
    this.tx.removeEventListener('characteristicvaluechanged', this.onNotify);
    this.tx.addEventListener('characteristicvaluechanged', this.onNotify);
    await this.tx.startNotifications();
    this.buf = ''; this.dec = new TextDecoder();
    this.connected = true;
    await sleep(500);
    this.q = [];                                          // ignore anything that arrived first
    UI.conn();
    log('Connected to ' + (this.dev.name || DEVICE_NAME));
  },
  onDisconnect() {
    if (!this.connected) return;
    this.connected = false;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w.fail(new Error('disconnected')); }
    log('Disconnected');
    UI.conn();
  },
  disconnect() { try { if (this.dev && this.dev.gatt.connected) this.dev.gatt.disconnect(); } catch (e) {} this.onDisconnect(); },

  // First thing after a (user) connect: STATUS, then TIME, as wx_sync.py does.
  async handshake() {
    await this.exclusive(async () => {
      await this.send('STATUS');
      const { lines } = await this.collect(() => false, 8000, 2000);
      const st = C.parseStatus(lines);
      st.phoneAt = Date.now();
      if (st.clockSet && st.clock != null) st.offsetBefore = Math.round(st.clock - st.phoneAt / 1000);
      this.status = st;
      Logger.render();
      if (st.last) Now.show(st.last, 'last logged record');
      if (S.autoTime) await this.setTime(true);
    });
  },
  // Must be called inside exclusive().
  async setTime(auto) {
    const now = Math.floor(Date.now() / 1000);
    const newest = await DB.newestReal();
    if (newest && now < newest - 600) {
      log(`NOT setting the logger clock: this phone says ${new Date(now * 1000).toISOString()}, ` +
          `which is earlier than data already downloaded. Check the phone's clock.`, 'err');
      UI.toast('Phone clock looks wrong — logger clock not set', 'bad');
      return false;
    }
    await this.send('TIME ' + now);
    const { lines, ok } = await this.collect(l => l.startsWith('Clock set') || l.startsWith('Usage'), 10000, 3000);
    const good = ok && lines[lines.length - 1].startsWith('Clock set');
    if (good && this.status) { this.status.clock = now; this.status.clockSet = true; this.status.phoneAt = Date.now(); this.status.justSet = true; }
    log(good ? 'Logger clock set from phone.' : 'WARNING: no confirmation that the clock was set.', good ? '' : 'err');
    Logger.render();
    return good;
  }
};

// ================================================================ UI helpers
const UI = {
  conn() {
    const p = $('connPill'), b = $('connectBtn');
    if (Link.downloading) { p.textContent = 'downloading'; p.className = 'pill busy'; }
    else if (Link.connected) { p.textContent = 'connected'; p.className = 'pill on'; }
    else { p.textContent = 'not connected'; p.className = 'pill'; }
    b.textContent = Link.connected ? 'Disconnect' : 'Connect';
    b.className = Link.connected ? '' : 'primary';
    b.disabled = Link.downloading;
  },
  toast(msg, cls) {
    const el = $('dStatus');
    if (el) { el.textContent = msg; el.className = cls || 'muted'; }
  },
  fmt(v, d) { return v == null || !isFinite(v) ? '--' : v.toFixed(d); }
};

function connMsg(html) {
  const el = $('connMsg');
  el.innerHTML = html || '';
  el.hidden = !html;
}

const BLE_HINTS = `<ul style="margin:6px 0 0;padding-left:20px">
  <li>Bluetooth is switched on (quick settings).</li>
  <li>Chrome is allowed to find devices: Android Settings → Apps → Chrome → Permissions → <b>Nearby devices</b> → Allow.</li>
  <li>On Android 11 or older, <b>Location</b> must also be on, and Chrome must have the Location permission.</li>
  <li>The laptop isn't connected to the logger, and you're close to the box.</li>
</ul>`;

async function connectFlow() {
  connMsg(navigator.bluetooth ? 'Opening the Bluetooth device list…' : '');
  if (!navigator.bluetooth) {
    connMsg(`<b>This browser has no Web Bluetooth.</b> Open the app in <b>Chrome</b> (not Firefox, and not a browser built into another app), from its <b>https://</b> address. Address now: ${location.protocol}//${location.host}`);
    return;
  }
  if (Link.connected) { Link.disconnect(); return; }
  try {
    if (!Link.dev) await Link.pick();                      // must be the first await: needs the tap
    connMsg('Connecting…');
    try { await Link.open(); }
    catch (e) {
      log('Could not connect: ' + e.message, 'err');
      Link.dev = null;
      connMsg(`<b>Found the logger but could not connect</b> (${e.message}). Tap Connect again.` + BLE_HINTS);
      return;
    }
    connMsg('');
    await Link.handshake();
  } catch (e) {
    log(`Connect failed: ${e.name}: ${e.message}`, 'err');
    if (e.name === 'NotFoundError' && /cancel/i.test(e.message)) {
      connMsg(`No device chosen. If the list was empty or "WxLogger" wasn't in it, check:` + BLE_HINTS);
      return;
    }
    let avail = null;
    try { avail = await navigator.bluetooth.getAvailability(); } catch (x) {}
    connMsg(`<b>Bluetooth request refused:</b> ${e.name}: ${e.message}` +
      (avail === false ? '<br>Chrome reports <b>no usable Bluetooth adapter</b>.' : '') + BLE_HINTS);
  }
}

// ================================================================ NOW screen
const Now = {
  last: null, lastAt: 0, src: '', lastPoll: 0,
  show(r, src) {
    this.last = r; this.lastAt = Date.now(); this.src = src;
    $('nTa').textContent = UI.fmt(U.t(r.ta), 1);
    $('nTaU').textContent = 'air ' + U.tl();
    $('nW').textContent = UI.fmt(U.w(r.w), 1) + ' ' + U.wl();
    $('nWk').textContent = src === 'live reading' ? 'Wind, mean so far' : 'Wind, 2-min mean';
    $('nG').textContent = r.g == null ? '' : `gust ${U.w(r.g).toFixed(1)} ${U.wl()} (max 3-s)`;
    if (r.d == null) { $('nD').textContent = 'calm'; $('nDc').textContent = ''; $('nArrow').style.visibility = 'hidden'; }
    else {
      $('nD').textContent = r.d.toFixed(0) + '°'; $('nDc').textContent = C.compass(r.d);
      $('nArrow').style.visibility = 'visible';
      $('nArrow').style.transform = `rotate(${r.d}deg)`;    // ↓ at 0° = wind from north blowing south
    }
    $('nRh').textContent = UI.fmt(r.rh, 0) + ' %';
    const ri = (r.ta != null && r.ta < 0) ? C.rhIce(r.rh, r.ta) : null;
    $('nRhi').textContent = ri == null ? '' : `${ri.toFixed(0)} % over ice`;
    $('nP').textContent = UI.fmt(U.p(r.p), U.pd()); $('nPu').textContent = U.pl();
    $('nTb').textContent = UI.fmt(U.t(r.tb), 1); $('nTbu').textContent = U.tl();
    $('nV').textContent = UI.fmt(r.v, 2);
    $('nVs').textContent = 'V (no load)';
    const fl = C.flagNames(r.f).filter(n => n !== 'WIND_DAVIS');
    $('nFlags').textContent = fl.length ? 'Flags: ' + fl.join(', ') : '';
    $('nFlags').className = fl.some(n => /FAIL/.test(n)) ? 'bad' : 'muted';
    this.tick();
  },
  tick() {
    if (!this.last) return;
    const s = Math.round((Date.now() - this.lastAt) / 1000);
    const r = this.last;
    const when = C.realTime(r) ? C.ymdhm(r.t * 1000, S.tz) : `${r.t} s after logger power-up (clock not set)`;
    $('nAge').textContent = s < 90 ? `received ${s} s ago` : `received ${Math.round(s / 60)} min ago`;
    $('nSrc').textContent = `${this.src} · ${when}`;
  },
  async read() {
    if (!Link.connected || Link.downloading) return;
    this.lastPoll = Date.now();
    await Link.exclusive(async () => {
      await Link.send('NOW');
      const { lines } = await Link.collect(C.isDataLine, 10000, 3000);
      const rows = lines.filter(C.isDataLine).map(C.parseRow).filter(Boolean);
      if (rows.length) this.show(rows[rows.length - 1], 'live reading');
    });
  }
};

// ================================================================ download (DUMP)
async function download(full) {
  if (!navigator.bluetooth) return;
  if (!Link.dev) { UI.toast('Connect to the logger first.', 'warn'); return; }
  if (Link.downloading) return;
  Link.downloading = true; UI.conn();
  ['dumpBtn', 'dumpFullBtn'].forEach(id => $(id).disabled = true);
  let lock = null;
  try { lock = await navigator.wakeLock?.request('screen'); } catch (e) {}
  try { await navigator.storage?.persist?.(); } catch (e) {}

  const t0 = Date.now();
  let first = true, finished = false, got = 0, added = 0, battery = null, reported = null;
  const lastT = Link.status?.last && C.realTime(Link.status.last) ? Link.status.last.t : null;
  let estimate = 0;

  for (let attempt = 1; attempt <= 6 && !finished; attempt++) {
    try {
      if (!Link.connected) { UI.toast(`Reconnecting (try ${attempt})…`, 'warn'); await Link.open(); }
      const newest = await DB.newestReal();
      const since = (full && first) ? 0 : (newest ? newest + 1 : 0);
      if (!estimate) estimate = lastT && since ? Math.max(1, (lastT - since) / 120 + 1) : (Link.status?.records || 0);
      log(`DUMP since ${since ? new Date(since * 1000).toISOString() : 'the beginning'}`);
      Link.quiet = true;
      await Link.exclusive(async () => {
        await Link.send('DUMP ' + since);
        first = false;
        let pending = [], wait = 20000;                   // first line waits for the 3-s battery load test
        try {
          for (;;) {
            let l;
            try { l = await Link.nextLine(wait); } catch (e) { log('DUMP stopped: ' + e.message); break; }
            wait = 15000;
            if (l.startsWith('# battery')) { battery = l.slice(2); }
            else if (l.startsWith('# end')) { finished = true; const m = l.match(/(\d+)/); reported = m ? +m[1] : null; break; }
            else if (C.isDataLine(l)) {
              const r = C.parseRow(l);
              if (r) { pending.push(r); got++; }
              if (pending.length >= 250) { added += await DB.add(pending); pending = []; }
              if (got % 50 === 0) progress();
            }
          }
        } finally {
          if (pending.length) added += await DB.add(pending);
        }
      });
      Link.quiet = false;
      if (!finished) {
        UI.toast(`Link dropped after ${got} rows; reconnecting…`, 'warn');
        Link.disconnect();
        await sleep(3000);
      }
    } catch (e) {
      Link.quiet = false;
      log(`Download attempt ${attempt} failed: ${e.message}`, 'err');
      UI.toast(`Attempt ${attempt} failed: ${e.message}`, 'warn');
      await sleep(3000);
    }
  }
  Link.quiet = false;
  function progress() {
    const pct = estimate ? Math.min(99, got / estimate * 100) : 0;
    $('dProg').style.width = pct + '%';
    UI.toast(`${got} rows received (${added} new)…`);
  }

  try { await lock?.release(); } catch (e) {}
  Data.dirty = true;
  try { await DataTab.render(); } catch (e) {}
  Link.downloading = false; UI.conn();
  ['dumpBtn', 'dumpFullBtn'].forEach(id => $(id).disabled = false);
  $('dProg').style.width = finished ? '100%' : '0';
  const secs = Math.round((Date.now() - t0) / 1000);
  if (finished) {
    UI.toast(`Done: ${got} rows received, ${added} new, in ${secs} s.` + (battery ? ` Battery under load: ${battery.replace(/^battery under load:\s*/, '')}` : ''),
      battery && /LOW/.test(battery) ? 'warn' : 'good');
    if (battery) Logger.battery = battery;
  } else {
    UI.toast(`Gave up after ${got} rows (${added} new saved). Tap Download again to continue.`, 'bad');
  }
  Logger.render();
  await DataTab.render();
  Graphs.dirty = true;
}

// ================================================================ graphs
const CHARTS = [
  { title: () => 'Temperature ' + U.tl(), s: [{ f: r => U.t(r.ta), n: 'air', c: '--c1' }, { f: r => U.t(r.tb), n: 'box', c: '--c3' }] },
  { title: () => 'Relative humidity %', s: [{ k: 'rh', n: 'over water', c: '--c1' },
      { f: r => (r.ta != null && r.ta < 0 ? C.rhIce(r.rh, r.ta) : null), n: 'over ice (below 0 °C)', c: '--c4' }] },
  { title: () => 'Station pressure ' + U.pl(), s: [{ f: r => U.p(r.p), n: '', c: '--c1' }] },
  { title: () => 'Wind ' + U.wl(), s: [{ f: r => U.w(r.w), n: 'mean', c: '--c1' }, { f: r => U.w(r.g), n: 'gust', c: '--c2' }], y0: 0 },
  { title: () => 'Wind from ° (true)', s: [{ k: 'd', n: '', c: '--c2', dots: true }], fixed: [0, 360], ticks: [0, 90, 180, 270, 360] },
  { title: () => 'Battery V (no load)', s: [{ k: 'v', n: '', c: '--c3' }] },
];

const Graphs = {
  dirty: true, end: null, cursorT: null, built: false,
  build() {
    const host = $('charts');
    host.innerHTML = '';
    CHARTS.forEach((ch, i) => {
      const d = document.createElement('div'); d.className = 'chart';
      const legend = ch.s.filter(s => s.n).map(s => `<i style="color:var(${s.c})">● ${s.n}</i>`).join('');
      d.innerHTML = `<div class="title"><b></b>${legend}</div><canvas></canvas>`;
      ch.titleEl = d.querySelector('b');
      host.appendChild(d);
      ch.cv = d.querySelector('canvas');
      const pick = e => {
        const rc = ch.cv.getBoundingClientRect();
        const { x0, x1, L, W } = this.geom(rc.width);
        const frac = (e.clientX - rc.left - L) / W;
        this.cursorT = x0 + Math.max(0, Math.min(1, frac)) * (x1 - x0);
        this.draw(); this.readout();
      };
      ch.cv.addEventListener('pointerdown', pick);
      ch.cv.addEventListener('pointermove', e => { if (e.buttons || e.pointerType === 'touch') pick(e); });
    });
    this.built = true;
  },
  span() { return S.rangeH ? S.rangeH * 3600 : null; },
  window() {
    const rows = Data.real;
    if (!rows.length) return null;
    const first = rows[0].t, last = rows[rows.length - 1].t;
    const sp = this.span();
    if (!sp) return [first, Math.max(last, first + 3600)];
    const end = this.end == null ? last : Math.min(Math.max(this.end, first + sp / 4), last);
    return [end - sp, end];
  },
  geom(cssW) { const [x0, x1] = this.window() || [0, 1]; const L = 44, R = 8; return { x0, x1, L, R, W: cssW - L - R }; },
  async show() {
    await Data.load();
    if (!this.built) this.build();
    this.draw();
  },
  draw() {
    if (!this.built) return;
    const win = this.window();
    const tz = S.tz;
    if (!win) { $('rangeLbl').textContent = 'No data yet. Download from the logger on the Data tab.'; CHARTS.forEach(ch => this.clear(ch)); return; }
    const [x0, x1] = win;
    $('rangeLbl').textContent = `${C.ymdhm(x0 * 1000, tz)} → ${C.ymdhm(x1 * 1000, tz)} (${tz}${tz === 'UTC' ? '' : ', ' + C.tzOffsetLabel(x1 * 1000, tz)})` +
      (Data.bootRows ? ` · ${Data.bootRows} rows logged before the clock was set are not graphed` : '');
    const rows = Data.real;
    const i0 = lowerBound(rows, x0 - GAP_S), i1 = lowerBound(rows, x1 + GAP_S);
    const vis = rows.slice(i0, i1);
    CHARTS.forEach(ch => { if (ch.titleEl) ch.titleEl.textContent = ch.title(); this.drawChart(ch, vis, x0, x1); });
  },
  clear(ch) { const cv = ch.cv; if (!cv) return; const ctx = cv.getContext('2d'); ctx.clearRect(0, 0, cv.width, cv.height); },
  drawChart(ch, vis, x0, x1) {
    const cv = ch.cv, dpr = window.devicePixelRatio || 1;
    const cssW = cv.clientWidth || 320, cssH = 150;
    if (cv.width !== Math.round(cssW * dpr)) { cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr); }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const { L, W } = this.geom(cssW), T = 6, B = 20, H = cssH - T - B;
    const css = getComputedStyle(document.documentElement);

    // series -> points with gap markers
    const series = ch.s.map(s => {
      const get = s.f || (r => r[s.k]);
      const pts = []; let prevT = null;
      for (const r of vis) {
        const y = get(r);
        if (y == null || !isFinite(y)) { prevT = null; continue; }
        pts.push({ x: r.t, y, gap: prevT == null || r.t - prevT > GAP_S });
        prevT = r.t;
      }
      return { s, pts };
    });
    let lo = Infinity, hi = -Infinity;
    for (const { pts } of series) for (const p of pts) if (p.x >= x0 && p.x <= x1) { if (p.y < lo) lo = p.y; if (p.y > hi) hi = p.y; }
    if (ch.fixed) [lo, hi] = ch.fixed;
    if (!isFinite(lo)) { lo = 0; hi = 1; }
    if (ch.y0 != null) lo = Math.min(lo, ch.y0);
    if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
    const ticks = ch.ticks || niceTicks(lo, hi, 4);
    if (!ch.fixed) { lo = Math.min(lo, ticks[0]); hi = Math.max(hi, ticks[ticks.length - 1]); }
    const X = t => L + (t - x0) / (x1 - x0) * W, Y = v => T + (1 - (v - lo) / (hi - lo)) * H;

    // grid + y labels
    ctx.font = '12px Barlow, system-ui, sans-serif'; ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(159,180,196,.14)'; ctx.fillStyle = '#9FB4C4'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (const v of ticks) { const y = Math.round(Y(v)) + .5; ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(L + W, y); ctx.stroke(); ctx.fillText(fmtTick(v, ticks), L - 4, y); }
    // x labels
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (const xt of timeTicks(x0, x1, S.tz, W)) {
      const x = Math.round(X(xt.t)) + .5;
      ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + H); ctx.stroke();
      ctx.fillText(xt.label, x, T + H + 4);
    }
    // data
    ctx.save(); ctx.beginPath(); ctx.rect(L, T, W, H); ctx.clip();
    for (const { s, pts } of series) {
      const col = css.getPropertyValue(s.c).trim() || '#5cb8ff';
      const ds = C.downsample(pts, x0, x1, Math.max(50, Math.floor(W)));
      ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1.5;
      if (s.dots) { for (const p of ds) ctx.fillRect(X(p.x) - 1.2, Y(p.y) - 1.2, 2.4, 2.4); continue; }
      ctx.beginPath();
      for (const p of ds) { if (p.gap) ctx.moveTo(X(p.x), Y(p.y)); else ctx.lineTo(X(p.x), Y(p.y)); }
      ctx.stroke();
    }
    ctx.restore();
    // cursor
    if (this.cursorT != null && this.cursorT >= x0 && this.cursorT <= x1) {
      ctx.strokeStyle = '#39FF14'; ctx.globalAlpha = .7;
      const x = Math.round(X(this.cursorT)) + .5; ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + H); ctx.stroke();
      ctx.globalAlpha = 1;
    }
  },
  readout() {
    const rows = Data.real; if (!rows.length || this.cursorT == null) return;
    let i = lowerBound(rows, this.cursorT);
    if (i >= rows.length || (i > 0 && this.cursorT - rows[i - 1].t < rows[i].t - this.cursorT)) i--;
    const r = rows[Math.max(0, i)];
    if (Math.abs(r.t - this.cursorT) > GAP_S) { $('readout').textContent = 'No data at this time.'; return; }
    const ri = r.ta != null && r.ta < 0 ? C.rhIce(r.rh, r.ta) : null;
    $('readout').innerHTML =
      `<b>${C.ymdhm(r.t * 1000, S.tz)}</b> · air ${UI.fmt(U.t(r.ta), 1)} ${U.tl()} · RH ${UI.fmt(r.rh, 0)} %` + (ri != null ? ` (ice ${ri.toFixed(0)} %)` : '') +
      ` · ${UI.fmt(U.p(r.p), U.pd())} ${U.pl()}<br>wind ${UI.fmt(U.w(r.w), 1)} ${U.wl()}, gust ${UI.fmt(U.w(r.g), 1)}, from ${r.d == null ? 'calm' : r.d.toFixed(0) + '° ' + C.compass(r.d)}` +
      ` · box ${UI.fmt(U.t(r.tb), 1)} ${U.tl()} · ${UI.fmt(r.v, 2)} V` +
      (C.flagNames(r.f).filter(n => n !== 'WIND_DAVIS').length ? ` · flags ${C.flagNames(r.f).filter(n => n !== 'WIND_DAVIS').join(', ')}` : '');
  },
  pan(dir) {
    const win = this.window(); if (!win || !this.span()) return;
    this.end = win[1] + dir * this.span() / 2;
    this.draw();
  }
};

function lowerBound(rows, t) { let lo = 0, hi = rows.length; while (lo < hi) { const m = (lo + hi) >> 1; if (rows[m].t < t) lo = m + 1; else hi = m; } return lo; }
function niceTicks(lo, hi, n) {
  const raw = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw) || 10 * mag;
  const out = []; for (let v = Math.floor(lo / step) * step; v <= hi + step * 1e-6; v += step) out.push(+v.toFixed(10));
  if (out[out.length - 1] < hi) out.push(+(out[out.length - 1] + step).toFixed(10));
  return out;
}
function fmtTick(v, ticks) {
  const step = ticks.length > 1 ? Math.abs(ticks[1] - ticks[0]) : 1;
  return v.toFixed(step >= 1 ? 0 : step >= 0.1 ? 1 : 2);
}
// Offset of a zone from UTC at an instant, in seconds.
function tzOffsetS(tSec, tz) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(tSec * 1000));
  const g = k => +p.find(x => x.type === k).value;
  return (Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) / 1000) - tSec;
}
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function timeTicks(x0, x1, tz, widthPx) {
  const H = 3600, D = 86400;
  const steps = [H, 2 * H, 3 * H, 6 * H, 12 * H, D, 2 * D, 7 * D, 14 * D, 30 * D, 61 * D, 91 * D];
  const want = Math.max(2, Math.floor(widthPx / 70));
  const step = steps.find(s => (x1 - x0) / s <= want) || steps[steps.length - 1];
  const off = tzOffsetS(x0, tz);
  const out = [];
  for (let lt = Math.ceil((x0 + off) / step) * step; lt - off <= x1; lt += step) {
    const t = lt - tzOffsetS(lt - off, tz);                // local "round" time -> UTC
    const dt = new Date(lt * 1000);                        // fields read as UTC = local wall time
    const midnight = dt.getUTCHours() === 0 && dt.getUTCMinutes() === 0;
    const label = step < D && !midnight
      ? String(dt.getUTCHours()).padStart(2, '0') + ':' + String(dt.getUTCMinutes()).padStart(2, '0')
      : `${dt.getUTCDate()} ${MON[dt.getUTCMonth()]}`;
    if (t >= x0 && t <= x1) out.push({ t, label });
  }
  return out;
}

// ================================================================ magnetic declination (WMM, offline)
const Mag = {
  key: '', val: null,
  get(ms, lat, lon) {
    if (lat == null || lon == null || !window.WMM) return null;
    const key = `${lat},${lon},${Math.floor(ms / 3600000)}`;      // recompute at most hourly
    if (key === this.key) return this.val;
    const yr = WMM.decimalYear(ms);
    const r = WMM.declination(lat, lon, 0, yr);
    let note = '', cls = 'muted';
    if (r.h < 2000) { note = 'Near the magnetic pole (WMM blackout zone): compass and declination are unreliable here.'; cls = 'bad'; }
    else if (r.h < 6000) { note = 'Near the magnetic pole (WMM caution zone): compass readings may be off.'; cls = 'warn'; }
    if (yr >= WMM.VALID_TO) { note = (note ? note + ' ' : '') + `The ${WMM.MODEL} model expired at ${WMM.VALID_TO}: update wmm.js.`; cls = 'warn'; }
    this.key = key; this.val = { dec: r.dec, h: r.h, note, cls };
    return this.val;
  },
  fmt(d) { return `${Math.abs(d).toFixed(1)}° ${d >= 0 ? 'E' : 'W'}`; }
};

// ================================================================ clocks
const Clocks = {
  tick() {
    const now = Date.now(), tz = S.tz;
    $('cUtc').textContent = C.hm(now, 'UTC', true);
    $('cUtcD').textContent = C.ymdInZone(now, 'UTC');
    $('cLocH').textContent = `Site local time · ${tz}`;
    $('cLoc').textContent = C.hm(now, tz, true);
    const lat = siteLat(), lon = siteLon();
    const mag = Mag.get(now, lat, lon);
    $('cLocD').textContent = `${C.ymdInZone(now, tz)} · ${C.tzOffsetLabel(now, tz)}` + (mag ? ` · Decl ${Mag.fmt(mag.dec)}` : '');
    $('cDeclNote').innerHTML = !mag ? 'Magnetic declination: set the site position in Settings.'
      : mag.note ? `<span class="${mag.cls}">${mag.note}</span>` : '';
    $('cSunNeedPos').hidden = lat != null && lon != null;
    $('cSun').hidden = !(lat != null && lon != null);
    if (lat != null && lon != null) {
      const noon = C.solarNoonForLocalDate(C.ymdInZone(now, tz), lon, tz);
      $('cNoonL').textContent = C.hm(noon, tz);
      $('cNoonU').textContent = `${C.hm(noon, 'UTC')} UTC`;
      const sp = C.sunPosition(now, lat, lon), el = sp.el;
      $('cEl').textContent = el.toFixed(1) + '°';
      $('cAz').textContent = sp.az.toFixed(0) + '°';
      const magAz = mag ? ((sp.az - mag.dec) % 360 + 360) % 360 : null;
      $('cAzC').textContent = C.compass(sp.az) + (magAz != null ? ` · ${magAz.toFixed(0)}° magnetic` : '') + (el < 0 ? ' · below the horizon' : '');
      $('cAzA').style.transform = `rotate(${sp.az}deg)`;
      let rate = C.sunPosition(now + 1800000, lat, lon).az - C.sunPosition(now - 1800000, lat, lon).az;
      rate = ((rate + 540) % 360) - 180;                     // degrees per hour, wrapped
      $('cAzR').textContent = (rate >= 0 ? '+' : '') + rate.toFixed(1) + '°';
      const di = C.dayInfo(noon, lat, lon);
      $('cElN').textContent = `${di.noonEl.toFixed(1)}° at solar noon`;
      if (di.type === 'midnight-sun') $('cDay').textContent = `Midnight sun. Lowest about ${di.midnightEl.toFixed(1)}° near ${C.hm(noon + 43200000, tz)}.`;
      else if (di.type === 'polar-night') $('cDay').textContent = `Polar night. Highest ${di.noonEl.toFixed(1)}° at solar noon.`;
      else {
        const len = (di.set - di.rise) / 60000;
        $('cDay').textContent = `Sunrise ${C.hm(di.rise, tz)} · sunset ${C.hm(di.set, tz)} · ${Math.floor(len / 60)} h ${Math.round(len % 60)} min of daylight`;
      }
    }
    const st = Link.status;
    if (st && st.clock != null) {
      const loggerNow = st.clock + (now - st.phoneAt) / 1000;
      const diff = Math.round(loggerNow - now / 1000);
      $('cLogger').innerHTML = st.clockSet
        ? `Logger clock ${st.justSet ? 'was set from this phone' : 'is set'}${st.justSet ? '' : `, ${Math.abs(diff)} s ${diff >= 0 ? 'ahead of' : 'behind'} this phone`}` +
          (st.offsetBefore != null ? `. Before setting it was ${Math.abs(st.offsetBefore)} s ${st.offsetBefore >= 0 ? 'ahead' : 'behind'}.` : '.')
        : `<span class="warn">Logger clock NOT set</span> (records are timestamped from power-up).`;
    }
    Now.tick();
  }
};

// ================================================================ data tab
const DataTab = {
  async render() {
    await Data.load();
    const rows = Data.real;
    if (!Data.rows.length) { $('dSummary').textContent = 'No data on this phone yet.'; }
    else {
      const a = rows[0], b = rows[rows.length - 1];
      $('dSummary').innerHTML = `<b>${Data.rows.length}</b> records on this phone` +
        (rows.length ? `, ${C.ymdhm(a.t * 1000, S.tz)} → ${C.ymdhm(b.t * 1000, S.tz)}` : '') +
        (Data.bootRows ? `<br>${Data.bootRows} logged before the clock was set (timestamps are seconds since power-up)` : '');
    }
    try {
      const est = await navigator.storage?.estimate?.();
      const per = await navigator.storage?.persisted?.();
      if (est) $('storageMsg').textContent = `Using ${(est.usage / 1e6).toFixed(1)} MB. ` +
        (per ? 'Storage is marked persistent.' : 'Storage is not yet marked persistent (Chrome decides; install the app to the home screen to help).');
    } catch (e) {}
  },
  async exportCsv() {
    await Data.load();
    if (!Data.rows.length) return alert('Nothing to export yet.');
    const blob = new Blob([C.toCsv(Data.rows)], { type: 'text/csv' });
    const name = `wxlogger_${(S.name || 'site').replace(/[^\w-]+/g, '_')}_${new Date().toISOString().slice(0, 10)}.csv`;
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  },
  async importCsv(file) {
    const rows = C.fromCsv(await file.text());
    const added = await DB.add(rows);
    alert(`Read ${rows.length} rows from ${file.name}; ${added} were new.`);
    Graphs.dirty = true;
    await this.render();
  }
};

// ================================================================ logger tab
const Logger = {
  battery: null,
  render() {
    const st = Link.status;
    if (!st) { $('lStatus').textContent = Link.connected ? 'Connected.' : 'Not connected.'; return; }
    const parts = [];
    if (st.records != null) parts.push(`Records: <b>${st.records}</b> of ${st.capacity} (${st.daysLeft.toFixed(1)} days left)`);
    if (st.flashOk != null) parts.push(`Flash: ${st.flashOk ? '<span class="good">OK</span>' : '<span class="bad">NOT FOUND</span>'}`);
    if (st.wind) parts.push(`Anemometer: ${st.wind}`);
    if (st.battery != null) parts.push(`Battery: ${st.battery.toFixed(3)} V (no load)`);
    if (this.battery) parts.push(`Last download: ${this.battery}`);
    parts.push(st.clockSet ? 'Clock: set' : '<span class="warn">Clock: NOT SET</span>');
    $('lStatus').innerHTML = parts.join('<br>');
  },
  async command(cmd) {
    if (!Link.connected) return alert('Connect first.');
    if (Link.downloading) return alert('Wait for the download to finish.');
    cmd = cmd.trim().toUpperCase();
    if (!cmd) return;
    if (cmd.length > 19) return alert('Commands must be 19 characters or fewer.');
    const slow = /^(ERASE|DUMP)/.test(cmd);
    if (/^DUMP/.test(cmd)) return alert('Use the Data tab to download.');
    await Link.exclusive(async () => {
      if (cmd.startsWith('TIME')) { await Link.setTime(false); return; }
      try { await Link.send(cmd); }
      catch (e) { log('Send failed: ' + e.message, 'err'); return; }
      const done = cmd.startsWith('ERASE YES') ? (l => l.startsWith('Log erased')) : (() => false);
      const { lines, err } = await Link.collect(done, slow ? 60000 : 10000, slow ? 60000 : 3000);
      if (!lines.length) log('(no reply)');
      if (err === 'disconnected') log('Connection lost after the command was sent. Do not resend blindly: reconnect and check STATUS.', 'err');
      if (cmd === 'STATUS') { const s = C.parseStatus(lines); s.phoneAt = Date.now(); Link.status = s; }
      if (cmd.startsWith('ERASE YES') && lines.some(l => l.startsWith('Log erased')) && Link.status) Link.status.records = 0;
    });
    this.render();
  },
  async erase() {
    const ok = await confirmTyped('This wipes <b>every record on the logger</b>. Download and export first.<br>Type <b>YES</b> to erase.', 'YES');
    if (ok) await this.command('ERASE YES');
  }
};

function confirmTyped(html, word) {
  return new Promise(res => {
    const dlg = $('confirmDlg');
    $('confirmText').innerHTML = html; $('confirmInput').value = '';
    dlg.onclose = () => res(dlg.returnValue === 'ok' && $('confirmInput').value.trim() === word);
    dlg.showModal();
  });
}

// ================================================================ wiring
function setTab(name) {
  document.querySelectorAll('section.tab').forEach(s => s.classList.toggle('active', s.id === 'tab-' + name));
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  if (name === 'graphs') Graphs.show();
  if (name === 'settings') DataTab.render();
  if (name === 'logger') { Logger.render(); DataTab.render(); $('log').textContent = logLines.join('\n'); }
  window.scrollTo(0, 0);
}

function siteSub() {
  $('siteSub').textContent = [S.name || 'High Latitude Logistics', APP_VERSION, navigator.bluetooth ? '' : 'no Web Bluetooth']
    .filter(Boolean).join(' · ');
}

function initSettingsUi() {
  siteSub();
  $('sName').value = S.name; $('sLat').value = S.lat; $('sLon').value = S.lon;
  let zones = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch (e) {}
  if (!zones.includes('UTC')) zones.unshift('UTC');
  if (!zones.includes(S.tz)) zones.unshift(S.tz);
  $('sTz').innerHTML = zones.map(z => `<option${z === S.tz ? ' selected' : ''}>${z}</option>`).join('');
  $('sName').onchange = e => { S.name = e.target.value.trim(); siteSub(); };
  // units
  [['uT', 'uT'], ['uW', 'uW'], ['uP', 'uP']].forEach(([id, key]) => {
    $(id).value = S[key];
    $(id).onchange = e => { S[key] = e.target.value; if (Now.last) Now.show(Now.last, Now.src); Graphs.draw(); Graphs.readout(); };
  });
  const coord = (id, key, lim) => $(id).onchange = e => {
    const v = e.target.value.trim();
    if (v === '' || (!isNaN(+v) && Math.abs(+v) <= lim)) { S[key] = v; e.target.style.borderColor = ''; Clocks.tick(); }
    else e.target.style.borderColor = 'var(--bad)';
  };
  coord('sLat', 'lat', 90); coord('sLon', 'lon', 180);
  $('sTz').onchange = e => { S.tz = e.target.value; Clocks.tick(); Graphs.dirty = true; };
  $('gpsBtn').onclick = () => {
    if (!navigator.geolocation) return ($('gpsMsg').textContent = 'No location on this device.');
    $('gpsMsg').textContent = 'Waiting for GPS (can take a minute outdoors with no network)…';
    navigator.geolocation.getCurrentPosition(p => {
      S.lat = p.coords.latitude.toFixed(4); S.lon = p.coords.longitude.toFixed(4);
      $('sLat').value = S.lat; $('sLon').value = S.lon;
      $('gpsMsg').textContent = `Got ${S.lat}, ${S.lon} (±${Math.round(p.coords.accuracy)} m).`; Clocks.tick();
    }, err => { $('gpsMsg').textContent = 'GPS failed: ' + err.message; }, { enableHighAccuracy: true, timeout: 120000, maximumAge: 600000 });
  };
  $('pollSel').value = String(S.poll);
  $('pollSel').onchange = e => { S.poll = +e.target.value; };
  $('autoTime').checked = !!S.autoTime;
  $('autoTime').onchange = e => { S.autoTime = e.target.checked; };
  document.querySelectorAll('#rangeSeg button').forEach(b => {
    b.classList.toggle('on', +b.dataset.h === S.rangeH);
    b.onclick = () => { S.rangeH = +b.dataset.h; document.querySelectorAll('#rangeSeg button').forEach(x => x.classList.toggle('on', x === b)); Graphs.end = null; Graphs.draw(); };
  });
}

function init() {

  if (!navigator.bluetooth) {
    $('noBle').hidden = false;
    ['nowBtn', 'dumpBtn', 'dumpFullBtn'].forEach(id => $(id).disabled = true);
  }
  initSettingsUi();
  UI.conn();
  document.querySelectorAll('nav button').forEach(b => b.onclick = () => setTab(b.dataset.tab));
  $('connectBtn').onclick = connectFlow;
  $('nowBtn').onclick = () => Link.connected ? Now.read() : alert('Connect first.');
  $('dumpBtn').onclick = () => download(false);
  $('dumpFullBtn').onclick = () => download(true);
  $('exportBtn').onclick = () => DataTab.exportCsv();
  $('importBtn').onclick = () => $('importFile').click();
  $('importFile').onchange = e => { if (e.target.files[0]) DataTab.importCsv(e.target.files[0]); e.target.value = ''; };
  $('clearBtn').onclick = async () => {
    if (await confirmTyped('Delete every record stored <b>on this phone</b>? (The logger is not touched.) Type <b>DELETE</b>.', 'DELETE')) {
      await DB.clear(); Graphs.dirty = true; await DataTab.render();
    }
  };
  document.querySelectorAll('[data-cmd]').forEach(b => b.onclick = () => Logger.command(b.dataset.cmd));
  $('timeBtn').onclick = () => Logger.command('TIME');
  $('rawBtn').onclick = () => {
    const c = $('rawCmd').value.trim().toUpperCase();
    if (c.startsWith('ERASE')) return Logger.erase();
    Logger.command(c); $('rawCmd').value = '';
  };
  $('eraseBtn').onclick = () => Logger.erase();
  $('panL').onclick = () => Graphs.pan(-1);
  $('panR').onclick = () => Graphs.pan(1);
  $('panEnd').onclick = () => { Graphs.end = null; Graphs.draw(); };
  window.addEventListener('resize', () => { if ($('tab-graphs').classList.contains('active')) Graphs.draw(); });

  // 1-s heartbeat: clocks, reading age, auto-refresh
  setInterval(() => {
    Clocks.tick();
    if (S.poll > 0 && Link.connected && !Link.busy && !Link.downloading && Date.now() - Now.lastPoll >= S.poll * 1000) {
      Now.read().catch(e => log('NOW failed: ' + e.message, 'err'));
    }
  }, 1000);
  Clocks.tick();
  DataTab.render();
  document.fonts?.ready.then(() => { if ($('tab-graphs').classList.contains('active')) Graphs.draw(); });
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
