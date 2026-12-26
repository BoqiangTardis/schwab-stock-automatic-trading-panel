'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROUTES = ['auto', 'web'];
const ROUTE_FILE = path.join(__dirname, '..', 'output', 'price_alert', 'order-route.json');
const COOL_MS = 180000;

const PAGE_HELD_WARN_MS = 180000;

const API_LAG_MS = 60000;

const POSITION_BUDGET_MS = 2000;

function classifyPositionError(error) {
  if (['http', 'fields', 'timeout', 'account', 'token'].includes(error?.code)) return { category: error.code, ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}) };
  if (['TimeoutError', 'AbortError'].includes(error?.name) || /timeout|aborted/i.test(error?.message ?? '')) return { category: 'timeout' };
  const http = /HTTP (\d{3})/.exec(error?.message ?? '');
  if (http) return { category: 'http', httpStatus: Number(http[1]) };
  return { category: 'other' };
}

function loadRoute(file = ROUTE_FILE) {
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')).route; return ROUTES.includes(saved) ? saved : 'auto'; }
  catch { return 'auto'; }
}
function saveRoute(route, file = ROUTE_FILE) {
  if (!file) return;
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); const temp = `${file}.${process.pid}.tmp`; fs.writeFileSync(temp, JSON.stringify({ route })); fs.renameSync(temp, file); }
  catch {   }
}

