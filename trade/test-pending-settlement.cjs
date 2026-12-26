'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createAuthority } = require('./pending-authority.cjs');

function scenario(name, run) {
  test(name, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-settlement-'));
    const a = createAuthority(dir);
    try {
      assert(await a.ready);
      run(a);
    } finally {
      await a.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

const order = (id, action, symbol = 'TEST') => ({ id, action, symbol });
const chain = id => ({ ...order(id, 'buy-one'), stopAfter: { id: `${id}-stop`, action: 'stop-one' } });
const ids = a => Object.values(a.snapshot().records).map(r => r.id).sort();

scenario('busy releases only this attempt and its unreceived child', a => {
  assert.equal(a.claim(chain('buy')), null);
  assert.equal(a.claim(order('other', 'stop-one', 'OTHER')), null);
  a.observe({ event: 'received', id: 'other' });
  a.observe({ event: 'result', id: 'buy', status: 'busy' });
  assert.deepEqual(ids(a), ['other']);
  assert.equal(a.claim(chain('retry')), null);
});

scenario('failed close releases only on explicit closeStatus; original stop remains armed', a => {
  assert.equal(a.claim(order('stop', 'stop-one')), null);
  a.observe({ event: 'received', id: 'stop' });
  for (const closeStatus of ['expired', 'rejected', 'unfilled', 'reconcile', 'disconnected', 'unknown', undefined]) {
    assert.equal(a.claim(order('close', 'close-all')), null);
    a.observe({ event: 'result', id: 'close', status: 'position-needs-attention', closeStatus });
    if (['expired', 'rejected', 'unfilled'].includes(closeStatus)) {
      assert.deepEqual(ids(a), ['stop'], closeStatus);
    } else {
      assert.deepEqual(ids(a), ['close', 'stop'], closeStatus);
      a.observe({ event: 'reconciled', id: 'close', settled: true });
    }
  }
});

scenario('reconcile needs a strict notExecuted flag and cannot release the original pending order', a => {
  assert.equal(a.claim(order('original', 'close-all')), null);
  a.observe({ event: 'received', id: 'original' });
  a.observe({ event: 'result', id: 'original', status: 'reconcile' });
  assert.equal(a.claim(chain('new')), null);
  for (const notExecuted of [undefined, false, 'true'])
    a.observe({ event: 'result', id: 'new', status: 'reconcile', notExecuted });
  assert.deepEqual(ids(a), ['new', 'new-stop', 'original']);
  a.observe({ event: 'result', id: 'new', status: 'reconcile', notExecuted: true });
  assert.deepEqual(ids(a), ['original']);
});

scenario('only settled reconciliation for the exact ID releases the order and unreceived child', a => {
  assert.equal(a.claim(chain('buy')), null);
  a.observe({ event: 'received', id: 'buy' });
  a.observe({ event: 'result', id: 'buy', status: 'reconcile' });
  const before = ids(a);
  for (const e of [{ id: 'buy' }, { id: 'buy', settled: 'true' }, { id: 'stale', settled: true }, { symbol: 'TEST', settled: true }])
    a.observe({ event: 'reconciled', ...e });
  assert.deepEqual(ids(a), before);
  a.observe({ event: 'reconciled', id: 'buy', settled: true });
  assert.deepEqual(ids(a), []);
  assert.equal(a.claim(chain('retry')), null);
  a.observe({ event: 'reconciled', id: 'buy', settled: true });
  assert.deepEqual(ids(a), ['retry', 'retry-stop']);
});

scenario('late buy fill leaves its child; parent settlement cannot release a received stop', a => {
  assert.equal(a.claim(chain('buy')), null);
  a.observe({ event: 'received', id: 'buy' });
  a.observe({ event: 'result', id: 'buy', status: 'reconcile' });
  a.observe({ event: 'reconciled', id: 'buy' });
  assert.deepEqual(ids(a), ['buy', 'buy-stop']);
  a.observe({ event: 'fillVerified', id: 'buy', side: 'buy' });
  assert.deepEqual(ids(a), ['buy-stop']);
  a.observe({ event: 'received', id: 'buy-stop' });
  a.observe({ event: 'reconciled', id: 'buy', settled: true });
  a.observe({ event: 'reconciled', id: 'buy-stop', settled: true });
  assert.deepEqual(ids(a), ['buy-stop']);
  a.observe({ event: 'signal', id: 'buy-stop' });
  a.observe({ event: 'reconciled', id: 'buy-stop' });
  assert.deepEqual(ids(a), ['buy-stop']);
  a.observe({ event: 'reconciled', id: 'buy-stop', settled: true });
  assert.deepEqual(ids(a), []);
});

scenario('rejected edit cannot clear the original stop; a fresh edit can be claimed', a => {
  assert.equal(a.claim(order('stop', 'stop-one')), null);
  a.observe({ event: 'received', id: 'stop' });
  const edit = order('edit', 'lower-low');
  assert.equal(a.claim(edit, true), null);
  a.observe({ event: 'result', id: 'edit', status: 'busy' });
  assert.deepEqual(ids(a), ['stop']);
  assert.equal(a.claim(edit, true), null);
});
