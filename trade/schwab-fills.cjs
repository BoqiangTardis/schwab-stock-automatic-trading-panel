'use strict';

const { borrowToken } = require('./schwab-position.cjs');
const { samePrice } = require('./max-quantity.cjs');

const TRADER = 'https://api.schwabapi.com/trader/v1';
const SKEW = 1000;
const stamp = text => Date.parse(String(text ?? '').replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));

const after = (stamped, since) => stamped >= (stamped % 1000 === 0 ? Math.floor(since / 1000) * 1000 : since);
const executionLegs = order => (order.orderActivityCollection ?? []).filter(a => a?.activityType === 'EXECUTION').flatMap(a => a.executionLegs ?? []);

const priceFits = (o, side, limit) => {
  if (limit == null) return true;
  const price = Number(limit);
  if (!(price > 0) || o.orderType !== 'LIMIT' || (typeof o.price !== 'number' && typeof o.price !== 'string') || !samePrice(Number(o.price), price)) return false;
  return executionLegs(o).every(e => side === 'sell' ? Number(e?.price) >= price - 0.0001 : Number(e?.price) <= price + 0.0001);
};
function executionFill(match, quantity) {
  if (!match?.filled) return null;
  let shares = 0, gross = 0;
  for (const e of executionLegs(match.order)) {
    const part = Number(e?.quantity), price = Number(e?.price);
    if (!(part > 0 && price > 0 && Number.isFinite(price))) return null;
    shares += part;
    gross += part * price;
  }
  return shares === quantity ? { orderId: match.orderId, quantity, price: gross / shares, net: null, evidence: 'order executions' } : null;
}

function pickFill(rows, { symbol, side, quantity, orderId, since }) {
  if (orderId === undefined || orderId === null || orderId === '') return null;
  const sign = side === 'sell' ? -1 : 1;
  let shares = 0, gross = 0, net = 0;
  for (const x of Array.isArray(rows) ? rows : []) {
    if (x?.type !== 'TRADE' || (x.status && x.status !== 'VALID')) continue;
    if (String(x.orderId ?? '') !== String(orderId)) continue;

    if (Number.isFinite(since) && !after(stamp(x.time), since)) return null;
    const items = (x.transferItems ?? []).filter(i => i?.instrument?.symbol === symbol);
    if (items.length !== 1 || Math.sign(Number(items[0].amount)) !== sign) return null;
    const part = Math.abs(Number(items[0].amount)), price = Number(items[0].price), got = Number(x.netAmount);
    if (!(part > 0) || !(price > 0) || !Number.isFinite(got)) return null;
    shares += part; gross += part * price; net += got;
  }
  if (shares !== quantity) return null;
  return { quantity, price: Math.round(gross / quantity * 10000) / 10000, net: Math.round(net * 100) / 100, orderId: String(orderId) };
}

function pickOrder(rows, { symbol, side, quantity, since, until, strict = false, includeDetails = false, limit }) {
  const found = (Array.isArray(rows) ? rows : []).filter(o => {
    const legs = o?.orderLegCollection;
    if (!Array.isArray(legs) || legs.length !== 1 || legs[0]?.instrument?.symbol !== symbol || legs[0].instruction !== (side === 'sell' ? 'SELL' : 'BUY')) return false;
    if (Number(o.quantity) !== quantity || o.orderId === undefined || o.orderId === null || !priceFits(o, side, limit)) return false;
    const entered = stamp(o.enteredTime);
    return Number.isFinite(entered) && (strict ? after(entered, since) : entered >= since - SKEW) && entered <= until + SKEW;
  });
  if (!found.length) return null;
  if (found.length > 1) return {ambiguous:true,candidates:found.map(o=>({orderId:String(o.orderId),status:o.status,enteredTime:o.enteredTime}))};
  return { ...(includeDetails ? {order:found[0]} : {}), ...(strict ? { status: found[0].status } : {}), orderId: String(found[0].orderId), filled: found[0].status === 'FILLED' && Number(found[0].filledQuantity) === quantity };
}

