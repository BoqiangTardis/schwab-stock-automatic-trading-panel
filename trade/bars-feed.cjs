'use strict';

const fs = require('node:fs');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { structure, withFrames } = require('./lower-low.cjs');
const { createTradingViewBars } = require('./tradingview-bars.cjs');
const BRIDGE = 'http://127.0.0.1:8766';
const ET_CLOCK = new Intl.DateTimeFormat('en-US', {timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const FRESH_MS = 4 * 60_000;

function createSchwabBars({ symbol, quote, request = fetch, now = Date.now }) {
  return async abort => {
    const timeout = AbortSignal.timeout(4000);
    const response = await request(`${BRIDGE}/bars?symbol=${symbol}&timeframe=1&session=extended&limit=480`,
      { signal: abort ? AbortSignal.any([abort, timeout]) : timeout, redirect: 'error' });
    if (!response.ok) throw Error('The Schwab candles endpoint did not respond');
    const rows = ((await response.json()).bars || [])
      .filter(bar => Number.isSafeInteger(bar?.time) && [bar.open, bar.high, bar.low, bar.close].every(v => Number.isFinite(v) && v > 0))
      .map(bar => ({ start: bar.time, open: bar.open, high: Math.max(bar.high, bar.open, bar.close), low: Math.min(bar.low, bar.open, bar.close), close: bar.close }))
      .sort((a, b) => a.start - b.start)
      .filter((row, i, sorted) => i === 0 || row.start > sorted[i - 1].start);
    const observedAt = now();
    if (!rows.length || observedAt - rows.at(-1).start > FRESH_MS) throw Error('Schwab has no minute candles for this symbol right now (only TradingView covers the overnight session)');
    const usable = rows.filter(row => row.start <= observedAt);
    const frame = withFrames(structure(usable, observedAt), usable, observedAt, true);

    if (quote) {
      try {
        const q = await quote(abort);

        for (const f of [frame, frame.frames[5]]) {
          if (!f || !(Number.isFinite(q?.price) && q.price > 0 && Number.isSafeInteger(q.t) && q.t >= f.barStart && q.t <= observedAt + 2000)) continue;
          const c = f.current;
          f.current = c ? { ...c, low: Math.min(c.low, q.price), high: Math.max(c.high, q.price), close: q.price }
            : { start: f.barStart, open: q.price, high: q.price, low: q.price, close: q.price };
        }
      } catch (error) { if (abort?.aborted) throw error; }
    }
    return { ...frame, symbol, source: 'schwab', resolution: '1', rows: usable };
  };
}

const TICK_DIR = path.join(__dirname, '..', 'output', 'price_alert', 'tick-bars');
const KEEP_MINUTES = 600;
const TICK_MAX_AGE = 30_000;
const BAND = 0.003;
const ticksBySymbol = new Map();

function createTradeBars({ symbol, dir = TICK_DIR, now = Date.now }) {
  const file = dir && path.join(dir, `${symbol}.json`);
  let rows = [], lastT = 0, savedStart = 0;
  const valid = r => Number.isSafeInteger(r?.start) && ['open', 'high', 'low', 'close'].every(k => Number.isFinite(r[k]) && r[k] > 0) && r.low <= r.high;
  if (file) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const from = now() - KEEP_MINUTES * 60_000;
      rows = (Array.isArray(saved?.rows) ? saved.rows : []).filter(r => valid(r) && r.start >= from && r.start <= now())
        .sort((a, b) => a.start - b.start).filter((r, i, a) => i === 0 || r.start > a[i - 1].start);
      lastT = Number.isSafeInteger(saved?.lastT) ? saved.lastT : 0;
      savedStart = rows.at(-1)?.start ?? 0;
    } catch { rows = []; }
  }
  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ symbol, lastT, rows }));
      fs.renameSync(temp, file);
    } catch {   }
  };
  const add = q => {
    const t = q?.t, price = q?.price;
    if (!(Number.isFinite(price) && price > 0 && Number.isSafeInteger(t)) || t <= lastT) return;
    const age = now() - t;
    if (age > TICK_MAX_AGE || age < -5000) return;
    lastT = t;
    const { bid, ask } = q;
    if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid && (price < bid * (1 - BAND) || price > ask * (1 + BAND))) return;
    const start = Math.floor(t / 60_000) * 60_000;
    const last = rows.at(-1);
    if (last?.start === start) { last.high = Math.max(last.high, price); last.low = Math.min(last.low, price); last.close = price; }
    else if (!last || start > last.start) {
      rows.push({ start, open: price, high: price, low: price, close: price });
      if (rows.length > KEEP_MINUTES) rows.splice(0, rows.length - KEEP_MINUTES);
    }

    if (start > savedStart) { savedStart = start; save(); }
  };
  return { add, rows: () => rows.slice() };
}

