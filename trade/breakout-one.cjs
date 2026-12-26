'use strict';

async function breakout(io, level) {
  const maxAge = io.maxQuoteAge ?? 5000;
  await io.prepare('buy');
  let prev = null, last = 0;
  while (io.active()) {
    const q = await io.quote(), age = Date.now() - q?.t;
    if (!Number.isFinite(q?.price) || q.price <= 0 || !Number.isSafeInteger(q.t) || age < 0 || age > maxAge) {
      prev = null;
    } else if (q.t > last) {
      if (!(io.continuous ? io.continuous(last, q.t) : q.t - last <= 5000)) prev = null;
      if (prev !== null && prev <= level && q.price > level && io.active()) {
        io.log({ event: 'breakout', price: q.price, t: q.t });
        const r = await io.send('buy');
        await io.filled('buy', r);
        return 'done';
      }
      last = q.t;
      prev = q.price;
    }
    await io.pause();
  }
  throw Error('session ended without entry');
}
module.exports = breakout;
