'use strict';

const MINUTE_MS = 60_000;
const MINUTES = [3, 5];
const MAX_AGE_MS = 5_000;
const STALE_BAR_MS = 10 * MINUTE_MS;
const WARN_EVERY_MS = 60_000;
const BLIND_MS = 5 * MINUTE_MS;
const BUFFER_ATR = 0.5;
const WILD = 0.3;
const ATR_BARS = 14;
const positive = n => Number.isFinite(n) && n > 0;
const trueRange = (bars, i) => i ? Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close))
  : bars[i].high - bars[i].low;
function atrAt(bars, i) {
  const from = Math.max(0, i - ATR_BARS + 1);
  let sum = 0;
  for (let j = from; j <= i; j++) sum += trueRange(bars, j);
  return sum / (i - from + 1);
}
const prices = ['open', 'high', 'low', 'close'];
const validBar = bar => Number.isSafeInteger(bar?.start) && bar.start > 0 && prices.every(key => positive(bar[key])) &&
  bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close);

function structure(rows, observedAt, minutes = 3) {
  if (!MINUTES.includes(minutes)) throw Error('invalid bar minutes');
  const BAR_MS = minutes * MINUTE_MS;
  if (!Number.isSafeInteger(observedAt) || !Array.isArray(rows) || !rows.length) throw Error('3m bars unavailable');
  const buckets = [];
  let previous = -Infinity;
  for (const row of rows) {
    if (!validBar(row) || row.start <= previous) throw Error('3m bars out of order or invalid');
    previous = row.start;
    const start = Math.floor(row.start / BAR_MS) * BAR_MS;
    const last = buckets.at(-1);
    if (last?.start === start) {
      last.high = Math.max(last.high, row.high);
      last.low = Math.min(last.low, row.low);
      last.close = row.close;
    } else buckets.push({ start, open: row.open, high: row.high, low: row.low, close: row.close });
  }

  if (buckets.length > 1 && rows[0].start !== buckets[0].start) buckets.shift();
  const barStart = Math.floor(observedAt / BAR_MS) * BAR_MS;
  if (buckets.at(-1).start > barStart) throw Error('3m bars are ahead of the local clock');
  const closed = buckets.filter(bar => bar.start < barStart);
  const current = buckets.at(-1).start === barStart ? buckets.at(-1) : null;
  let pivot = null;
  const pivots = [];
  for (let i = 1; i + 1 < closed.length; i++) {
    const [left, center, right] = [closed[i - 1], closed[i], closed[i + 1]];
    if (center.low < left.low && center.low < right.low) {
      pivot = { start: center.start, low: center.low, confirmedAt: right.start + BAR_MS, k: i + 1 };
      const atr = atrAt(closed, i + 1);
      pivots.push({ start: pivot.start, low: pivot.low, confirmedAt: pivot.confirmedAt, atr, stop: Math.floor((pivot.low - BUFFER_ATR * atr) * 100 + 1e-9) / 100 });
    }
  }
  let trough = false;
  if (pivot) {
    const swing = pivot;
    closed.forEach((bar, k) => {
      if (bar.start > swing.start && bar.low < pivot.low) { pivot = { start: bar.start, low: bar.low, confirmedAt: bar.start + BAR_MS, k }; trough = true; }
    });
    const atr = atrAt(closed, pivot.k);
    pivot = { start: pivot.start, low: pivot.low, confirmedAt: pivot.confirmedAt, atr, stop: Math.floor((pivot.low - BUFFER_ATR * atr) * 100 + 1e-9) / 100 };
  }
  return { observedAt, barStart, current, pivot, pivots, trough, lastBarStart: buckets.at(-1).start };
}

const validRef = (ref, now) => ref && Number.isSafeInteger(ref.start) && ref.start > 0 &&
  Number.isSafeInteger(ref.confirmedAt) && ref.confirmedAt >= ref.start && ref.confirmedAt <= now &&
  positive(ref.low) && positive(ref.stop) && ref.stop <= ref.low && MINUTES.includes(ref.minutes) &&
  (ref.buffer === 'atr' || (ref.buffer === 'none' && ref.low === ref.stop)) &&
  (ref.selectedBar === undefined && ref.selectedAt === undefined ||
    Number.isSafeInteger(ref.selectedBar) && ref.selectedBar > 0 && Number.isSafeInteger(ref.selectedAt) &&
    ref.selectedAt >= Math.max(ref.selectedBar, ref.confirmedAt) && ref.selectedAt <= now && ref.selectedAt < ref.selectedBar + ref.minutes * MINUTE_MS);