const OPEND_PYTHON = process.env.TRADINGSYS_OPEND_PYTHON || '<<OPEND_PYTHON>>';
const OPEND_SCRIPT = path.join(__dirname, 'opend-bars.py');
const OPEND_EVERY = 30_000, OPEND_RETRY = 120_000;
const WILD = 0.3;
const OPEND_STAMP = -60_000;
function runOpend(symbol) {
  return new Promise((resolve, reject) => {
    execFile(OPEND_PYTHON, ['-I', OPEND_SCRIPT, symbol, '480'], { timeout: 10_000, windowsHide: true, maxBuffer: 4 << 20 }, (error, stdout) => {
      const line = String(stdout || '').split('\n').map(x => x.trim()).reverse().find(x => x.startsWith('JSON:'));
      if (!line) return reject(error || Error('The OpenD script produced no output'));
      try { const out = JSON.parse(line.slice(5)); out.error ? reject(Error(out.error)) : resolve(out); } catch (e) { reject(e); }
    });
  });
}
function createOpendBars({ symbol, run = runOpend, now = Date.now, enabled = fs.existsSync(OPEND_PYTHON), dir = TICK_DIR }) {
  let rows = null, fetchedAt = -Infinity, failedAt = -Infinity, pending = null, lastError = null;
  const refresh = () => {
    if (!enabled || pending) return;
    pending = Promise.resolve().then(() => run(symbol)).then(out => {
      const got = (out.bars || []).map(b => ({ start: b.stamp + OPEND_STAMP, open: b.open, high: Math.max(b.high, b.open, b.close), low: Math.min(b.low, b.open, b.close), close: b.close }))
        .filter(r => Number.isSafeInteger(r.start) && [r.open, r.high, r.low, r.close].every(v => Number.isFinite(v) && v > 0))
        .sort((a, b) => a.start - b.start).filter((r, i, a) => i === 0 || r.start > a[i - 1].start);

      const closes = got.map(r => r.close).sort((a, b) => a - b), mid = closes[Math.floor(closes.length / 2)];
      const wild = got.find(r => r.low < mid * (1 - WILD) || r.high > mid * (1 + WILD));
      if (wild) {
        if (dir) { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${symbol}.opend-bad-${now()}.json`), JSON.stringify({ symbol, at: now(), median: mid, wild, bars: out.bars })); } catch {   } }
        throw Error(`OpenD returned candles with an implausible price (${new Date(wild.start).toISOString()} low ${wild.low}, batch median ${mid}); not using them`);
      }
      rows = got; fetchedAt = now(); lastError = null;

      if (dir) { try { fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, `${symbol}.opend.json`), temp = `${file}.${process.pid}.tmp`; fs.writeFileSync(temp, JSON.stringify({ symbol, fetchedAt, rows })); fs.renameSync(temp, file); } catch {   } }
    }).catch(error => { failedAt = now(); lastError = error.message; }).finally(() => { pending = null; });
  };

  const latest = () => {
    const t = now();
    if (t - fetchedAt >= OPEND_EVERY && t - failedAt >= OPEND_RETRY) refresh();
    return rows && t - fetchedAt <= 120_000 ? rows : null;
  };
  return { latest, status: () => ({ fetchedAt, lastError }), settle: () => pending ?? Promise.resolve() };
}
const opendBySymbol = new Map();
function sharedOpendBars(symbol) {
  if (!opendBySymbol.has(symbol)) opendBySymbol.set(symbol, createOpendBars({ symbol }));
  return opendBySymbol.get(symbol);
}
function sharedTradeBars(symbol) {
  if (!ticksBySymbol.has(symbol)) ticksBySymbol.set(symbol, createTradeBars({ symbol }));
  return ticksBySymbol.get(symbol);
}

const SOURCES = ['auto', 'tradingview', 'opend', 'schwab', 'trades'];
const AUTO_ORDER = ['tradingview', 'opend', 'schwab', 'trades'];
const SOURCE_FILE = path.join(__dirname, '..', 'output', 'price_alert', 'bar-source.json');
let preferred = null;
function getBarSource(file = SOURCE_FILE) {
  if (preferred === null) {
    try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')).source; preferred = SOURCES.includes(saved) ? saved : 'auto'; }
    catch { preferred = 'auto'; }
  }
  return preferred;
}
function setBarSource(source, file = SOURCE_FILE) {
  if (!SOURCES.includes(source)) throw Error('invalid bar source');
  preferred = source;
  if (file) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); const temp = `${file}.${process.pid}.tmp`; fs.writeFileSync(temp, JSON.stringify({ source })); fs.renameSync(temp, file); }
    catch {   }
  }
  return source;
}

function overnightET(t) {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(t)));
  return hour >= 20 || hour < 4;
}

function createBarsFeed({ symbol, quote, tradingView = createTradingViewBars({ symbol }), schwab = createSchwabBars({ symbol, quote }),
  trades = sharedTradeBars(symbol), opend = sharedOpendBars(symbol), now = Date.now, source = () => getBarSource(), overnight = overnightET }) {
  const fromRows = (rows, name, observedAt) => ({ ...withFrames(structure(rows, observedAt), rows, observedAt, true), symbol, source: name, resolution: '1', rows });

  const read = {
    tradingview: async abort => {
      const f = await tradingView(abort);

      const rows = f.rows?.filter(r => r.start % 3600000 !== 0 || ET_CLOCK.format(new Date(r.start)) !== '21:00');
      return { ...f, ...(rows && rows.length !== f.rows.length ? withFrames(structure(rows, now()), rows, now(), f.resolution !== '3') : {}), ...(rows ? {rows} : {}), source:'tradingview' };
    },
    schwab: async abort => await schwab(abort),
    opend: async () => {
      if (!opend) throw Error('OpenD is not set up');
      const t = now(), rows = opend.latest()?.filter(r => r.start <= t);
      if (!rows?.length) throw Error(`OpenD has no candles yet${opend.status?.().lastError ? ` (${opend.status().lastError})` : ''}`);
      return fromRows(rows, 'opend', t);
    },
    trades: async () => {
      const t = now(), rows = trades.rows().filter(r => r.start <= t);
      if (!rows.length) throw Error('No candles built from trade prices yet');
      return fromRows(rows, 'trades', t);
    },
  };
  const fresh = frame => now() - (frame?.rows?.at(-1)?.start ?? frame?.lastBarStart ?? -Infinity) <= FRESH_MS;

  const patch = frame => {
    if (frame.source === 'trades') return frame;
    const observedAt = now();
    const base = frame.rows ?? [];
    const lastReal = base.at(-1)?.start ?? -Infinity;
    if (observedAt - lastReal <= 60_000) return frame;
    const extra = trades.rows().filter(r => r.start > lastReal && r.start <= observedAt);
    if (!extra.length || observedAt - extra.at(-1).start > FRESH_MS) return frame;
    const rows = [...base, ...extra];
    return { ...withFrames(structure(rows, observedAt), rows, observedAt, frame.resolution !== '3'), symbol, source: `${frame.source}+trades`,
      resolution: frame.resolution ?? '1', rows, tradeBarsFrom: extra[0].start, preferred: frame.preferred, fellBack: frame.fellBack };
  };

  const bars = async (abort, want) => {

    let live = null, liveQuote = null;
    if (quote) { try { const q = await quote(abort); trades.add(q); liveQuote = q; if (Number.isFinite(q?.price) && q.price > 0 && now() - q.t < 10 * 60_000) live = q.price; } catch (error) { if (abort?.aborted) throw error; } }

    const sane = frame => {
      if(want?.minutes===1 && frame.resolution!=='1') return false;
      if (!live) return true;
      const from = now() - 3600_000;
      return !(frame.rows ?? []).some(r => r.start >= from && (r.low < live * (1 - WILD) || r.high > live * (1 + WILD)));
    };
    const wanted = source();
    const et = ET_CLOCK.format(new Date(now()));
    const maintenance = et >= '20:00' && et <= '21:00';
    const charts = AUTO_ORDER.filter(x => x !== 'trades' && (!maintenance || x !== 'tradingview') && (x !== 'opend' || opend));
    const order = wanted === 'auto' || wanted === 'trades' || maintenance ? charts : [wanted, ...charts.filter(x => x !== wanted)];
    const errors = [], got = [];
    let tvProblem = null;
    const pick = frame => Object.assign(frame, { preferred: wanted, fellBack: wanted !== 'auto' && !String(frame.source).startsWith(wanted) });

    const finish = async out => {
      if (errors.length && !String(out.source).startsWith('tradingview')) out.skipped = errors.slice(0, 3);
      if (tvProblem && !String(out.source).startsWith('tradingview')) out.tvProblem = tvProblem;
      if (want?.minutes === 5 && !out.frames?.[5]) {
        for (const name of order.filter(x => !String(out.source).startsWith(x) && x !== 'tradingview')) {
          try { const f = await read[name](abort); if (f.frames?.[5] && fresh(f)) { out.frames = { ...out.frames, 5: f.frames[5] }; break; } }
          catch (error) { if (abort?.aborted) throw error; }
        }
      }
      for (const f of [out, out.frames?.[5]]) {
        if (!f) continue;
        const evidence = trades.rows().filter(r => r.start >= f.barStart && r.start <= now());
        f.independentLow = evidence.length ? Math.min(...evidence.map(r => r.low)) : null;
        f.independentQuote = liveQuote;
        if (f.current && Number.isSafeInteger(liveQuote?.t) && liveQuote.t >= f.barStart && now()-liveQuote.t >= 0 && now()-liveQuote.t <= 5000 && Number.isFinite(liveQuote.price) && liveQuote.price > 0) f.current = {...f.current, low:Math.min(f.current.low,liveQuote.price)};
      }
      return out;
    };

    if (wanted === 'trades' || maintenance) { try { const f = await read.trades(); if (fresh(f)) return pick(f); } catch (error) { errors.push(error.message); } }
    if (maintenance) throw Object.assign(Error('20:00–21:00 independent trade data is missing; candles stay unknown'),{preferred:wanted,tvProblem:null});

    if (wanted === 'auto' && !maintenance && overnight(now())) {
      try {
        const tv = await read.tradingview(abort);
        if (!sane(tv)) errors.push(`tradingview candles are implausibly far from the latest trade price ${live}; not used`);
        else { const p = patch(pick(tv)); if (fresh(p)) return finish(p); errors.push('tradingview last candle has not updated for over 4 minutes'); }
      } catch (error) { if (abort?.aborted) throw error; errors.push(error.message); tvProblem = error.code ?? null; }
      try { const f = await read.trades(); if (fresh(f)) return finish(pick(f)); } catch (error) { errors.push(error.message); }
    }
    for (const name of order) {
      try {
        const frame = await read[name](abort);
        if (name === 'tradingview') tvProblem = null;
        if (!sane(frame)) { errors.push(`${name} candles are implausibly far from the latest trade price ${live}; not used`); continue; }
        if (fresh(frame)) { got.length = 0; got.push(frame); break; }
        got.push(frame); errors.push(`${name} last candle has not updated for over 4 minutes`);
      } catch (error) {
        if (abort?.aborted) throw error;
        errors.push(error.message);
        if (name === 'tradingview') tvProblem = error.code ?? null;
      }
    }
    let out = got.length === 1 && fresh(got[0]) ? patch(pick(got[0])) : null;

    if (!out) for (const frame of got) { const p = patch(pick(frame)); if (fresh(p)) { out = p; break; } }

    if (!out && wanted !== 'trades') { try { const f = await read.trades(); if (fresh(f)) out = pick(f); } catch (error) { errors.push(error.message); } }
    if (!out && got.length) out = pick(got[0]);

    if (!out) throw Object.assign(Error(errors.join('; ')), { preferred: wanted, tvProblem });
    return finish(out);
  };
  return Object.assign(bars, { close: () => tradingView.close?.() });
}

function createChartSaver({ symbol, dir = TICK_DIR, now = Date.now, keep = 300 } = {}) {
  let lastKey = '', lastAt = -Infinity;
  return frame => {
    if (!dir || !frame?.rows?.length) return false;
    const rows = frame.rows.slice(-keep).map(r => ({ start: r.start, open: r.open, high: r.high, low: r.low, close: r.close }));
    const tail = rows.at(-1), key = `${frame.source}|${rows.length}|${tail.start}|${tail.open}|${tail.high}|${tail.low}|${tail.close}`;
    if (key === lastKey && now() - lastAt < 10_000) return false;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${symbol}.chart.json`), temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ symbol, source: frame.source, resolution: frame.resolution ?? '1', at: now(), rows }));
      fs.renameSync(temp, file);
      lastKey = key; lastAt = now();
      return true;
    } catch { return false; }
  };
}

module.exports = { createChartSaver, overnightET, createBarsFeed, createSchwabBars, createTradeBars, createOpendBars, getBarSource, setBarSource, BAR_SOURCES: SOURCES };
