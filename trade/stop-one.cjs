'use strict';

async function stopOne(io, stop) {
  if (!Number.isFinite(stop) || stop <= 0) throw Error('invalid stop');
  const maxAge = io.maxQuoteAge ?? 5000;
  await io.prepare('sell');
  let last = 0, level = stop;
  while (io.active()) {
    if (io.upgrade?.()) return 'upgrade';
    const q = await io.quote(), age = Date.now() - q?.t;
    if (!io.active()) break;
    if (io.upgrade?.()) return 'upgrade';
    const floor = io.floor?.();
    if (Number.isFinite(floor) && floor > 0 && floor !== level) { level = floor; last = 0; }
    if (Number.isSafeInteger(q?.t) && q.t > last && age >= 0 && age <= maxAge && Number.isFinite(q.price) && q.price > 0) {
      last = q.t;
      if (q.price < level && io.active()) {

        try { await io.filled('sell', await io.send('sell')); }
        catch (error) { if (!error.notSent) throw error; last = 0; await io.pause(); continue; }
        return 'done';
      }
    }
    if (io.trailing?.() && await io.pollTrailing()) return 'done';
    await io.pause();
  }
  return 'expired-position-needs-attention';
}
module.exports = stopOne;