function createFillLookup({ borrow = borrowToken, fetchImpl = (...a) => fetch(...a), now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let token = null;
  const hashes = new Map();
  const bounded = async (fn, deadline = Infinity) => {
    if (!Number.isFinite(deadline)) return fn();
    if (now() >= deadline) throw Error('lookup deadline exceeded');
    let timer;
    try {
      const value = await Promise.race([Promise.resolve().then(fn), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('lookup deadline exceeded')), Math.max(1, deadline - now()));
      })]);
      if (now() >= deadline) throw Error('lookup deadline exceeded');
      return value;
    } finally { clearTimeout(timer); }
  };
  const get = async (url, deadline = Infinity) => {
    if (!token || now() > token.expiresAt - 60000) token = await bounded(borrow, deadline);
    const response = await bounded(() => fetchImpl(url, { headers: { Authorization: `Bearer ${token.token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(8000, deadline - now()))) }), deadline);
    if (response.status === 401) token = null;
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    return bounded(() => response.json(), deadline);
  };
  const accountHash = async (tail, deadline) => {
    const digits = String(tail ?? '').replace(/\D/g, '');
    if (!digits) throw Error('no account');
    const known = hashes.get(digits);
    if (known && now() - known.at < 3600000) return known.hash;
    const rows = await get(`${TRADER}/accounts/accountNumbers`, deadline);
    const found = (Array.isArray(rows) ? rows : []).filter(r => String(r?.accountNumber ?? '').endsWith(digits) && typeof r.hashValue === 'string' && r.hashValue);
    if (found.length !== 1) throw Error('account not found');
    hashes.set(digits, { hash: found[0].hashValue, at: now() });
    return found[0].hashValue;
  };
  return async ({ symbol, tail, side, quantity, orderId, since, until, timeoutMs = 20000, strict = false, orderOnly = false, limit, deadline = strict ? now() + (timeoutMs || 2000) : Infinity }) => {
    if (!/^[A-Z]{1,5}$/.test(symbol ?? '') || !Number.isSafeInteger(quantity) || quantity <= 0 || !['buy', 'sell'].includes(side)) return null;
    let id = orderId === undefined || orderId === null || orderId === '' ? null : String(orderId);
    const inferred = !id, knownId = id;
    if (!id && !Number.isFinite(since)) return null;
    const begun = now(), end = begun + timeoutMs;
    const from = new Date((Number.isFinite(since) ? since : begun - 600000) - 60000).toISOString();
    const last = Number.isFinite(until) ? until : begun;
    for (;;) {
      try {
        const hash = await bounded(() => accountHash(tail, deadline), deadline);
        const to = new Date(now() + 60000).toISOString();
        const readOrder = async () => {
          if (knownId) {
            const order=await get(`${TRADER}/accounts/${hash}/orders/${encodeURIComponent(knownId)}`, deadline);
            if (String(order?.orderId) !== knownId) return {ambiguous:true};
            return pickOrder([order],{symbol,side,quantity,since:-Infinity,until:Infinity,strict,includeDetails:true});
          }
          const rows = await get(`${TRADER}/accounts/${hash}/orders?maxResults=200&fromEnteredTime=${encodeURIComponent(from)}&toEnteredTime=${encodeURIComponent(to)}`, deadline);
          if (strict && (!Array.isArray(rows) || rows.length >= 200)) return { ambiguous: true };
          return pickOrder(rows, { symbol, side, quantity, since, until: last, strict, includeDetails: true, limit });
        };
        if (orderOnly) return (await bounded(readOrder, deadline)) ?? {missing:true};
        if (inferred) {
          id = null;
          const order = await readOrder();
          if (order?.ambiguous) return null;
          if (order?.filled) {
            id = order.orderId;
            const fill = executionFill(order, quantity);
            if (fill) return fill;
          }
        }
        if (id) {
          const fill = pickFill(await get(`${TRADER}/accounts/${hash}/transactions?startDate=${from}&endDate=${to}&types=TRADE&symbol=${symbol}`, deadline), { symbol, side, quantity, orderId: id, since: inferred ? since : undefined });
          if (fill) {
            if (inferred) {
              const confirmed = await readOrder();
              if (!confirmed?.filled || confirmed.orderId !== id) return null;
            }
            if (now() >= deadline) return null;
            return fill;
          }
          if (knownId) {
            const fallback = executionFill(await readOrder(), quantity);
            if (fallback) return fallback;
          }
        }
      } catch {   }
      if (now() >= deadline || now() + 2000 > end) return null;
      await sleep(2000);
    }
  };
}

module.exports = { pickFill, pickOrder, createFillLookup };
