'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const lower = require('./lower-low.cjs');
const stop = require('./stop-one.cjs');
const trailing = require('./trailing-stop.cjs');
const T = 9_000_000;
const frame = (t, low, { close = low, pivot = 49, source = 'trades', ...extra } = {}) => {
  const start = Math.floor(t / 180000) * 180000;
  return { symbol: 'SOXS', source, observedAt: t, lastBarStart: start, barStart: start,
    current: { start, open: close, low, close, high: close },
    pivot: pivot === null ? null : { start: T - 360000, low: pivot, stop: pivot - 1, confirmedAt: T - 1000 }, ...extra };
};
async function replay(strategy, rounds, options = {}) {
  let i = 0;
  const now = () => T + 1000 + i * 1000;
  const quoteStart = Date.now() - rounds;
  const state = { floor: null, minutes: 3, buffer: 'none', ...options }, notes = [], sends = [];
  const io = { symbol: 'SOXS', active: () => i < rounds, now, maxQuoteAge: 5000,
    floor: () => state.floor, minutes: () => state.minutes, buffer: () => state.buffer, lowerRef: () => state.lowerRef,
    bars: async () => options.bars ? options.bars(i, now(), state) : null,
    quote: async () => ({ price: options.quote?.(i, state) ?? 50, t: strategy === stop ? quoteStart + i : now() }),
    pause: async () => { i++; }, prepare: async () => {}, filled: async () => {}, note: n => notes.push(n),
    send: async (_, s) => { sends.push({ i, ...s }); return {}; } };
  await strategy(io, options.floor ?? 49);
  return { sends, refs: notes.filter(n => n.event === 'reference').map(n => n.lowerRef) };
}

test('armed 49 survives missing pivot, but stale/invalid bars and TV contradiction do not confirm', async () => {
  const { sends, refs } = await replay(lower, 8, {
    bars: (i, t) => i === 0 ? frame(t, 50) : frame(t, 48, { pivot: null, source: 'tradingview',
      ...(i === 2 ? { observedAt: t - 6000 } : i === 4 ? { current: { start: T, low: 0, close: 48 } } : {}) }),
    quote: i => i < 7 ? 50 : 48,
  });
  assert.deepEqual(sends.map(s => [s.i, s.referenceLow]), [[7, 49]]);
  assert.deepEqual(refs, [{ start: T - 360000, low: 49, stop: 49, confirmedAt: T - 1000, minutes: 3, buffer: 'none' }]);
});

test('unarmed with no pivot keeps waiting and does not persist an unarmed candidate', async () => {
  const { sends, refs } = await replay(lower, 3, {
    bars: (i, t) => i === 0 ? frame(t, 47.5, { close: 49.5 }) : frame(t, 47.5, { pivot: null }),
  });
  assert.deepEqual(sends, []);
  assert.ok(refs.every(ref => ref === undefined));
});

test('restart uses the recorded ratchet but ignores the old wick of the selection bar', async () => {
  const lowerRef = { start: T - 360000, low: 49, stop: 49, confirmedAt: T - 1000,
    minutes: 3, buffer: 'none', selectedBar: T, selectedAt: T + 500 };
  const { sends } = await replay(lower, 4, { lowerRef,
    bars: (i, t) => frame(t, 47, { close: i < 2 ? 50 : 48, pivot: i ? null : 47 }),
  });
  assert.deepEqual(sends.map(s => [s.i, s.referenceLow, s.tvLow]), [[3, 49, 48]]);
  const bad = await replay(lower, 3, { lowerRef: { ...lowerRef, stop: 90 }, bars: (_, t) => frame(t, 48, { pivot: null }) });
  assert.deepEqual(bad.sends, []);
});

for (const [name, strategy] of [['price', stop], ['lower with price', lower], ['trailing with price', trailing]]) {
  test(`${name} applies a price edit accepted while a quote is in flight`, async () => {
    const { sends } = await replay(strategy, 2, { floor: 49, quote: (i, state) => {
      if (!i) state.floor = 47;
      return i ? 46 : 48;
    } });
    assert.deepEqual(sends.map(s => s.i), [1]);
    if (strategy !== stop) assert.equal(sends[0].threshold, 47);
  });
}

for (const setting of ['minutes', 'buffer']) {
  test(`lower drops old breach confirmation when ${setting} changes during bars`, async () => {
    const { sends, refs } = await replay(lower, 4, { bars: (i, t, state) => {
      if (i === 2) state[setting] = setting === 'minutes' ? 5 : 'atr';
      if (i > 2) {
        const safe = frame(t, 48.5);
        return { ...safe, frames: { 5: frame(t, 48.5, { pivot: 47 }) } };
      }
      return frame(t, i === 0 ? 50 : 48.5);
    } });
    assert.deepEqual(sends, []);
    assert.deepEqual(refs.map(r => r.stop), [49, setting === 'minutes' ? 47 : 48]);
  });
}

test('an unarmed mode switch keeps the actual fallback and never persists the pending candidate', async () => {
  const { sends, refs } = await replay(lower, 5, { buffer: 'atr', bars: (i, t, state) => {
    if (i === 1) state.buffer = 'none';
    return frame(t, i < 2 ? 50 : i === 2 ? 48.5 : 47.5);
  } });
  assert.deepEqual(sends.map(s => [s.i, s.referenceLow]), [[4, 48]]);
  assert.deepEqual(refs.map(r => [r.stop, r.buffer]), [[48, 'atr']]);
});

test('a genuinely armed mode switch is persisted even at the same numeric stop', async () => {
  const { refs } = await replay(lower, 3, { bars: (i, t, state) => {
    if (i === 1) state.minutes = 5;
    const f = frame(t, 50);
    return { ...f, frames: { 5: f } };
  } });
  assert.deepEqual(refs.map(r => [r.stop, r.minutes]), [[49, 3], [49, 5]]);
});

test('lower drops a breach whose independent quote overlaps a buffer edit', async () => {
  const { sends } = await replay(lower, 4, {
    bars: (i, t) => frame(t, i === 0 ? 50 : 48.5, { source: 'tradingview' }),
    quote: (_, state) => { state.buffer = 'atr'; return 48.5; },
  });
  assert.deepEqual(sends, []);
});
