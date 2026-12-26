'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createSchwabOrders } = require('./schwab-orders.cjs');
const { createFillLookup } = require('./schwab-fills.cjs');

const t = Date.parse('2024-01-05T15:00:00Z');
const symbol = 'SOXL', tail = '*123', quantity = 5, limit = 41.25;
const leg = { instrument: { symbol, assetType: 'EQUITY' }, instruction: 'BUY', quantity };
const row = (orderId, options = {}) => ({ orderId, orderType: 'LIMIT', quantity, filledQuantity: 0, status: 'WORKING',
  price: limit, enteredTime: new Date(t).toISOString(), orderLegCollection: [leg], ...options });
const response = (body, status = 200, location = null) => ({ ok: status < 400, status, headers: { get: () => location }, json: async () => body });
const accountNumbers = response([{ accountNumber: '987123', hashValue: 'fake' }]);
const borrow = async () => ({ token: 'fake', expiresAt: t + 3600000 });

function orders(rows, { status = 201, location = null } = {}) {
  const cancelled = [], detailReads = [];
  let listReads = 0;
  const api = createSchwabOrders({ symbol, tail, borrow, now: () => t, fetchImpl: async (url, { method }) => {
    if (url.endsWith('/accountNumbers')) return accountNumbers;
    if (url.includes('/markets?')) return response({ equity: { EQ: { isOpen: true, sessionHours: {
      regularMarket: [{ start: '2024-01-05T14:30:00Z', end: '2024-01-05T21:00:00Z' }],
    } } } });
    if (method === 'POST' && url.endsWith('/orders')) {
      if (status === 'lost') throw Error('fake connection loss');
      return response(null, status, location);
    }
    if (url.includes('/orders?')) { listReads++; return response(rows); }
    const id = url.match(/\/orders\/(\d+)$/)?.[1];
    if (method === 'DELETE' && id) { cancelled.push(id); return response(null, 204); }
    if (id) {
      detailReads.push(id);
      const match = rows.find(o => String(o.orderId) === id);
      if (match) return response({ ...match, status: cancelled.includes(id) ? 'CANCELED' : match.status });
    }
    assert.fail(`unexpected fake broker request: ${method} ${url}`);
  } });
  return { api, cancelled, detailReads, listReads: () => listReads };
}

async function submit(api, extra = { fixedLimit: limit }) {
  const controls = { quantity, deadline: t + 30000, ...extra };
  await api.prepare('buy', controls);
  return api.send('buy', controls);
}

for (const status of [201, 500, 'lost']) {
  test(`Max missing order ID (${status}) never cancels a different-priced order`, async () => {
    const wrong = row(101, { price: 41.24 });
    const { api, cancelled, detailReads } = orders([wrong], { status });
    if (status === 201) assert.equal((await submit(api)).orderId, null);
    else await assert.rejects(submit(api), /outcome unknown/);
    await assert.rejects(api.cancel('buy'), /not cancelling/);
    assert.deepEqual(cancelled, []);
    assert.deepEqual(detailReads, []);
    assert.equal(await api.orderStatus(), null);
  });
}

test('Max matches a unique same-price LIMIT despite same-quantity decoys', async () => {
  const { api, cancelled } = orders([row(101, { price: 41.24 }), row(102, { orderType: 'MARKET' }),
    row(103, { price: undefined }), row(104, { price: '41.2500' })]);
  await submit(api);
  assert.equal(await api.rejected(), null);
  assert.equal((await api.orderStatus())?.orderId, '104');
  assert.equal((await api.cancel('buy')).cancelled, true);
  assert.deepEqual(cancelled, ['104']);
});

test('Max same-price candidates remain ambiguous', async () => {
  const { api, cancelled, detailReads } = orders([row(101), row(102)]);
  await submit(api);
  await assert.rejects(api.cancel('buy'), /not cancelling/);
  assert.deepEqual(cancelled, []);
  assert.deepEqual(detailReads, []);
});

test('Max refuses a potentially truncated list or a broker row without identity', async () => {
  for (const rows of [[row(undefined)], [row(101), ...Array.from({ length: 199 }, () => row(102, { price: 41.24 }))]]) {
    const { api, detailReads } = orders(rows);
    await submit(api);
    assert.equal(await api.orderStatus(), null);
    assert.deepEqual(detailReads, []);
  }
});

test('broker receipt ID takes precedence, and ordinary market fallback still works', async () => {
  const max = orders([row(101), row(102)], { location: '/accounts/fake/orders/102' });
  assert.equal((await submit(max.api)).orderId, '102');
  assert.equal((await max.api.orderStatus())?.orderId, '102');
  assert.equal(max.listReads(), 0);
  const market = orders([row(103, { orderType: 'MARKET', price: undefined })]);
  await submit(market.api, { market: true });
  assert.equal((await market.api.orderStatus())?.orderId, '103');
});

const recover = { symbol, tail, side: 'buy', quantity, since: t, strict: true, timeoutMs: 0, orderOnly: true, limit };
const execution = { activityType: 'EXECUTION', executionLegs: [{ quantity: 2, price: 41.20 }, { quantity: 3, price: 41.25 }] };
const filled = (id, options) => row(id, { status: 'FILLED', filledQuantity: quantity, orderActivityCollection: [execution], ...options });
function lookup(rows) {
  return createFillLookup({ now: () => t + 1000, borrow, fetchImpl: async url => {
    if (url.endsWith('/accountNumbers')) return accountNumbers;
    if (url.includes('/orders?')) return response(rows);
    if (url.includes('/transactions?')) return response([]);
    return response(rows.find(o => url.endsWith(`/orders/${o.orderId}`)));
  } });
}

test('recovery limit matches the order price, not a neighboring tick or price-improved fill alone', async () => {
  const decoys = [filled(101, { price: 41.2499 }), filled(102, { orderType: 'MARKET' }),
    filled(103, { price: undefined }), filled(104, { price: 'not a broker price' })];
  for (const decoy of decoys) assert.deepEqual(await lookup([decoy])(recover), { missing: true });
  assert.equal((await lookup([...decoys, filled(105, { price: '41.2500' })])(recover))?.orderId, '105');
  assert.equal((await lookup([filled(105), filled(106)])(recover))?.ambiguous, true);
});

test('recovery keeps explicit order ID and market behavior; execution pricing is share-weighted', async () => {
  const market = filled(101, { orderType: 'MARKET', price: undefined });
  assert.equal((await lookup([market])({ ...recover, limit: null }))?.orderId, '101');
  const expected = { orderId: '101', quantity, price: (2 * 41.20 + 3 * 41.25) / quantity, net: null, evidence: 'order executions' };
  assert.deepEqual(await lookup([market, filled(102)])({ ...recover, orderId: '101', orderOnly: false }), expected);
  assert.deepEqual(await lookup([filled(101)])({ ...recover, orderOnly: false }), expected);
  assert.equal(await lookup([filled(101, { orderActivityCollection: [{ ...execution, executionLegs: [{ quantity: 2, price: 41.20 }] }] })])({ ...recover, orderOnly: false }), null);
});
