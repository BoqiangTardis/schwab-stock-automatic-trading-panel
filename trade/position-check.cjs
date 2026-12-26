'use strict';

function assess(page, broker, now = Date.now()) {
  const p = page.positionQuantity;
  const b = broker && Number.isSafeInteger(broker.positionQuantity) &&
    Number.isFinite(broker.observedAt) && now >= broker.observedAt && now - broker.observedAt <= 5000
    ? broker.positionQuantity : null;
  const held = Number.isSafeInteger(p) && p > 0;
  const missing = p === null || p === undefined;
  const flat = (missing || p === 0) && b === 0;
  const apiHeld = missing && Number.isSafeInteger(b) && b > 0;
  const status = flat ? 'verified-flat' : apiHeld ? 'api-held' : !held ? 'unknown' : b === null ? 'page-held' : b === p ? 'verified-held' : 'conflict';
  return { navigationReady: true, pagePosition: missing ? null : p, brokerPosition: b, source: b === null ? 'web' : 'web+api',
    observedAt: now, verificationStatus: status, positionQuantity: flat ? 0 : apiHeld ? b : missing ? null : p, flat,
    sellQuantity: apiHeld ? b : held && (b === null || b === p) ? p : null,
    reason: flat ? 'The Schwab API confirms a flat position (the rule is in flat standby; the stop becomes active automatically when a position reappears)' :
      apiHeld ? `The web positions table has no row for this symbol; using the Schwab API's ${b} shares` :
      `Page loaded; position not verified yet (web ${missing ? 'unknown' : p}, API ${b ?? 'unknown'})` };
}
module.exports = { assess };
