'use strict';

async function readMaxOrders({ get, hash, token, now = Date.now }) {
  const end = now(), day = 86400000, start = end - 181 * day;
  const rows = [];
  for (let from = start; from < end;) {
    const to = Math.min(end, from + 60 * day);
    const url = `https://api.schwabapi.com/trader/v1/accounts/${encodeURIComponent(hash)}/orders?maxResults=3000&fromEnteredTime=${encodeURIComponent(new Date(from).toISOString())}&toEnteredTime=${encodeURIComponent(new Date(to).toISOString())}`;
    const part = await get(url, token);
    if (!Array.isArray(part) || part.length >= 3000 || part.some(o => !o || typeof o !== 'object' || typeof o.status !== 'string')) throw Error('Order interval data is invalid or may be truncated');
    rows.push(...part);
    from = to;
  }
  return { rows, at: end, coverageVerified: true };
}
module.exports = { readMaxOrders };