function createOrderRoute({ web: page, api, now = Date.now, log = () => {}, file = ROUTE_FILE, symbol = '', verifySell, inspectSell }) {

  let gate = async () => {};
  let conflictAt = null, warnedAt = -Infinity, partialSequence = 0;
  let positionPending = null, lastBroker = null, httpBackoffUntil = -Infinity;
  let apiConfirmed = null, ownSellAt = -Infinity, ownBuyAt = -Infinity, pageHeldWarnedAt = -Infinity;
  let apiAtOwnSell = null;
  const markOwnSell = () => { ownSellAt = now(); apiAtOwnSell = apiConfirmed ? apiConfirmed.quantity : null; };
  const told = new Map();
  const tell = row => {
    const key = `${row.outcome}:${row.category ?? ''}`, seen = told.get(key);
    if (seen && now() - seen.at < 60000) { seen.quiet++; return; }
    told.set(key, { at: now(), quiet: 0 });
    log({ event: 'positionApi', symbol, ...row, ...(seen?.quiet ? { suppressed: seen.quiet } : {}) });
  };
  const { assess } = require('./position-check.cjs');

  const brokerRead = async ({ reuseMs = 0, purpose = 'order' } = {}) => {
    if (!api?.positionFresh) return null;
    const age = lastBroker ? now() - lastBroker.observedAt : Infinity;
    if (reuseMs > 0 && age >= 0 && age <= reuseMs) return lastBroker;
    if (purpose === 'status' && now() < httpBackoffUntil) return lastBroker;
    if (!positionPending) {
      const started = now();
      positionPending = Promise.resolve().then(() => api.positionFresh()).then(value => {
        if (!value || !Number.isSafeInteger(value.positionQuantity) || !Number.isFinite(value.observedAt)) { tell({ outcome: 'failed', category: 'fields', ms: now() - started, purpose }); return null; }
        lastBroker = value;

        if (value.observedAt > ownSellAt && (value.positionQuantity === 0 || (apiAtOwnSell !== null && value.positionQuantity !== apiAtOwnSell))) { ownSellAt = -Infinity; apiAtOwnSell = null; }
        apiConfirmed = { quantity: value.positionQuantity, at: value.observedAt };
        if (now() - started > POSITION_BUDGET_MS) tell({ outcome: 'late', ms: now() - started, purpose });
        if (value.flatByBalances) tell({ outcome: 'flat-by-balances', purpose });
        return value;
      }, error => {
        const why = classifyPositionError(error);
        if (why.httpStatus === 429) httpBackoffUntil = now() + 30000;
        tell({ outcome: 'failed', ...why, ms: now() - started, purpose });
        return null;
      }).finally(() => { positionPending = null; });
    }
    let timer, timedOut = false;
    const value = await Promise.race([
      positionPending,
      new Promise(resolve => { timer = setTimeout(() => { timedOut = true; resolve(null); }, POSITION_BUDGET_MS); }),
    ]).finally(() => clearTimeout(timer));
    if (timedOut) { tell({ outcome: 'failed', category: 'timeout', budget: true, ms: POSITION_BUDGET_MS, purpose }); return lastBroker; }
    return value;
  };

  const assessPosition = async (raw, { reuseMs = 0, purpose = 'order' } = {}) => assess(raw ?? {}, await brokerRead({ reuseMs, purpose }), now());
  const web = async (op, side, controls) => {

    if (controls?.fixedLimit !== undefined && controls?.fixedLimit !== null && ['prepare', 'review', 'send'].includes(op))
      throw Object.assign(Error('The web channel (overnight session, or API temporarily unavailable) does not support fixed-price Max: no order was placed, and it does not fall back to the web page'), { fixedRoute: true, ...(op === 'send' ? { notPlaced: true } : {}) });
    await gate();
    if (op !== 'state' && !(['prepare', 'review', 'send'].includes(op) && (side === 'sell' || side === 'buy'))) return page(op, side, controls);
    const broker = await brokerRead({ reuseMs: ['review', 'send'].includes(op) ? 1000 : 0 });
    const raw = await page('state', side, controls);
    const check = assess(raw, broker, now());
    if (check.verificationStatus === 'conflict' && check.pagePosition > 0 && check.brokerPosition > 0) {
      conflictAt ??= now();
      if (now() - conflictAt >= 10000) check.sellQuantity = Math.min(check.pagePosition, check.brokerPosition);
    } else conflictAt = null;
    if (api?.positionFresh && check.verificationStatus === 'page-held' && check.sellQuantity) {
      const confirmedAt = apiConfirmed ? apiConfirmed.at : -Infinity;
      const soldSince = ownSellAt > confirmedAt;
      const brokerZero = apiConfirmed && apiConfirmed.quantity === 0 && ownBuyAt < confirmedAt;
      if (soldSince || brokerZero) {
        check.sellQuantity = null;
        check.pageHeldBlocked = true;
        check.reason = `The Schwab API cannot read the position and the web page shows ${check.pagePosition} shares, but ${soldSince ? 'this program just sold this symbol and the API has not confirmed the change (the web page may still show the old number)' : 'the API last read 0 shares and this program has not bought since'}; to avoid selling twice / going short it does not sell yet, and sells the actual position as soon as the API recovers`;
        if (side === 'sell' && op !== 'state' && now() - pageHeldWarnedAt >= PAGE_HELD_WARN_MS) {
          pageHeldWarnedAt = now();
          log({ event: 'warning', code: 'PAGE_HELD_UNCONFIRMED', direct: true, symbol, message: check.reason });
        }
      }
    }
    const apiHeld = check.verificationStatus === 'api-held';
    if (apiHeld && side === 'sell' && check.sellQuantity && lastBroker && (ownSellAt >= lastBroker.observedAt - API_LAG_MS ||
        (ownSellAt > -Infinity && apiAtOwnSell !== null && check.brokerPosition === apiAtOwnSell))) {
      check.sellQuantity = null;
      check.reason = `The web positions table has no row for this symbol and the Schwab API reads ${check.brokerPosition} shares, but this program just sold it (the API may lag); to avoid selling twice / going short it does not sell yet and sells later from a fresh API reading`;
    }

    if (side === 'sell' && !check.flat && (check.sellQuantity === null || check.verificationStatus === 'conflict')) {
      if (now() - warnedAt >= 600000) {
        warnedAt = now();
        log({ event: 'warning', code: 'PAGE', direct: true, symbol, message: check.reason +
          (check.sellQuantity ? `; selling ${check.sellQuantity} shares first, the rest sells automatically once web page and API agree` : '') });
      }
    }
    const state = { ...raw, ...check };

    const conflictBuy = check.verificationStatus === 'conflict' && [check.pagePosition, check.brokerPosition].every(n => n === null || (Number.isSafeInteger(n) && n >= 0));
    if (side === 'buy' && ((state.positionQuantity === null && check.brokerPosition === null) || conflictBuy)) Object.assign(state,{positionQuantity:0,positionAssumed:true});
    if (op === 'state') return state;
    if (side === 'buy') {
      if ((check.verificationStatus === 'conflict' && !state.positionAssumed) || !Number.isSafeInteger(state.positionQuantity) || state.positionQuantity < 0) throw Error('position unreadable');
      if (op === 'send') ownBuyAt = now();

      const pageBase = Number.isSafeInteger(raw.positionQuantity) ? raw.positionQuantity : 0;
      const result = await page(op, side, { ...controls, basePosition: pageBase, verifiedFlatAt: check.flat ? now() : null,
        unknownBuyAt: state.positionAssumed || raw.positionQuantity === null || raw.positionQuantity === undefined ? now() : null });
      if (op === 'send') lastBroker = null;
      return op === 'send' ? {...result, route:'web',positionCheck:check} : result;
    }

    if (!check.sellQuantity || controls.quantity !== check.sellQuantity ||
        (apiHeld ? (controls.pagePosition ?? null) !== null : (controls.pagePosition ?? controls.quantity) !== check.pagePosition))
      throw Error(check.reason);
    if (op === 'send' && controls.beforeSend) controls.trailingValidUntil = await controls.beforeSend();

    const result = await page(op, side, { ...controls, pagePosition: check.pagePosition, ...(apiHeld ? { apiHeld: true } : {}) }).catch(error => {
      if (op === 'send' && error.message?.includes('TRAILING_WINDOW_EXPIRED_NOT_SENT')) error.notPlaced=true;
      if (op === 'send' && error?.notPlaced !== true) { lastBroker = null; markOwnSell(); }
      throw error;
    });
    if (op === 'send') { lastBroker = null; markOwnSell(); }
    if (op === 'send' && check.verificationStatus === 'conflict') {
      log({ event: 'warning', code: 'PAGE', direct: true, symbol,
        key: `partial-sell-${result?.sendButtonCalledAt ?? now()}-${++partialSequence}`,
        message: `Sent a sell for the smaller number, ${controls.quantity} shares (web ${check.pagePosition}, API ${check.brokerPosition}), at least ${Math.max(check.pagePosition, check.brokerPosition) - controls.quantity} shares remain and sell automatically once web page and API agree; the fill is pending verification` });
    }
    return op === 'send' ? { ...result, route: 'web', positionCheck: check } : result;
  };
  let preferred = loadRoute(file);
  let downUntil = -Infinity, problem = null;
  let prepared = 'web', sent = 'web';
  const usable = () => Boolean(api) && preferred === 'auto' && now() >= downUntil && api.open();
  const pick = () => (usable() ? 'api' : 'web');
  const down = (error, step) => {
    if (error.noCool) { log({ event: 'orderRoute', symbol, route: 'web', step, message: `This order goes through the web page instead (${error.message})` }); return; }
    downUntil = now() + COOL_MS;
    problem = error.message;
    log({ event: 'orderRoute', symbol, route: 'web', fallback: true, step, message: `This step did not go through on the Schwab API (${error.message}); using the web page instead, the API is tried again after 3 minutes` });
  };

  const FIXED_WEB = 'The web channel (overnight session, or API temporarily unavailable) does not support fixed-price Max: no order was placed, and it does not fall back to the web page';
  const isFixed = controls => controls?.fixedLimit !== undefined && controls?.fixedLimit !== null;
  const transport = async (op, side, controls) => {
    if (isFixed(controls) && ['prepare', 'review', 'send'].includes(op)) {
      if (op === 'prepare') {
        prepared = 'web';
        if (pick() !== 'api') throw Object.assign(Error(FIXED_WEB), { fixedRoute: true });
        prepared = 'api';
        try { return await api.prepare(side, controls); }
        catch (error) { down(error, 'prepare'); prepared = 'web'; throw error; }
      }
      if (prepared !== 'api') throw Object.assign(Error(FIXED_WEB), { fixedRoute: true, ...(op === 'send' ? { notPlaced: true } : {}) });
      if (op === 'review') {
        try { return await api.review(side, controls); }
        catch (error) { down(error, 'review'); prepared = 'web'; throw error; }
      }
      sent = 'api';
      ownBuyAt = now();
      try { return await api.send(side, controls); }
      catch (error) { if (error.notPlaced) { down(error, 'send'); prepared = 'web'; sent = 'web'; } throw error; }
    }
    if (op === 'orderStatus') {

      if (sent !== 'api' || typeof api?.orderStatus !== 'function') throw Error('This order was not sent through the API; its status cannot be read');
      return api.orderStatus(side, controls);
    }
    if (op === 'brokerPosition') return api?.positionFresh?.();
    if (op === 'cancelKnownOrder') return api?.cancelKnownOrder?.(controls.orderId);
    if (op === 'inspectSell') return inspectSell ? inspectSell({...controls,side}) : null;
    if (op === 'verifySell' || op === 'verifyFill') return verifySell ? verifySell({...controls,side}) : null;
    if (op === 'prepare') {
      prepared = pick();
      if (prepared === 'api') {
        try { return await api.prepare(side, controls); }
        catch (error) { down(error, 'prepare'); prepared = 'web'; }
      }
      return web(op, side, controls);
    }
    if (op === 'review') {
      if (prepared === 'api') {
        try { return await api.review(side, controls); }
        catch (error) { down(error, 'review'); prepared = 'web'; return web('prepare', side, controls).then(() => web('review', side, controls)); }
      }
      return web(op, side, controls);
    }
    if (op === 'send') {
      if (prepared === 'api') {
        sent = 'api';
        const ownSellBefore = ownSellAt;
        if (side === 'sell') ownSellAt = now(); else ownBuyAt = now();
        try { return await api.send(side, controls); }
        catch (error) {
          if (error.notPlaced) ownSellAt = ownSellBefore;

          if (error.notPlaced) { down(error, 'send'); prepared = 'web'; sent = 'web'; }
          throw error;
        }
      }
      sent = 'web';
      return web(op, side, controls);
    }
    if (op === 'rejected' || op === 'cancel') return sent === 'api' ? api[op](side, controls) : web(op, side, controls);
    if (op === 'state' && controls?.web === true) return web(op, side, controls);
    if (op === 'state') {

      const onApi = sent === 'api' && prepared === 'api';
      if ((onApi && !controls?.beforeOrder) || pick() === 'api') {
        try { return await api.state(side, controls); }
        catch (error) { if (!onApi) down(error, 'state'); }
      }
      return web(op, side, controls);
    }
    return web(op, side, controls);
  };
  return {
    transport,
    recoverSend: Boolean(api?.positionFresh && inspectSell),
    pick,
    preferred: () => preferred,
    problem: () => (now() < downUntil ? problem : null),
    set(route) {
      if (!ROUTES.includes(route)) throw Error('invalid order route');
      preferred = route;
      saveRoute(route, file);
      return route;
    },
    list: ROUTES,
    setGate(fn) { gate = fn; },
    assessPosition,
  };
}

module.exports = { createOrderRoute, ROUTES, loadRoute, POSITION_BUDGET_MS, classifyPositionError };