async function lowerLow(io) {
  if (typeof io?.bars !== 'function') throw Error('3m bar feed unavailable');
  if (typeof io.symbol !== 'string' || !/^[A-Z]{1,5}$/.test(io.symbol)) throw Error('invalid 3m symbol');
  const startedAt = io.now();
  const readMinutes = () => io.minutes?.() ?? 3;
  const readBuffer = () => io.buffer?.() === 'none' ? 'none' : 'atr';
  const readFloor = () => io.floor?.();
  const restored = io.lowerRef?.();
  let armed = validRef(restored, startedAt) ? { ...restored } : null;
  let warnedAt = -Infinity, broken = null, level = null, lastTrade = 0;
  let confirmationMissing = null;
  let retrying = null;

  let blindSince = null, blindTold = false;

  const heldBy = new Map();
  if (armed) heldBy.set(`${armed.minutes}:${armed.buffer}`, armed);
  const warn = (code, message) => {
    if (io.now() - warnedAt < WARN_EVERY_MS) return;
    warnedAt = io.now();
    io.note?.({ event: 'warning', code, message });
  };
  while (io.active()) {

    if (positive(readFloor())) {
      const q = await io.quote?.();
      if (!io.active()) break;
      const floor = readFloor();
      if (floor !== level) { level = floor; lastTrade = 0; }
      const age = io.now() - q?.t;
      if (positive(level) && Number.isSafeInteger(q?.t) && q.t > lastTrade && age >= 0 && age <= (io.maxQuoteAge ?? MAX_AGE_MS) && positive(q.price)) {
        lastTrade = q.t;
        if (q.price < level) {

          try { await io.filled('sell', await io.send('sell', { event: 'price-stop', trigger: 'price', symbol: io.symbol, threshold: level, price: q.price, t: q.t })); }
          catch (error) { if (!error.notSent) throw error; lastTrade = 0; await io.pause(); continue; }
          return 'done';
        }
      }
    } else level = null;
    if (io.trailing?.() && await io.pollTrailing()) return 'done';
    let frame = null;

    const minutes = readMinutes(), buffer = readBuffer(), floor = readFloor();
    const changed = () => minutes !== readMinutes() || buffer !== readBuffer() || !Object.is(floor, readFloor());
    const discardChanged = () => { broken = confirmationMissing = null; return io.pause(); };
    try {
      const raw = await io.bars();
      if (minutes === 3) frame = raw;
      else {
        const five = raw?.frames?.[5];
        if (!five) throw Error(raw?.resolution === '3' ? 'TradingView has a 3-minute chart open, which cannot build 5-minute candles (switch to a 1-minute chart or click "Repair")' : 'No 5-minute candles');
        frame = { ...five, symbol: raw.symbol, source: raw.source };
      }
    }
    catch (error) {
      if (!io.active()) break;
      if (!changed()) warn('LOWER_LOW_FEED', `Cannot read ${io.symbol} candles: ${error.message}`);
    }
    if (!io.active()) break;
    if (changed()) { await discardChanged(); continue; }
    const now = io.now();
    let usable = false;
    if (frame) {
      const { observedAt, current, lastBarStart } = frame;
      let pivot = frame.pivot, selected = false;

      if (armed === null && pivot && positive(current?.close) && pivot.low > current.close) {
        pivot = null;
        for (const candidate of frame.pivots ?? []) {
          if (candidate.low < current.close && (!pivot || candidate.low >= pivot.low)) pivot = candidate;
        }
        selected = pivot !== null;
      }
      if (frame.symbol !== io.symbol || !Number.isSafeInteger(observedAt) || now - observedAt >= MAX_AGE_MS || observedAt - now >= MAX_AGE_MS) {
        warn('LOWER_LOW_FEED', 'The candles snapshot has the wrong symbol or time; ignored this time');
        broken = null;
      } else {
        if (now - lastBarStart > STALE_BAR_MS) warn('LOWER_LOW_STALE', 'The chart has had no new candles for over 10 minutes; make sure it shows the current session');
        const mode = `${minutes}:${buffer}`;
        const held = heldBy.get(mode);
        const pivotStop = pivot && (buffer === 'none' ? pivot.low : pivot.stop);

        const invalidCurrent = !pivot && current && !(Number.isSafeInteger(current.start) && current.start > 0 &&
          current.start <= observedAt && observedAt - current.start < minutes * MINUTE_MS &&
          positive(current.low) && positive(current.close) && current.low <= current.close);
        const checkStop = pivot ? pivotStop : (held ?? armed)?.stop;
        const nowPrice = current?.close;
        if (positive(checkStop) && positive(nowPrice) && Math.abs(checkStop - nowPrice) > nowPrice * WILD) {
          warn('LOWER_LOW_WILD', `Stop level ${checkStop} is too far from the current price ${nowPrice}; the candles data may be corrupt, ignored this time`);
          broken = null;
        } else if (invalidCurrent || pivot && !(positive(pivotStop) && pivotStop <= pivot.low)) {
          warn('LOWER_LOW_FEED', 'The candles snapshot has no usable current candle or stop level; ignored this time');
          broken = null;
        } else {
          usable = true;

          let ref = !pivot || (held && (held.stop >= pivotStop || pivot.confirmedAt <= held.selectedAt)) ? held : null;
          if (pivot && !ref && (selected || pivot.confirmedAt > startedAt || (positive(current?.low) && current.low >= pivotStop))) {
            ref = { start: pivot.start, low: pivot.low, stop: pivotStop, confirmedAt: pivot.confirmedAt, minutes, buffer,
              ...(selected ? { selectedBar: current.start, selectedAt: observedAt } : {}) };
            heldBy.set(mode, ref);
          }
          if (ref && ref !== armed) {
            armed = ref;
            io.note?.({ event: 'reference', referenceStart: ref.start, referenceLow: ref.stop, swingLow: ref.low,
              referenceConfirmedAt: ref.confirmedAt, lowerRef: ref });
          }
          ref = armed;
          const stop = ref?.stop;
          const key = `${mode}:${ref?.start}:${stop}`;

          const triggerLow = current && (ref?.selectedAt >= current.start && ref.selectedAt < current.start + minutes * MINUTE_MS ? current.close : current.low);
          if (positive(triggerLow) && triggerLow < stop) {

            if (broken === key) {
              if (String(frame.source).startsWith('tradingview')) {
                let q = frame.independentQuote, timer;
                try { if (!q && !(positive(frame.independentLow) && frame.independentLow < stop)) q = await Promise.race([Promise.resolve().then(() => io.quote?.()), new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); })]); }
                catch {   }
                finally { clearTimeout(timer); }
                if (!io.active()) break;
                if (changed()) { await discardChanged(); continue; }
                const age = io.now() - q?.t;
                if (!(positive(frame.independentLow) && frame.independentLow < stop) && !(Number.isSafeInteger(q?.t) && age >= 0 && age <= 5000 && positive(q.price) && q.price < stop)) {
                  const available = positive(frame.independentLow) || (Number.isSafeInteger(q?.t) && age >= 0 && age <= 5000 && positive(q.price));
                  if (available) {
                    confirmationMissing = null;
                    warn('LOWER_LOW_CONFIRM', `TradingView broke below ${stop}, but the independent quote contradicts it; not selling for now`);
                    await io.pause(); continue;
                  }
                  if (!confirmationMissing || confirmationMissing.key !== key) confirmationMissing = {key, until: Math.min(io.now()+60000, (Math.floor(io.now()/60000)+1)*60000)};
                  if (io.now() < confirmationMissing.until) {
                    warn('LOWER_LOW_CONFIRM', 'Independent quotes are missing; waiting at most until the current minute closes, then the stop follows TradingView');
                    await io.pause(); continue;
                  }
                  io.note?.({event:'warning',code:'LOWER_LOW_CONFIRM',message:'Independent quotes are still missing at the one-minute close; executing the stop on the TradingView break signal'});
                }
              }

              if (retrying === ref) {
                const q = await io.quote?.();
                if (!io.active()) break;
                if (changed()) { await discardChanged(); continue; }
                const fresh = Number.isSafeInteger(q?.t) && io.now() - q.t >= 0 && io.now() - q.t <= (io.maxQuoteAge ?? MAX_AGE_MS) && positive(q.price);
                const price = fresh ? q.price : current.close;
                if (!(positive(price) && price < stop)) { await io.pause(); continue; }
              }
              const signal = { event: 'lower-low', minutes, buffer, symbol: io.symbol, barStart: current.start, referenceStart: ref.start,
                referenceConfirmedAt: ref.confirmedAt, referenceLow: stop, swingLow: ref.low, tvLow: triggerLow, observedAt, t: observedAt };
              try { await io.filled('sell', await io.send('sell', signal)); }
              catch (error) { if (!error.notSent) throw error; retrying = ref; await io.pause(); continue; }
              return 'done';
            }
            broken = key;
          } else { broken = null; retrying = null; confirmationMissing = null; }
        }
      }
    } else broken = null;
    if (usable) { blindSince = null; blindTold = false; }
    else {
      blindSince ??= now;
      if (!blindTold && now - blindSince >= BLIND_MS && !positive(io.floor?.())) {
        blindTold = true;
        const ref = armed?.stop ?? null;
        io.note?.({ event: 'warning', code: 'LOWER_LOW_BLIND', ...(ref ? { suggestedThreshold: ref } : {}),
          message: `${minutes}-min low stop has had no usable candles for ${Math.round((now - blindSince) / MINUTE_MS)} min; it does not detect low breaks during this time. Adding a price stop is recommended${ref ? ` (for reference, the last armed stop level was ${ref})` : ''}: set a price stop on the panel and it merges with the low stop; whichever comes first sells` });
      }
    }
    await io.pause();
  }
  return 'expired-position-needs-attention';
}

module.exports = lowerLow;
module.exports.validRef = validRef;
module.exports.structure = structure;

module.exports.withFrames = (frame, rows, observedAt, oneMinute) => {
  let five = null;
  if (oneMinute) { try { five = structure(rows, observedAt, 5); } catch { five = null; } }
  return { ...frame, frames: { 5: five } };
};
