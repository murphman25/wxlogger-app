/* core.js - pure functions (no DOM, no Bluetooth). Loaded by the page and by tests. */
(function (root) {
  'use strict';

  const HEADER = 'unix,flags,t_air_c,rh_pct_water,p_hpa,t_box_c,wind_ms,gust_ms,dir_deg,vbat_v';
  const FLAG = { TIME_NOT_SET: 1, FIRST_AFTER_BOOT: 2, SHT_FAIL: 4, BMP_FAIL: 8,
                 VANE_DEADBAND: 16, LOG_WINDOW_LONG: 32, WIND_DAVIS: 64 };
  const FLAG_NAMES = ['TIME_NOT_SET', 'FIRST_AFTER_BOOT', 'SHT_FAIL', 'BMP_FAIL',
                      'VANE_DEADBAND', 'LOG_WINDOW_LONG', 'WIND_DAVIS'];

  const ROW_RE = /^\d+,\d+,/;
  function isDataLine(line) { return ROW_RE.test(line); }

  // "1797000000,64,-12.34,..." -> record object. Returns null if malformed.
  // k is the raw line: it is the de-duplication key, exactly like wx_sync.py.
  function parseRow(line) {
    line = line.trim();
    if (!isDataLine(line)) return null;
    const c = line.split(',');
    if (c.length !== 10) return null;
    const n = s => (s === '' ? null : Number(s));
    const r = { k: line, t: Number(c[0]), f: Number(c[1]),
                ta: n(c[2]), rh: n(c[3]), p: n(c[4]), tb: n(c[5]),
                w: n(c[6]), g: n(c[7]), d: n(c[8]), v: n(c[9]) };
    if (!Number.isFinite(r.t) || !Number.isFinite(r.f)) return null;
    // Failed sensors are written as zeros by the firmware: blank them.
    if (r.f & FLAG.SHT_FAIL) { r.ta = null; r.rh = null; }
    if (r.f & FLAG.BMP_FAIL) { r.p = null; r.tb = null; }
    return r;
  }

  function flagNames(f) { return FLAG_NAMES.filter((_, i) => f & (1 << i)); }
  function realTime(r) { return !(r.f & FLAG.TIME_NOT_SET); }

  // STATUS reply -> {records, capacity, flashOk, wind, battery, clock, clockSet}
  function parseStatus(lines) {
    const s = {};
    for (const l of lines) {
      let m;
      if ((m = l.match(/^Records:\s*(\d+)\s+of\s+(\d+)/))) { s.records = +m[1]; s.capacity = +m[2]; }
      else if (l.startsWith('Flash:')) s.flashOk = /OK/.test(l);
      else if ((m = l.match(/^Wind:\s*(.+)$/))) s.wind = m[1];
      else if ((m = l.match(/^Battery:\s*([\d.]+)/))) s.battery = +m[1];
      else if ((m = l.match(/^Clock:\s*(\d+)\s*\((.*)\)/))) { s.clock = +m[1]; s.clockSet = m[2].startsWith('set'); }
      else if (isDataLine(l)) s.last = parseRow(l);
    }
    if (s.records != null && s.capacity) s.daysLeft = (s.capacity - s.records) * 120 / 86400;
    return s;
  }

  // ---- humidity: RH over water -> RH over ice (Magnus form, WMO-No. 8 coefficients)
  function esWater(t) { return 6.112 * Math.exp(17.62 * t / (243.12 + t)); }
  function esIce(t)   { return 6.112 * Math.exp(22.46 * t / (272.62 + t)); }
  function rhIce(rhWater, t) {
    if (rhWater == null || t == null) return null;
    return rhWater * esWater(t) / esIce(t);
  }

  // ---- sun (NOAA spreadsheet algorithm). lon east-positive, lat north-positive.
  const D2R = Math.PI / 180, R2D = 180 / Math.PI;
  function julianDay(ms) { return ms / 86400000 + 2440587.5; }

  function sunParams(ms) {
    const T = (julianDay(ms) - 2451545) / 36525;
    const L0 = ((280.46646 + T * (36000.76983 + T * 0.0003032)) % 360 + 360) % 360;
    const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
    const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
    const Mr = M * D2R;
    const C = Math.sin(Mr) * (1.914602 - T * (0.004817 + 0.000014 * T)) +
              Math.sin(2 * Mr) * (0.019993 - 0.000101 * T) + Math.sin(3 * Mr) * 0.000289;
    const omega = 125.04 - 1934.136 * T;
    const lambda = L0 + C - 0.00569 - 0.00478 * Math.sin(omega * D2R);
    const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
    const eps = eps0 + 0.00256 * Math.cos(omega * D2R);
    const decl = Math.asin(Math.sin(eps * D2R) * Math.sin(lambda * D2R)) * R2D;
    const y = Math.tan(eps * D2R / 2) ** 2;
    const L0r = L0 * D2R;
    const eot = 4 * R2D * (y * Math.sin(2 * L0r) - 2 * e * Math.sin(Mr) +
      4 * e * y * Math.sin(Mr) * Math.cos(2 * L0r) - 0.5 * y * y * Math.sin(4 * L0r) -
      1.25 * e * e * Math.sin(2 * Mr));                       // minutes
    return { decl, eot };
  }

  // Solar noon nearest to the given UTC day (dayMs = any time that UTC day). Returns ms.
  function solarNoon(dayMs, lon) {
    const day0 = Math.floor(dayMs / 86400000) * 86400000;
    let noonMin = 720 - 4 * lon;
    for (let i = 0; i < 3; i++) {                            // refine EoT at the noon instant
      noonMin = 720 - 4 * lon - sunParams(day0 + noonMin * 60000).eot;
    }
    return day0 + noonMin * 60000;
  }

  // Solar noon that falls on the given *local* calendar date at the site.
  // localDate = 'YYYY-MM-DD'; tz = IANA zone. Search the UTC days around it.
  function solarNoonForLocalDate(localDate, lon, tz) {
    const base = Date.parse(localDate + 'T12:00:00Z');
    for (const off of [0, -1, 1, -2, 2]) {
      const n = solarNoon(base + off * 86400000, lon);
      if (ymdInZone(n, tz) === localDate) return n;
    }
    return solarNoon(base, lon);
  }

  function sunElevation(ms, lat, lon) {
    const { decl, eot } = sunParams(ms);
    const minUtc = ((ms % 86400000) + 86400000) % 86400000 / 60000;
    const tst = minUtc + eot + 4 * lon;
    let ha = tst / 4 - 180;
    const cz = Math.sin(lat * D2R) * Math.sin(decl * D2R) +
               Math.cos(lat * D2R) * Math.cos(decl * D2R) * Math.cos(ha * D2R);
    const el = 90 - Math.acos(Math.max(-1, Math.min(1, cz))) * R2D;
    return el;                                               // geometric, no refraction
  }

  // Sun position now: elevation (deg, geometric) and azimuth (deg true, clockwise from north).
  function sunPosition(ms, lat, lon) {
    const { decl, eot } = sunParams(ms);
    const minUtc = ((ms % 86400000) + 86400000) % 86400000 / 60000;
    const ha = ((minUtc + eot + 4 * lon) / 4 - 180) * D2R;
    const la = lat * D2R, de = decl * D2R;
    const cz = Math.sin(la) * Math.sin(de) + Math.cos(la) * Math.cos(de) * Math.cos(ha);
    const el = 90 - Math.acos(Math.max(-1, Math.min(1, cz))) * R2D;
    const az = (Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(la) - Math.tan(de) * Math.cos(la)) * R2D + 180 + 360) % 360;
    return { el, az };
  }

  // Day type at the site for a given solar noon: 'midnight-sun', 'polar-night' or normal
  // with sunrise/sunset (ms). Uses the standard -0.833 deg horizon (refraction + disc).
  function dayInfo(noonMs, lat, lon) {
    const { decl } = sunParams(noonMs);
    const cosH = (Math.cos(90.833 * D2R) - Math.sin(lat * D2R) * Math.sin(decl * D2R)) /
                 (Math.cos(lat * D2R) * Math.cos(decl * D2R));
    const noonEl = sunElevation(noonMs, lat, lon);
    const midnightEl = sunElevation(noonMs + 12 * 3600000, lat, lon);
    if (cosH < -1) return { type: 'midnight-sun', noonEl, midnightEl };
    if (cosH > 1)  return { type: 'polar-night', noonEl, midnightEl };
    const H = Math.acos(cosH) * R2D;                         // degrees; 1 deg = 4 min
    return { type: 'normal', noonEl, midnightEl,
             rise: noonMs - H * 4 * 60000, set: noonMs + H * 4 * 60000 };
  }

  // ---- time formatting in an IANA zone
  function ymdInZone(ms, tz) {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date(ms));
    const g = t => p.find(x => x.type === t).value;
    return `${g('year')}-${g('month')}-${g('day')}`;
  }
  function hm(ms, tz, sec) {
    return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit',
      second: sec ? '2-digit' : undefined, hourCycle: 'h23' }).format(new Date(ms));
  }
  function ymdhm(ms, tz) { return ymdInZone(ms, tz) + ' ' + hm(ms, tz); }
  function tzOffsetLabel(ms, tz) {
    try {
      const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' })
        .formatToParts(new Date(ms)).find(x => x.type === 'timeZoneName');
      return p ? p.value : '';
    } catch (e) { return ''; }
  }

  function compass(deg) {
    if (deg == null) return '';
    const n = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
    return n[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];
  }

  // Rows -> CSV text in the same format as wx_sync.py (header + raw lines).
  function toCsv(rows) { return HEADER + '\n' + rows.map(r => r.k).join('\n') + '\n'; }

  // CSV text -> rows (accepts wx_sync.py output; skips header and junk).
  function fromCsv(text) {
    const out = [];
    for (const l of text.split(/\r?\n/)) { const r = parseRow(l); if (r) out.push(r); }
    return out;
  }

  // Bucket rows for drawing: at most ~2 points per pixel column (min and max).
  function downsample(pts, x0, x1, cols) {
    if (pts.length <= cols * 2) return pts;
    const out = [], span = (x1 - x0) / cols;
    let b = -1, lo = null, hi = null;
    const push = () => { if (lo) { if (lo.x <= hi.x) out.push(lo, hi); else out.push(hi, lo); } };
    for (const p of pts) {
      const nb = Math.floor((p.x - x0) / span);
      if (nb !== b || p.gap) { push(); b = nb; lo = hi = p; if (p.gap) out.push({ ...p }); continue; }
      if (p.y < lo.y) lo = p;
      if (p.y > hi.y) hi = p;
    }
    push();
    return out;
  }

  const api = { HEADER, FLAG, FLAG_NAMES, isDataLine, parseRow, flagNames, realTime, parseStatus,
    rhIce, esWater, esIce, sunParams, solarNoon, solarNoonForLocalDate, sunElevation, sunPosition, dayInfo,
    ymdInZone, hm, ymdhm, tzOffsetLabel, compass, toCsv, fromCsv, downsample };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WxCore = api;
})(this);
