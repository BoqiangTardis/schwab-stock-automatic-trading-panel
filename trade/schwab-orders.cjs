'use strict';

const { borrowToken } = require('./schwab-position.cjs');
const { fixedPrice, samePrice } = require('./max-quantity.cjs');

const TRADER = 'https://api.schwabapi.com/trader/v1';
const MARKETDATA = 'https://api.schwabapi.com/marketdata/v1';

const FINAL = new Set(['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED', 'REPLACED']);
const GONE = new Set(['CANCELED', 'EXPIRED', 'REJECTED', 'REPLACED']);
const RECENT_MS = 2 * 86400000;
const LONG_MS = 59 * 86400000;
const LONG_EVERY = 600000;
const STATE_CACHE_MS = 1500;
const QUOTE_MAX_AGE = 60000;
const nyParts = t => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
  .formatToParts(t).map(({ type, value }) => [type, value]));
const nyDate = t => { const p = nyParts(t); return `${p.year}-${p.month}-${p.day}`; };

const notPlaced = (message, extra = {}) => Object.assign(Error(message), { notPlaced: true, ...extra });
const positionError = (code, message, extra = {}) => Object.assign(Error(message), { code, ...extra });

function positionRows(acct) {
  if (Array.isArray(acct?.positions)) return acct.positions;
  const cb = acct?.currentBalances;
  if (acct && acct.positions === undefined && cb && ['longMarketValue', 'shortMarketValue', 'longOptionMarketValue', 'shortOptionMarketValue'].every(k => cb[k] === 0)) return [];
  return null;
}
function createSchwabOrders({ symbol, tail, borrow = borrowToken, fetchImpl = (...a) => fetch(...a), now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), orderLimit = 9, log = () => {} } = {}) {
  if (!/^[A-Z]{1,5}$/.test(symbol ?? '') || !/^\*+\d{3,4}$/.test(tail ?? '')) throw Error('invalid API order configuration');
  let token = null, hash = null, hashAt = -Infinity;
  const days = new Map();
  let hoursLoading = null, hoursFailedAt = -Infinity;
  const spent = [];
  let cache = null, statePending = null;
  const invalidateState = () => { cache = null; statePending = null; };
  let oldOpen = new Map(), longAt = -Infinity, longUncertain = false;
  let draft = null;
  let tracked = null;

  const ensureToken = async () => {
    if (!token || now() > token.expiresAt - 60000) {
      try { token = await borrow(); }
      catch (error) { throw notPlaced(`Cannot obtain a Schwab API token (${error.message})`); }
    }
  };
  const request = async (method, url, body, timeoutMs, beforeSend) => {
    await ensureToken();
    if (beforeSend) await beforeSend();
    const response = await fetchImpl(url, { method, headers: { Authorization: `Bearer ${token.token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(timeoutMs ?? (method === 'GET' ? 5000 : 10000)) });
    if (response.status === 401) token = null;
    return response;
  };
  const getJson = async (url, timeoutMs) => {
    const response = await request('GET', url, undefined, timeoutMs);
    if (!response.ok) throw Error(`Schwab API read failed (HTTP ${response.status})`);
    return response.json();
  };
  const accountHash = async () => {
    if (hash && now() - hashAt < 3600000) return hash;
    const rows = await getJson(`${TRADER}/accounts/accountNumbers`);
    const digits = tail.replace(/\D/g, '');
    const found = (Array.isArray(rows) ? rows : []).filter(r => String(r?.accountNumber ?? '').endsWith(digits) && typeof r.hashValue === 'string' && r.hashValue);
    if (found.length !== 1) throw Error(found.length ? 'The account tail number matches several accounts' : `The Schwab API cannot find account ${tail}`);
    hash = found[0].hashValue; hashAt = now();
    return hash;
  };

  const span = list => {
    const s = Array.isArray(list) && list.length ? list[0] : null;
    const a = Date.parse(s?.start ?? ''), b = Date.parse(s?.end ?? '');
    return Number.isFinite(a) && Number.isFinite(b) && b > a ? [a, b] : null;
  };
  async function refreshHours(t = now()) {
    const date = nyDate(t), day = days.get(date);
    if (day && now() - day.at < 3600000) return day;
    if (hoursLoading) return hoursLoading;
    if (now() - hoursFailedAt < 60000) throw Error('market hours retry later');
    hoursLoading = (async () => {
      const body = await getJson(`${MARKETDATA}/markets?markets=equity&date=${date}`);
      const eq = body?.equity?.EQ ?? body?.equity?.equity ?? Object.values(body?.equity ?? {})[0];
      const h = eq?.sessionHours ?? {};
      const found = { pre: span(h.preMarket), regular: span(h.regularMarket), post: span(h.postMarket), open: eq?.isOpen === true, at: now() };
      days.set(date, found);
      for (const key of days.keys()) if (key < date) days.delete(key);
      return found;
    })().catch(error => { hoursFailedAt = now(); throw error; }).finally(() => { hoursLoading = null; });
    return hoursLoading;
  }

  function session(t = now()) {
    const day = days.get(nyDate(t));
    if (!day?.open) return null;
    const inside = r => r && t >= r[0] && t < r[1];
    if (inside(day.regular)) return 'NORMAL';
    if (day.pre && t >= day.pre[0] && t < day.pre[1]) return day.regular && day.pre[1] - t <= 20000 ? 'NORMAL' : 'AM';
    if (day.post && t >= day.post[0] && t < day.post[1] - 120000) return 'PM';
    return null;
  }

  const budget = () => { while (spent.length && now() - spent[0] >= 60000) spent.shift(); return orderLimit - spent.length; };

  const kids = o => (Array.isArray(o?.childOrderStrategies) ? o.childOrderStrategies : []);
  const involves = o => Boolean(o?.orderLegCollection?.some(l => l?.instrument?.symbol === symbol)) || kids(o).some(involves);
  const isOpen = o => !FINAL.has(String(o?.status ?? 'UNKNOWN')) || kids(o).some(isOpen);
  const openOfSymbol = o => involves(o) && isOpen(o);
  const listOrders = async (from, max = 3000, timeoutMs) => {
    const h = await accountHash();
    const url = `${TRADER}/accounts/${h}/orders?maxResults=${max}&fromEnteredTime=${encodeURIComponent(new Date(from).toISOString())}&toEnteredTime=${encodeURIComponent(new Date(now() + 60000).toISOString())}`;
    const rows = await getJson(url, timeoutMs);
    if (!Array.isArray(rows)) throw Error('The Schwab API order list has the wrong format');
    return rows;
  };

  let scanning = null;
  function scanOld() {
    if (scanning || now() - longAt < LONG_EVERY) return scanning;
    const t = now();
    scanning = listOrders(t - LONG_MS, 3000, 30000).then(rows => {
      longUncertain = rows.length >= 3000;

      oldOpen = new Map(rows.filter(o => openOfSymbol(o) && Date.parse(o.enteredTime ?? '') < t - RECENT_MS + 1800000).map(o => [String(o.orderId), o]));
      longAt = t;
    }).catch(() => {   }).finally(() => { scanning = null; });
    return scanning;
  }

  function parsePosition(account) {
    const acct = account?.securitiesAccount;
    if (acct?.accountNumber == null) throw positionError('fields', 'broker account fields missing');
    if (!String(acct.accountNumber).endsWith(tail.replace(/\D/g, ''))) throw positionError('account', 'broker account mismatch');
    const held = positionRows(acct);
    if (!held || held.some(p => !p?.instrument?.symbol || !Number.isFinite(p.longQuantity) || !Number.isFinite(p.shortQuantity))) throw positionError('fields', 'broker position incomplete');
    const rows = held.filter(p => p.instrument.symbol === symbol && p.instrument.assetType !== 'OPTION');
    if (rows.length > 1) throw positionError('fields', 'several position rows');
    const positionQuantity = rows.length ? rows[0].longQuantity - rows[0].shortQuantity : 0;
    if (!Number.isSafeInteger(positionQuantity)) throw positionError('fields', 'broker quantity invalid');
    return { positionQuantity, ...(acct.positions === undefined ? { flatByBalances: true } : {}) };
  }
  async function readState() {
    const h = await accountHash();
    const t = now();
    scanOld();

    if (t - longAt > 1200000) throw Object.assign(Error('The Schwab API has not finished scanning earlier open orders'), { noCool: true });
    if (longUncertain) throw Error('Too many Schwab API orders to read all of this symbol\'s open orders');
    const [account, recent] = await Promise.all([getJson(`${TRADER}/accounts/${h}?fields=positions`), listOrders(t - RECENT_MS)]);

    const { positionQuantity } = parsePosition(account);

    for (const [id] of oldOpen) {
      const o = await getJson(`${TRADER}/accounts/${h}/orders/${id}`);
      if (!openOfSymbol(o)) oldOpen.delete(id);
    }
    const mine = new Set([...recent.filter(openOfSymbol).map(o => String(o.orderId)), ...oldOpen.keys()]).size;
    const others = recent.filter(o => !FINAL.has(String(o.status ?? 'UNKNOWN')) && !o.orderLegCollection?.some(l => l?.instrument?.symbol === symbol)).length;
    return { positionQuantity, working: mine, otherWorking: others, fills: null, source: 'api' };
  }
  async function state() {
    if (cache && now() - cache.at < STATE_CACHE_MS) return cache.value;
    if (!statePending) {
      const pending = readState().then(value => {
        if (statePending === pending) cache = { at: now(), value };
        return value;
      }).finally(() => { if (statePending === pending) statePending = null; });
      statePending = pending;
    }
    return statePending;
  }

  async function bidAsk() {
    const body = await getJson(`${MARKETDATA}/quotes?symbols=${symbol}&fields=quote`);
    const q = body?.[symbol]?.quote;
    const bid = Number(q?.bidPrice), ask = Number(q?.askPrice), at = Number(q?.quoteTime);
    if (!(bid > 0 && ask > 0 && ask >= bid)) throw notPlaced('The Schwab API quote has no valid bid/ask');
    if (!(now() - at <= QUOTE_MAX_AGE)) throw notPlaced('The Schwab API bid/ask is too old');
    return { bid, ask };
  }
  const tick = p => Number(p.toFixed(p >= 1 ? 2 : 4));

  async function prepare(side, controls = {}) {
    draft = null;
    const t = now();
    try { await refreshHours(t); } catch (error) { throw notPlaced(`Cannot read the Schwab trading hours (${error.message})`); }
    const s = session(t);
    if (!s) throw notPlaced('Orders through the API are not possible at this time (Schwab pre-market / regular / after-hours only)');
    if (budget() < 2) throw notPlaced('Close to the Schwab API per-minute order limit');
    if (!Number.isSafeInteger(controls.quantity) || controls.quantity <= 0) throw notPlaced('invalid quantity');
    if (!['buy', 'sell'].includes(side)) throw notPlaced('side unavailable');
    try { await accountHash(); } catch (error) { throw notPlaced(error.message); }
    const market = controls.market === true;
    if (market && s !== 'NORMAL') throw notPlaced('Market orders are only allowed in regular hours', { noCool: true });
    let price = null;

    const fixed = controls.fixedLimit !== undefined && controls.fixedLimit !== null;
    if (fixed) {
      if (side !== 'buy' || market) throw notPlaced('Fixed-price Max can only be a buy limit order', { noCool: true });
      try { price = fixedPrice(controls.fixedLimit); } catch (error) { throw notPlaced(error.message, { noCool: true }); }
      if (controls.limit !== undefined && controls.limit !== null && !samePrice(controls.limit, price)) throw notPlaced('The fixed price and the limit price differ', { noCool: true });
    } else if (!market) {
      let q;
      try { q = await bidAsk(); } catch (error) { throw error.notPlaced ? error : notPlaced(error.message); }
      price = tick(side === 'buy' ? q.ask : q.bid);
      if (controls.limit !== undefined && controls.limit !== null &&
          (!(controls.limit > 0) || (side === 'buy' ? price > controls.limit : price < controls.limit))) throw notPlaced('review price is outside the limit protection');
    }
    const order = {
      orderType: market ? 'MARKET' : 'LIMIT', session: s, duration: 'DAY', orderStrategyType: 'SINGLE',
      ...(market ? {} : { price }),
      orderLegCollection: [{ instruction: side === 'buy' ? 'BUY' : 'SELL', quantity: controls.quantity, instrument: { symbol, assetType: 'EQUITY' } }],
    };
    draft = { side, quantity: controls.quantity, market, price, order, at: t, controls, fixed };
    return true;
  }

  async function review(side, controls = {}) {
    const leg = draft?.order?.orderLegCollection;
    if (!draft || draft.controls !== controls || draft.side !== side || draft.quantity !== controls.quantity || leg?.length !== 1 ||
        leg[0].instrument.symbol !== symbol || leg[0].instruction !== (side === 'buy' ? 'BUY' : 'SELL') || leg[0].quantity !== controls.quantity ||
        draft.market !== (controls.market === true)) throw notPlaced('final review mismatch');

    const fixed = controls.fixedLimit !== undefined && controls.fixedLimit !== null;
    if (fixed !== Boolean(draft.fixed) || (fixed && (draft.order.orderType !== 'LIMIT' || !samePrice(draft.order.price, controls.fixedLimit) || !samePrice(draft.price, controls.fixedLimit))))
      throw notPlaced('final review mismatch (fixed price)', { noCool: true });
    if (now() - draft.at > 10000) throw notPlaced('armed draft changed');
    return true;
  }

  async function send(side, controls = {}) {
    await review(side, controls);
    if (budget() < 1) throw notPlaced('The Schwab API per-minute order limit is reached');
    await ensureToken();
    if (now() >= controls.deadline) throw notPlaced('intent or signal expired immediately before send');
    const h = await accountHash().catch(error => { throw notPlaced(error.message); });
    const { order, price, quantity, fixed } = draft;
    draft = null;
    const sendButtonCalledAt = now();
    const submitted = { id: null, side, quantity, at: sendButtonCalledAt, fixedLimit: fixed ? price : null };
    spent.push(sendButtonCalledAt);
    invalidateState();
    let response;
    try { response = await request('POST', `${TRADER}/accounts/${h}/orders`, order, undefined, controls.beforeSend); }
    catch (error) {
      if (error.notPlaced) throw error;
      tracked = submitted;
      throw Error(`The Schwab API order request got no response (${error.message}): outcome unknown, not resending`);
    }
    if (response.status >= 400 && response.status < 500) {
      let reason = '';
      try { const b = await response.json(); reason = String(b?.message ?? b?.errors?.[0]?.detail ?? b?.error ?? '').slice(0, 200); } catch {   }
      throw notPlaced(`The Schwab API did not accept this order (HTTP ${response.status}${reason ? `: ${reason}` : ''})`, { status: response.status });
    }
    tracked = submitted;
    if (response.status !== 201 && response.status !== 200) throw Error(`The Schwab API order returned HTTP ${response.status}: outcome unknown, not resending`);
    const id = String(response.headers?.get?.('location') ?? '').match(/\/orders\/(\d+)\s*$/)?.[1] ?? null;
    submitted.id = id;
    log({ event: 'apiOrder', symbol, orderId: id, session: order.session, orderType: order.orderType, price: price ?? undefined, quantity, side });
    return { route: 'api', orderId: id, limit: price ?? undefined, sendButtonCalledAt, rejectedBefore: [] };
  }

  async function trackedId() {
    const submitted = tracked;
    if (!submitted || submitted.id) return submitted?.id ?? null;
    const { at, side, quantity, fixedLimit } = submitted;
    const rows = await listOrders(at - 5000, 200);
    if (tracked !== submitted || (fixedLimit !== null && rows.length >= 200)) return null;
    const found = rows.filter(o => o?.orderLegCollection?.length === 1 && o.orderLegCollection[0]?.instrument?.symbol === symbol &&
      o.orderLegCollection[0].instruction === (side === 'buy' ? 'BUY' : 'SELL') && Number(o.quantity) === quantity &&
      Math.abs(Date.parse(o.enteredTime ?? '') - at) <= 5000 &&
      (fixedLimit === null || (o.orderType === 'LIMIT' && (typeof o.price === 'number' || typeof o.price === 'string') && samePrice(Number(o.price), fixedLimit))));
    if (found.length === 1 && (fixedLimit === null || /^\d+$/.test(String(found[0].orderId)))) submitted.id = String(found[0].orderId);
    return submitted.id;
  }

  let orderRead = null;
  const readOrder = async (id, maxAge = 1000) => {
    if (orderRead?.id === id && now() - orderRead.at < maxAge) return orderRead.value;
    const value = await getJson(`${TRADER}/accounts/${await accountHash()}/orders/${id}`);
    orderRead = { id, at: now(), value };
    return value;
  };

  async function orderStatus() {
    const id = await trackedId();
    if (!id) return null;
    const o = await readOrder(id, 0);
    const leg = o?.orderLegCollection?.[0];
    return { orderId: id, status: String(o?.status ?? 'UNKNOWN'), quantity: Number(o?.quantity), filledQuantity: Number(o?.filledQuantity ?? 0),
      remainingQuantity: Number(o?.remainingQuantity), price: Number(o?.price), orderType: o?.orderType ?? null,
      instruction: leg?.instruction ?? null, symbol: leg?.instrument?.symbol ?? null,
      reason: String(o?.statusDescription ?? '').split('|').map(x => x.trim()).filter(Boolean).join('; ').slice(0, 300) };
  }
  async function rejected() {
    const id = await trackedId();
    if (!id) return null;
    const o = await readOrder(id);
    if (o?.status !== 'REJECTED') return null;
    const reason = String(o.statusDescription ?? 'Broker rejected the order').split('|').map(s => s.trim()).filter(Boolean).join('; ').slice(0, 300) || 'Broker rejected the order';
    return { order: id, reason, summary: `${o.orderLegCollection?.[0]?.instruction ?? ''} ${o.quantity ?? ''} ${symbol} ${o.orderType ?? ''}`.trim() };
  }
  async function cancel(side, controls = {}) {
    const deadline = controls.deadline ?? now() + 12000;
    const id = await trackedId();
    if (!id) throw Error('The order ID of the API order was not found; not cancelling');
    let o = await readOrder(id, 0);
    const look = () => ({ route: 'api', orderId: id, status: o?.status, filled: o?.filledQuantity });

    const gone = () => { invalidateState(); return { cancelled: !(Number(o?.filledQuantity) > 0), look: look() }; };
    if (o?.status === 'FILLED') return { cancelled: false, look: look() };
    if (GONE.has(o?.status)) return gone();
    while (budget() < 1) { if (now() >= deadline) throw Error('The Schwab API per-minute cancel limit is reached'); await sleep(500); }
    spent.push(now());
    invalidateState();
    const response = await request('DELETE', `${TRADER}/accounts/${await accountHash()}/orders/${id}`);
    if (!response.ok && !(response.status >= 400 && response.status < 500)) throw Error(`The Schwab API cancel returned HTTP ${response.status}`);

    while (now() < deadline) {
      o = await readOrder(id, 0);
      if (o?.status === 'FILLED') return { cancelled: false, look: look() };
      if (GONE.has(o?.status)) return gone();
      await sleep(300);
    }
    throw Error('cancel was not confirmed by the broker');
  }

  async function positionFresh() {
    const requestedAt = now();
    let account;
    try {
      const h = await accountHash();
      account = await getJson(`${TRADER}/accounts/${h}?fields=positions`);
    } catch (error) {
      if (['TimeoutError', 'AbortError'].includes(error?.name)) throw positionError('timeout', 'broker position request timed out');
      const http = /HTTP (\d{3})/.exec(error?.message ?? '');
      if (http) throw positionError('http', `broker position HTTP ${http[1]}`, { httpStatus: Number(http[1]) });
      if (/Schwab API token/.test(error?.message ?? '')) throw positionError('token', 'broker token unavailable');
      if (/account tail number|cannot find account/.test(error?.message ?? '')) throw positionError('account', 'bound account not found');
      throw error;
    }
    return { ...parsePosition(account), observedAt: requestedAt, requestedAt, source: 'api' };
  }
  return {
    async cancelKnownOrder(orderId) {
      if (!/^\d+$/.test(String(orderId))) throw Error('invalid order identity');
      const h=await accountHash();
      if (budget() < 1) throw Error('The Schwab API per-minute cancel limit is reached; try again later');
      spent.push(now());
      invalidateState();
      const response=await request('DELETE',`${TRADER}/accounts/${h}/orders/${orderId}`);
      if (!response.ok) throw Error('cancel request unconfirmed');
      return true;
    },
    positionFresh, state, prepare, review, send, rejected, cancel, orderStatus, session,

    refreshHours: (t) => { scanOld(); return refreshHours(t); },
    scanOld,
    budget, tracking: () => tracked !== null,
    peekDraft: () => (draft ? JSON.parse(JSON.stringify(draft.order)) : null),

    open: (t = now()) => session(t) !== null,
  };
}

module.exports = { positionRows, createSchwabOrders, FINAL, nyDate };
