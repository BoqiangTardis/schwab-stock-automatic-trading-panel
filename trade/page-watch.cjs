'use strict';

function createPageWatch({ now = Date.now, quietMs = 45000, trades: needed = 5, gapMs = 180000, longGapMs = 900000 } = {}) {
  let text = null, since = now(), trades = 0, lastTrade = null, reloadedAt = -Infinity, reloads = 0;
  const frozen = () => text !== null && now() - since >= quietMs && trades >= needed;
  return {

    page(value) {
      const next = typeof value === 'string' && value ? value : null;
      if (next === text) return;
      if (next !== null && text !== null) reloads = 0;
      text = next; since = now(); trades = 0;
    },

    trade(t) { if (Number.isSafeInteger(t) && t !== lastTrade) { lastTrade = t; trades++; } },
    frozen,
    quietFor: () => now() - since,

    due: () => frozen() && now() - reloadedAt >= (reloads < 2 ? gapMs : longGapMs),
    reloaded() { reloadedAt = now(); reloads++; text = null; since = now(); trades = 0; },
    sinceReload: () => now() - reloadedAt,
  };
}

const HEALABLE = /positions unavailable or filtered|unverified order book|working orders (unreadable|hidden)/;
function createPageHeal({ now = Date.now, afterMs = 15000, gapMs = 60000, longGapMs = 300000, quick = 3 } = {}) {
  let badSince = null, triedAt = -Infinity, tries = 0, busy = false;
  return {
    healable: message => HEALABLE.test(String(message ?? '')),

    good() { badSince = null; tries = 0; },

    bad(message) {
      if (!HEALABLE.test(String(message ?? ''))) { badSince = null; return false; }
      badSince ??= now();
      return !busy && now() - badSince >= afterMs && now() - triedAt >= (tries < quick ? gapMs : longGapMs);
    },
    started() { busy = true; triedAt = now(); tries++; },
    finished() { busy = false; },
    tries: () => tries,
  };
}
module.exports = { createPageWatch, createPageHeal };
