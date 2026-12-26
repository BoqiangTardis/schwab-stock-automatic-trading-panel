'use strict';
const buy = require('./buy-one.cjs');
const stop = require('./stop-one.cjs');
const breakout = require('./breakout-one.cjs');
const { setTimeout: sleep } = require('node:timers/promises');
const { AsyncLocalStorage } = require('node:async_hooks');
async function close(io) {
  await io.prepare('sell');
  if (!io.active()) throw Error('close intent expired or disconnected');
  await io.filled('sell', await io.send('sell'));
  return 'done';
}
const MAX_QUOTE_AGE = 30000;
const MAX_SAMPLE_GAP = 120000;
const STALE_FEED = 5 * 60000;
const SEND_WINDOW = 20000;
const SEND_ATTEMPTS = 3;
const CHASE_ROUNDS = 10;

const STOP_REJECT_RESENDS = 3;
const STOP_REJECT_GAP_MS = 5000;
const VERIFY_LIMIT_MS = 600000;
const TERMINAL = ['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED'];
const NO_BARS = Symbol('noBars');

const { fixedPrice, samePrice } = require('./max-quantity.cjs');
const FIXED_WAIT_MS = 30000;
const FIXED_FUNDS_FRESH = 10000;
const FIXED_VERIFY_MS = 10000;
const FIXED_WEB = 'The web channel (overnight session, or API temporarily unavailable) does not support fixed-price Max: no order was placed, and it does not fall back to the web page';
const FIXED_TERMINAL = ['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED', 'REPLACED'];
const ACTIONS = new Map([['buy-one', buy], ['stop-one', stop], ['breakout-one', breakout], ['close-all', close],
  ['trailing-stop', io => require('./trailing-stop.cjs')(io)], ['lower-low', io => require('./lower-low.cjs')(io)]]);
const watchers = new Set(['stop-one', 'breakout-one', 'lower-low', 'trailing-stop']);
const stops = ['stop-one', 'lower-low', 'trailing-stop'];

const easternClock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function regularSession(t) {
  const parts = Object.fromEntries(easternClock.formatToParts(t).map(({ type, value }) => [type, value]));
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  return !['Sat', 'Sun'].includes(parts.weekday) && minutes >= 9 * 60 + 30 && minutes < 15 * 60 + 59;
}
const isBuy = a => a === 'buy-one' || a === 'breakout-one';
const needsThreshold = a => a === 'breakout-one' || a === 'stop-one';
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
const positive = n => Number.isFinite(n) && n > 0;
const whole = n => Number.isSafeInteger(n) && n > 0;
const plain = o => o !== null && typeof o === 'object' && !Array.isArray(o);
const fields = (o, allowed) => Object.keys(o).every(k => allowed.includes(k));

const stopsForTrailing = a => ['stop-one','lower-low','trailing-stop'].includes(a);
function validateIntent(intent, symbol, mode, now, sessionEnd) {
  const expiry = t => Number.isSafeInteger(t) && t > now && t <= sessionEnd;
  if (!plain(intent) || !fields(intent, ['id','action','mode','symbol','expiresAt','threshold','stopAfter','limit','quantity','flatOnly','minutes','buffer','max','percent','trailing','lowerRef','positionUnverified']) ||
      !validId(intent.id) || !ACTIONS.has(intent.action) || intent.symbol !== symbol) throw Error('invalid intent or pinned symbol mismatch');
  if (Object.hasOwn(intent,'percent') && intent.action !== 'trailing-stop') throw Error('percent only allowed for trailing stop');
  if (intent.action === 'trailing-stop' || Object.hasOwn(intent, 'percent')) require('./trailing-close.cjs').validatePercent(intent.percent);
  if (intent.trailing && (!stopsForTrailing(intent.action) || intent.trailing.percent !== (intent.percent ?? intent.trailing.percent))) throw Error('invalid trailing state');
  if (intent.trailing) {
    require('./trailing-close.cjs').validatePercent(intent.trailing.percent);
    if(!Number.isSafeInteger(intent.trailing.armedAt) || intent.trailing.armedAt>now || !(intent.trailing.high===null || positive(intent.trailing.high)) || !(intent.trailing.lastStart===null || Number.isSafeInteger(intent.trailing.lastStart))) throw Error('invalid trailing restore state');
  }
  if (Object.hasOwn(intent, 'lowerRef') && (intent.action !== 'lower-low' || !require('./lower-low.cjs').validRef(intent.lowerRef, now))) throw Error('invalid lower-low restore state');
  if (!expiry(intent.expiresAt)) throw Error('expired intent or invalid expiresAt');
  const intentMode = Object.hasOwn(intent, 'mode') ? intent.mode : 'shadow';
  if (!['shadow', 'live'].includes(intentMode) || (intentMode === 'live' && mode !== 'live')) throw Error('live not authorized');

  const validThreshold = (a, o) => needsThreshold(a) ? positive(o.threshold) : !Object.hasOwn(o, 'threshold') || (['lower-low','trailing-stop'].includes(a) && positive(o.threshold));
  if (!validThreshold(intent.action, intent)) throw Error('invalid threshold');

  const validMinutes = (a, o) => !Object.hasOwn(o, 'minutes') || (a === 'lower-low' && [3, 5].includes(o.minutes));
  if (!validMinutes(intent.action, intent)) throw Error('invalid minutes');

  const validBuffer = (a, o) => !Object.hasOwn(o, 'buffer') || (a === 'lower-low' && ['atr', 'none'].includes(o.buffer));
  if (!validBuffer(intent.action, intent)) throw Error('invalid buffer');

  if (Object.hasOwn(intent, 'positionUnverified') && (!stops.includes(intent.action) || intent.positionUnverified !== true)) throw Error('invalid positionUnverified');
  const exactSwing = intent.action === 'lower-low';
  if (Object.hasOwn(intent, 'quantity') && (!(isBuy(intent.action) || exactSwing) || !whole(intent.quantity))) throw Error('invalid quantity');

  if (Object.hasOwn(intent, 'max') && (intent.action !== 'buy-one' || intent.max !== true || !whole(intent.quantity))) throw Error('invalid max');

  if (intent.max === true) { try { fixedPrice(intent.limit); } catch (error) { throw Error(`invalid max: ${error.message}`); } }

  const validLimit = limit => limit === undefined || positive(limit);
  if (!validLimit(intent.limit)) throw Error('invalid limit');
  if (Object.hasOwn(intent, 'flatOnly') && (intent.action !== 'buy-one' || typeof intent.flatOnly !== 'boolean')) throw Error('invalid flatOnly');
  const chain = intent.stopAfter, chainAction = chain?.action ?? 'stop-one';
  if ((intent.flatOnly === true || Object.hasOwn(intent, 'stopAfter')) && (!isBuy(intent.action) || !plain(chain) || !['stop-one', 'lower-low'].includes(chainAction) ||
      !fields(chain, ['id','threshold','expiresAt','limit','action','minutes','buffer']) || !validId(chain.id) || chain.id.toLowerCase() === intent.id.toLowerCase() ||
      !expiry(chain.expiresAt) || !validThreshold(chainAction, chain) || !validMinutes(chainAction, chain) || !validBuffer(chainAction, chain) || !validLimit(chain.limit))) throw Error('invalid preauthorized stop');
  return { ...intent, mode: intentMode, stopAfter: chain && { ...chain, action: chainAction } };
}

async function createResident({ symbol, mode = 'shadow', transport, quote, bars, repairBars, repairHint, repairChart, barSource, orderRoute, maxBuy, log = () => {},
  journal, now = Date.now, pause = sleep, sessionEnd = Infinity, connected = () => true, isRegularSession = regularSession, chaseAfter = 0,
  checkLimitMs = 20_000, checkYieldMs = 2_000, settleLimitMs = 20_000, pageChangeLimitMs = 45_000, pageConfirmEveryMs = 2_000, pageVerifyAfterMs = 120_000 }) {
  if (typeof symbol !== 'string' || !/^[A-Z]{1,5}$/.test(symbol) || !['shadow', 'live'].includes(mode) ||
      (mode === 'live' && (typeof journal !== 'function' || !Number.isSafeInteger(sessionEnd)))) throw Error('invalid resident configuration');

  const direct = transport;
  const certain = message => (/wrong tab\/symbol/.test(message) ? 'restore' : /narrow layout/.test(message) ? 'widen' : /account identity mismatch/.test(message) ? 'reselect' : null);

  const repairFor = message => certain(message) ?? (/positions unavailable or filtered|unverified order book/.test(message) ? 'tidy' : /working orders hidden/.test(message) ? 'showWorking' : null);
  const repairText = {
    restore: `The trading page is not on ${symbol}; switching back`,
    reselect: 'The trading page was switched to another account; switching back to the executor\'s bound account',
    widen: 'The trading page was squeezed into a narrow view (browser sidebar open or window narrowed); widening it temporarily before continuing',
    tidy: 'The positions table or order book on the trading page is unreadable; restoring the right sidebar and filters',
  };

  let checking = null, giveWay = null, giveWayStop = null, staleSteps = 0, shuttingDown = false;

  let unsettledSteps = 0, pageBusy = null, entering = 0;
  const READ_ONLY_KINDS = { restore: `The trading page is not on ${symbol}`, reselect: 'The trading page was switched to another account', widen: 'The trading page was squeezed into a narrow view', tidy: 'The positions table or order book on the trading page is unreadable', showWorking: 'The order book is not on the open-orders tab' };
  const repaired = async (op, side, controls, call = direct) => {
    const tried = new Set();
    for (;;) {
      try { return await call(op, side, controls); }
      catch (error) {
        const kind = op === 'send' || error.halted ? null : repairFor(error.message);
        if (!kind || tried.has(kind)) throw error;
        tried.add(kind);
        if (repairText[kind]) log({ event: 'restore', symbol, kind, message: repairText[kind] });
        await call(kind, side);

        for (let tries = kind === 'tidy' ? 10 : kind === 'showWorking' ? 3 : 20; tries > 0 && connected(); tries--) {
          try {
            const ready = await call('state', side, { web: true });
            if (op === 'state') return ready;
            break;
          } catch (again) {
            if (again.halted) throw again;

            const next = certain(again.message) ?? (repairFor(again.message) === 'showWorking' ? 'showWorking' : null);
            if (next && next !== kind) break;
            if (repairFor(again.message) === 'tidy') await call('tidy', side).catch(tidyError => { if (tidyError.halted) throw tidyError; });
          }
          await pause(300);
        }
      }
    }
  };
  transport = async (op, side, controls) => {
    if (checking) checking.stop(checking.readOnly ? 'A trade needs the trading page, so this check gave way (incomplete; this check only reads the page and did not touch it)'
      : 'A trade needs the trading page, so this check gave way (incomplete; the page adjustment it already sent cannot be recalled and may only finish during the order; the order re-reads the page itself)');
    if (giveWay) {
      await giveWay;
      if (shuttingDown) throw Error('resident transport unavailable or action superseded');
    }

    if (!routeGated) await webGate();
    return repaired(op, side, controls);
  };

  const pageScope = new AsyncLocalStorage();
  const webGate = async () => {
    if (!pageBusy || pageScope.getStore() === true) return;
    const busy = pageBusy;
    let timer;
    const released = await Promise.race([busy.released.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), settleLimitMs); })]);
    clearTimeout(timer);
    if (shuttingDown) throw Error('resident transport unavailable or action superseded');
    if (!released) throw Error(`Trading page: ${busy.label}${busy.uncertain ? ' was sent but is not confirmed complete (the browser may navigate late)' : ' is not finished'}, waited ${Math.round(settleLimitMs / 1000)} s: this web-page step was not done`);
    if (!busy.ok) throw Error(`Trading page: ${busy.label} did not pass the check afterwards; this web-page step was not done`);
  };
  const routeGated = typeof orderRoute?.setGate === 'function';
  if (routeGated) orderRoute.setGate(webGate);

  const onApi = () => { try { return orderRoute?.pick?.() === 'api'; } catch { return false; } };

  const unsettled = () => (pageBusy?.uncertain ? `Trading page: ${pageBusy.label} was sent but is not confirmed complete (${pageBusy.uncertain}); the browser may navigate late`
    : pageBusy ? `Trading page is busy: ${pageBusy.label}` : checking && !checking.readOnly ? 'The trading page check has not finished'
    : unsettledSteps > 0 ? 'An action sent to the trading page by the last check or reload has not returned' : null);

  const settle = async () => {
    if (!unsettled()) return null;
    if (checking && !checking.readOnly) checking.stop('A trade needs the trading page, so this check gave way (incomplete; the page adjustment it already sent cannot be recalled; the new command continues after it returns)');
    const from = Date.now();
    while (unsettled() && !shuttingDown) {
      if (Date.now() - from >= settleLimitMs)
        return `${unsettled()}, waited ${Math.round(settleLimitMs / 1000)} s and it is still not ready: this command was not executed (no order placed, nothing armed); check the trading page, then send it again`;
      await sleep(25);
    }
    return null;
  };

  await transport('state', 'buy').catch(() => {});

  let closed = false, running, addon, handoff = false, needsReconciliation = false;

  let lockSeenAt = null, unlocking = null, unresolvedOrder = null, stableUnknownAt = null, stablePosition, ambiguousAt = null, ambiguousWarned = false, ambiguousCandidates = []; 
  let lastAmbiguityWarningAt = null;
  const retainAmbiguity = recovered => {
    if ((recovered?.order?.orderId && !recovered.order.ambiguous) || (recovered?.kind === 'filled' && recovered.byPosition)) { ambiguousAt=null; lastAmbiguityWarningAt=null; ambiguousCandidates=[]; ambiguousWarned=false; return; }
    if (!recovered?.order?.ambiguous) return;
    ambiguousAt ??= now();
    ambiguousCandidates = recovered.order.candidates ?? ambiguousCandidates;
    ambiguousWarned = false; stableUnknownAt = null;
  };

  const allTerminal = candidates => Array.isArray(candidates) && candidates.length > 0 && candidates.every(c => TERMINAL.includes(c?.status));

  const lookup = (op, pending) => {
    const { side, quantity, since, limit, orderId } = pending;
    return transport(op, side, {quantity, since, limit, orderId, deadline: now()+2000});
  };
  const inspect = async pending => {
    const order = await lookup('inspectSell', pending);
    if (order?.orderId && !order.ambiguous) {

      if (pending.open && pending.openId && String(pending.openId) !== String(order.orderId)) return null;
      pending.open = !TERMINAL.includes(order.status);
      if (pending.open) pending.openId = order.orderId;
    }
    return pending.open && order?.missing ? null : order;
  };
  const canReconcile = () => needsReconciliation && !closed && connected() && !addon && !handoff &&
    (!running || running.recovering || (stops.includes(running.action) && running.id !== unresolvedOrder?.id));
  const tryUnlock = async () => {
    if (!canReconcile() || checking) return false;
    lockSeenAt ??= now();
    if (now() - lockSeenAt < 30000) return false;
    try {
      const a = await transport('state', 'sell');
      await pause(3000);
      const b = await transport('state', 'sell');
      if (!canReconcile() || a.working !== 0 || b.working !== 0) {stableUnknownAt=null;return false;}
      const pending = unresolvedOrder;
      const terminal = pending ? await inspect(pending).catch(()=>null) : null;
      if (pending?.open && !terminal?.ambiguous) { stableUnknownAt = null; return false; }
      if (terminal?.ambiguous && Array.isArray(terminal.candidates)) ambiguousCandidates = terminal.candidates;
      const ambiguous = Boolean(terminal?.ambiguous || (ambiguousAt !== null && !terminal?.orderId));
      const settledAmbiguity = ambiguous && allTerminal(terminal?.ambiguous ? terminal.candidates : ambiguousCandidates);
      if (ambiguous && !settledAmbiguity) {
        stableUnknownAt = null; ambiguousAt ??= now();
        return false;
      }
      if (!ambiguous) { ambiguousAt=null;lastAmbiguityWarningAt=null;ambiguousWarned=false;ambiguousCandidates=[]; }
      const ended = !ambiguous && terminal && !terminal.ambiguous && TERMINAL.includes(terminal.status);
      const same = a.positionQuantity === b.positionQuantity && a.verificationStatus !== 'conflict' && b.verificationStatus !== 'conflict';
      if (!same) stableUnknownAt=null;
      if (!ended) {
        if (!same) return false;
        if (stablePosition !== b.positionQuantity) { stableUnknownAt=null; stablePosition=b.positionQuantity; }
        stableUnknownAt ??= now();
        if (now()-stableUnknownAt < 180000) return false;
      }
      const flat = b.verificationStatus === 'verified-flat' || (b.source === 'api' && b.positionQuantity === 0);
      let filled = 0, fillId = terminal?.orderId ?? pending?.orderId;
      if (pending) {
        const partial = Number(terminal?.order?.filledQuantity ?? NaN);
        if (ended && pending.side === 'buy' && whole(partial) && partial < pending.quantity &&
            pending.base !== null && same && b.positionQuantity === pending.base + partial) filled = partial;
        else if ((pending.expected !== null && b.positionQuantity === pending.expected) || terminal?.filled || (pending.side === 'sell' && flat)) {
          const fill = await lookup('verifyFill', pending).catch(()=>null);
          if (fill?.orderId) { filled = pending.quantity; fillId = fill.orderId; }
          else if (terminal?.filled && pending.base !== null && same && b.positionQuantity === pending.expected) filled = pending.quantity;
        }
        if (!canReconcile() || pending !== unresolvedOrder) return false;

        if (pending.resume && !filled && !(ended && partial === 0 && same && pending.base !== null && b.positionQuantity === pending.base)) return false;

        if (pending.side === 'sell' && ended && (whole(partial) || terminal.status === 'FILLED')) {
          const sold = terminal.filled ? pending.quantity : partial;
          if (!whole(sold) || sold > pending.quantity) return false;
          if (!flat && !(same && whole(pending.base) && b.positionQuantity === pending.base - sold &&
              (b.source === 'api' || b.brokerPosition === b.positionQuantity))) return false;
          filled = sold;
        } else if (pending.side === 'sell' && filled && !flat) return false;
        if (filled && (!running?.recovering || flat)) log({event:'fillVerified',id:pending.id,action:pending.action,side:pending.side,symbol,mode,
          quantity:filled,orderId:fillId, ...(filled < pending.quantity || (pending.side === 'sell' && !flat) ? {partial:true,ordered:pending.quantity} : {}), evidence:'late correlated API order'});
        if (pending.action === 'close-all' && flat && running) { running.superseded = true; running.controller.abort(); }
      }
      if (running?.recovering) running.recoveryFlat = flat;
      unresolvedOrder = null; stableUnknownAt = null; stablePosition = undefined;
      needsReconciliation = false; lockSeenAt = null;
      const basis = settledAmbiguity ? `the candidate orders are not unique but all are final (${ambiguousCandidates.map(c => `${c.orderId} ${c.status}`).join(', ')}); no open orders and the position has been consistent for over 3 minutes`
        : ended ? `API order final status ${terminal.status}` : Number.isSafeInteger(b.positionQuantity) ? 'position consistent for over 3 minutes' : 'no open orders and the position unknown for over 3 minutes; unlocked under the recovery policy, flat not confirmed';
      if (settledAmbiguity) { ambiguousAt=null;lastAmbiguityWarningAt=null;ambiguousWarned=false;ambiguousCandidates=[]; }
      const resume = filled && pending?.resume;
      if (resume) resume(filled);
      const settled = ended && !resume && !running?.recovering && (filled || Number(terminal.order?.filledQuantity ?? NaN) === 0);
      log({ event: 'reconciled', id:pending?.id, ...(settled ? {settled:true} : {}), symbol, positionQuantity: b.positionQuantity, basis, message: `Auto-reconcile: ${symbol} has no open orders, position ${b.positionQuantity ?? 'unknown'} shares, unlocked (${basis})` });
      return true;
    } catch { return false; }
  };
  const unlock = async () => {

    if (ambiguousAt !== null && !closed && now() - (lastAmbiguityWarningAt ?? ambiguousAt) >= 180000) {
      lastAmbiguityWarningAt = now();
      log({event:'warning',code:'PAGE',direct:true,symbol,message:`${symbol} order candidates are not unique; locked for ${Math.floor((now()-ambiguousAt)/1000)} s, a manual check is needed; candidate orders: ${JSON.stringify(ambiguousCandidates)}`});
    }

    if (!unlocking) unlocking = tryUnlock().finally(() => { unlocking = null; });
    return unlocking;
  };

  const SEEN_LIMIT = 10000;
  const seen = new Set();

  let maxBusy = false;

  const repairIds = new Set();

  async function execute(intent, receivedAt, task, parentId, chainedQuantity, fixedContext) {
    const { id, action, mode, expiresAt, limit } = intent, live = mode === 'live';

    const fixed = fixedContext ? Object.freeze({ limit: fixedContext.limit }) : null;
    let fixedFundsAt = fixedContext?.fundsAt ?? -Infinity, fixedQuantity = fixedContext?.quantity ?? Infinity;
    const side = isBuy(action) ? 'buy' : 'sell';
    task.action = action;
    task.triggered = false;
    task.resting = false;
    task.unfilled = false;
    Object.assign(task, { id, threshold: intent.threshold ?? null, reference: intent.lowerRef?.stop ?? null, trailing: intent.trailing ?? (intent.action === 'trailing-stop' ? {percent:intent.percent,armedAt:now(),high:null,lastStart:null} : null), quantity: isBuy(action) ? intent.quantity ?? 1 : null,
      minutes: action === 'lower-low' ? intent.minutes ?? 3 : null, buffer: action === 'lower-low' ? intent.buffer ?? 'atr' : null,
      positionUnverified: side === 'sell' && intent.positionUnverified === true, waitingBars: undefined, flatStandby: undefined, noBarsNote: undefined });

    const emit = (event, extra = {}) => log({ event, id, parentId, action: task.action, symbol, mode, side, ...extra });
    const abort = task.controller.signal;
    let latest, sampleAt, continuousSample, quantity, basePosition = 0, quoteWarnedAt = -Infinity;
    let positionReadAt = -Infinity, webChaseRounds = 0, webPendingWarnedAt = -Infinity, partialNoted = false;
    let brokerRejected = false;

    const active = () => !abort.aborted && connected() && now() < expiresAt;
    const ageOK = t => Number.isSafeInteger(t) && now() - t >= 0 && now() - t <= MAX_QUOTE_AGE;
    const verifyTime = tradeTime => {
      if (abort.aborted || !connected()) throw Error('resident transport unavailable or action superseded');
      if (!active()) throw Error('expired intent');
      if (tradeTime !== null && !ageOK(tradeTime)) throw Error('tradeTime stale before send');
    };
    let unknownPositionAt = null, unknownPositionTimer = null, unknownPositionWarned = false;
    const warnUnknownPosition = () => {
      if (unknownPositionAt === null || unknownPositionWarned || !active()) return;
      unknownPositionWarned = true;
      task.blockedReason = `${symbol} stop triggered but the position is unreadable; no sell order was sent, manual action is needed; the backend keeps re-reading`;
      emit('warning',{code:'POSITION_UNKNOWN_STOP',direct:true,message:task.blockedReason});
    };
    const guard = (s, expectedQuantity) => {

      if (side === 'sell' && stops.includes(action)) {
        if (!Number.isSafeInteger(s.positionQuantity) || s.verificationStatus === 'unknown') {
          if (unknownPositionAt === null) { unknownPositionAt=now(); unknownPositionTimer=setTimeout(warnUnknownPosition,180000);unknownPositionTimer.unref?.(); }
          if (now()-unknownPositionAt >= 180000) warnUnknownPosition();
        } else if (unknownPositionAt !== null) {
          clearTimeout(unknownPositionTimer);unknownPositionAt=null;unknownPositionWarned=false;task.blockedReason=null;
          throw Object.assign(Error('position recovered; recheck stop condition'),{recheckStop:true});
        }
      }

      if (s?.working !== 0) throw Error('working orders or account history unverified');

      if (side === 'sell' && live && apiFlat(s)) throw noPosition();
      if (s?.verificationStatus && !s.sellQuantity && side === 'sell') { if (!unknownPositionWarned) task.blockedReason = s.reason ?? 'position unknown'; throw Error(task.blockedReason); }
      const position = (!live && chainedQuantity !== undefined) ? chainedQuantity : s.positionQuantity;

      const expected = expectedQuantity ?? (live ? undefined : chainedQuantity) ?? intent.quantity;
      if (side === 'buy') {
        if (s.positionAssumed && intent.flatOnly === true) throw Error('position unreadable');
        if (s.positionAssumed) { task.positionAssumed = true; emit('warning',{code:'POSITION_ASSUMED',message:'The position is temporarily unreadable (or web page and API do not match); executing a plain buy from a zero-share baseline; the fill must be verified with API orders'}); }

        if ((s.verificationStatus === 'conflict' && !s.positionAssumed) || !Number.isSafeInteger(position)) throw Error('position unreadable');
        if (position < 0) throw Error('short position prevents buy');
        if (intent.flatOnly === true && position !== 0) throw Error('position does not permit a buy');
        basePosition = position;
        return intent.quantity ?? 1;
      }
      if (!whole(position) || (expected !== undefined && position !== expected))
        throw Error('no long position to sell, or it differs from the authorized quantity');
      return s.sellQuantity ?? position;
    };
    const nap = ms => pause(ms, undefined, {signal: abort});

    const apiFlat = s => s?.verificationStatus === 'verified-flat' || (s?.source === 'api' && s.positionQuantity === 0);
    const noPosition = () => Object.assign(Error(`${symbol} has no position (the Schwab API confirms 0 shares): no sell order was sent, ${stops.includes(action) ? 'this stop' : 'Sell all'} ends here`), { noPosition: true });

    const sellable = s => s?.sellQuantity ?? (s?.source === 'api' && whole(s.positionQuantity) ? s.positionQuantity : null);

    const standby = () => { task.flatStandby = true; task.blockedReason = null; };

    const brokerQuantity = async () => {
      const timer = new AbortController();
      try {
        const b = await Promise.race([transport('brokerPosition', side), sleep(3000, null, { signal: timer.signal }).catch(() => null)]);
        return b && Number.isSafeInteger(b.positionQuantity) && Number.isFinite(b.observedAt) && now() >= b.observedAt && now() - b.observedAt <= 5000 ? b.positionQuantity : null;
      } catch { return null; } finally { timer.abort(); }
    };

    const recheckNoPosition = async (error, s) => {
      if (!(side === 'sell' && live && /no long position|differs from the authorized/.test(error?.message ?? ''))) return error;
      const held = await brokerQuantity();
      if (held === 0) return noPosition();
      return Object.assign(Error(`The position read from the trading page (${s?.positionQuantity ?? 'unknown'} shares) does not match what is to be sold; the Schwab API ${held === null ? 'cannot be read now' : `reads ${held} shares`}: re-reading before selling`), { apiHeld: held });
    };

    let pageWaitNoted = false;
    const pageWaitNeeded = () => Boolean(live && stops.includes(action) && pageBusy && !onApi());

    const waitForPage = async () => {
      if (!pageWaitNoted) { pageWaitNoted = true; emit('waiting', { message: `The stop triggered while the trading page is busy (${pageBusy.label}): selling once it finishes (not abandoned because of the 20 s gate limit)` }); }
      const waitFrom = now();
      while (pageBusy && !shuttingDown && active()) {
        try { await Promise.race([pageBusy.released, nap(1000)]); } catch { break; }
      }
      pageWaitNoted = false;
      if (!active()) throw Error('expired or disconnected while waiting for the page');
      if (now() - waitFrom <= SEND_WINDOW) return;
      throw Object.assign(Error('The trading page just finished a page change; re-evaluating the stop at the latest price'), { notSent: true });
    };

    const stillBelow = async () => {
      const level = timing?.trigger === 'lower-low' ? timing.referenceLow : timing?.trigger ? timing.threshold : task.threshold;
      if (!positive(level)) return null;
      try {
        const q = await quote(abort);
        return Number.isSafeInteger(q?.t) && now() - q.t >= 0 && now() - q.t <= MAX_QUOTE_AGE && positive(q.price) ? q.price < level : null;
      } catch { return null; }
    };

    const armingRead = async () => {
      const end = Math.min(now() + 60000, expiresAt);
      for (;;) {
        try { return await transport('state', side, { beforeOrder: true }); }
        catch (error) {
          if (abort.aborted || !connected() || now() >= end) throw error;
          if (stops.includes(action) && orderRoute?.pick() === 'web')
            return { verificationStatus: 'unknown', sellQuantity: null, reason: `Position pending verification: ${error.message}` };
          await nap(2000);
        }
      }
    };
    let sendInFlight = false, timing, announced = false, retryWarnedAt = -Infinity;

    const notSentStop = error => {
      if (!stops.includes(action) || sendInFlight || needsReconciliation || abort.aborted || !connected() || !active() || error.noPosition ||
          (/no long position|differs from the authorized|rejected the order/.test(error.message) && !error.retryable)) return null;
      task.triggered = false;
      if (now() - retryWarnedAt >= 60000) {
        retryWarnedAt = now();
        emit('warning', { code: 'STOP_RETRY', message: error.rearmNote ?? `The stop triggered but the sell order was not sent (${error.message.split(' (on the page')[0]}): retrying continuously; if the price recovers above the stop it holds off selling and keeps watching` });
      }

      announced = false;
      emit('rearmed', { message: 'The stop sell order was not sent; the rule is back to watching' });
      const again = Error(error.message);
      again.notSent = true;
      return again;
    };

    const recoverStop = async error => {
      if (stops.includes(action) && sendInFlight && needsReconciliation && active()) {
        task.recovering = true;
        task.blockedReason = 'The sell order is pending verification; the original stop resumes automatically once it is resolved';
        try {
          while (active() && needsReconciliation) { await unlock(); if (needsReconciliation) await nap(2000); }
        } finally { task.recovering = false; }
        if (!needsReconciliation && active()) {
          sendInFlight = false;
          task.blockedReason = null;
          if (task.recoveryFlat) return null;
          error = Object.assign(Error('The original sell order is resolved; the original stop resumes at the latest quote'), { retryable: true });
        }
      }
      return notSentStop(error) ?? error;
    };
    const steps = {
      active, now, symbol, maxQuoteAge: MAX_QUOTE_AGE,
      log: () => {},
      pause: async () => {
        if (stops.includes(action) && (task.blockedReason || task.flatStandby) && now() - positionReadAt >= 2000) {
          positionReadAt = now();
          const checked = await transport('state', side, { beforeOrder: true }).catch(() => null);
          if (sellable(checked)) { task.blockedReason = null; task.flatStandby = undefined; }
          else if (checked && apiFlat(checked)) { if (!unknownPositionWarned) standby(); }
          else if (checked?.reason && !unknownPositionWarned) { task.blockedReason = checked.reason; task.flatStandby = undefined; }
        }
        return nap(Math.max(0, Math.min(750, expiresAt - now())));
      },
      bars: bars && (async () => {
        const frame = await bars(abort, { minutes: task.trailing ? 1 : task.minutes ?? 3 });

        if (task.waitingBars && (task.minutes !== 5 || frame?.frames?.[5])) {
          task.waitingBars = undefined;
          emit('barsReady', { message: `${symbol} candles are available; the ${task.minutes ?? 3}-min low stop is now active` });
        }
        return frame;
      }),
      lowerRef: () => intent.lowerRef,
      trailing: () => task.trailing,
      setTrailing: value => { if(JSON.stringify(task.trailing)!==JSON.stringify(value)) { task.trailing = value; emit('trailing', {trailing:value}); } },
      pollTrailing: async () => require('./trailing-stop.cjs').poll(steps),
      minutes: () => task.minutes ?? 3,
      buffer: () => task.buffer ?? 'atr',
      floor: () => task.threshold,
      upgrade: () => (action === 'stop-one' || action === 'trailing-stop') && task.action === 'lower-low',
      note: extra => { if (extra.event === 'reference') task.reference = extra.referenceLow; log({ id, parentId, action: task.action, symbol, mode, side, ...extra }); },
      quote: async () => {

        try { latest = await quote(abort); }
        catch (error) {
          if (abort.aborted) throw error;
          if (now() - quoteWarnedAt >= 60000) { quoteWarnedAt = now(); log({ event: 'warning', id, action, symbol, mode, code: 'QUOTE_UNAVAILABLE', message: `Quote read failed: ${error.message}` }); }
          sampleAt = undefined;
          return { price: NaN, t: null };
        }
        const t = now();
        if (Number.isSafeInteger(latest?.t) && t - latest.t > STALE_FEED && t - quoteWarnedAt >= STALE_FEED) {
          quoteWarnedAt = t;
          log({ event: 'warning', id, action, symbol, mode, code: 'QUOTE_STALE', message: `${symbol} has had no new trade price for ${Math.round((t - latest.t) / 60000)} min; rules are waiting for fresh quotes (the quote source may be down)` });
        }
        continuousSample = sampleAt !== undefined && t >= sampleAt && t - sampleAt <= MAX_SAMPLE_GAP;
        sampleAt = t;
        return latest;
      },
      continuous: (prev, next) => continuousSample && next - prev <= MAX_SAMPLE_GAP,
      prepare: async () => {
        if (!active()) throw Error('expired or disconnected before action');
        const s = await (stops.includes(action) ? armingRead() : transport('state', side));
        if (stops.includes(action) && live && apiFlat(s)) { standby(); return; }
        if (stops.includes(action) && s.verificationStatus && !s.sellQuantity) { task.blockedReason = s.reason; return; }
        try { quantity = guard(s); }
        catch (error) {
          const checked = await recheckNoPosition(error, s);
          if (checked.apiHeld > 0) return;
          if (checked.noPosition && stops.includes(action)) { standby(); return; }
          throw checked;
        }
      },
      send: async (_side, structure) => {

        const structural = structure !== undefined && structure !== null;
        if (action === 'lower-low' && !structural) throw Error('structural signal missing');
        const tradeTime = structural ? structure.t : watchers.has(action) ? latest?.t : null;
        if (structural && structure.symbol !== symbol) throw Error('structural signal symbol mismatch');
        verifyTime(tradeTime);

        if (pageWaitNeeded()) {
          const version = task.version;
          await waitForPage();
          if (version !== task.version) throw Object.assign(Error('The stop conditions were changed; re-evaluating'), {notSent:true});
        }
        task.triggered = true;

        if (addon && addon !== task) {
          emit('waiting', { message: 'Stop triggered; selling as soon as the add-on buy finishes' });
          await addon.done;
        }
        if (stops.includes(action) && (needsReconciliation || abort.aborted)) {
          task.triggered = false;
          if (needsReconciliation) await unlock();
          throw Object.assign(Error('The previous order is pending verification; re-evaluating the stop'), {notSent:true});
        }
        const signalAt = now();
        const deadline = Math.min(expiresAt, signalAt + SEND_WINDOW, intent.flatOnly === true ? intent.stopAfter.expiresAt : Infinity);
        timing = { receivedAt, signalAt, tradeTime, tradeToSignalMs: tradeTime === null ? null : signalAt - tradeTime };
        if (structural && structure.trigger === 'price') Object.assign(timing, { trigger: 'price', threshold: structure.threshold, price: structure.price });
        else if (structural && structure.trigger === 'trailing') Object.assign(timing, {trigger:'trailing',high:structure.high,percent:structure.percent,threshold:structure.threshold,price:structure.price});
        else if (structural) {
          const { observedAt, barStart, referenceStart, referenceLow, referenceConfirmedAt, tvLow, swingLow, minutes, buffer } = structure;
          Object.assign(timing, { trigger: 'lower-low', minutes: minutes ?? 3, buffer: buffer ?? 'atr', observedAt, barStart, referenceStart, referenceLow, swingLow, referenceConfirmedAt, tvLow });
        }
        try { return await place(signalAt, deadline, true); }
        catch (error) { const again = await recoverStop(error); if (again) throw again; return { reconciledFlat: true }; }
      },
      filled: async (_side, firstReceipt) => { try { return await (async () => {
        if (!live || firstReceipt.reconciledFlat) return;
        if (firstReceipt.route === 'web' && orderRoute?.recoverSend && firstReceipt.positionCheck?.verificationStatus !== 'conflict') {
          const verifyUntil=now()+20000;
          while (!abort.aborted && connected() && now()<verifyUntil) {
            const fill=await transport('verifyFill',side,{quantity,since:firstReceipt.sendButtonCalledAt,orderId:firstReceipt.orderId,limit:firstReceipt.limit,deadline:now()+2000}).catch(()=>null);
            if(fill?.orderId){
              const position=await transport('state',side).catch(()=>null);
              if(position?.working===0){needsReconciliation=false;task.blockedReason=null;emit('fillVerified',{quantity,orderId:fill.orderId,evidence:'unique broker execution'});return;}
            }
            await nap(2000);
          }
          task.blockedReason='The fill is pending verification; the backend is checking orders and position';

          const before = side==='sell'?quantity:task.positionAssumed?null:basePosition;
          const recovered=await require('./recover-send.cjs')({now,pause:nap,until:now()+VERIFY_LIMIT_MS,before,after:before===null?null:side==='sell'?before-quantity:before+quantity,
            readOrder:()=>inspect(unresolvedOrder),
            readPosition:()=>transport('brokerPosition',side),readWorking:()=>transport('state',side).then(s=>s?.working),cancel:firstReceipt.recoveredWithoutReceipt ? undefined : orderId=>transport('cancelKnownOrder',side,{orderId}),
            onAmbiguous:order=>retainAmbiguity({order}),
            note:order=>emit('warning',{code:'PAGE',direct:true,message:`${symbol} order candidates are not unique; nothing was cancelled or resent, please check: ${JSON.stringify(order.candidates??[])}`})});
          retainAmbiguity(recovered);
          if(recovered.kind==='filled'){
            const position=await transport('state',side).catch(()=>null);
            if(position?.working===0){needsReconciliation=false;task.blockedReason=null;
              if (recovered.byPosition) emit('fillVerified',{quantity,...(recovered.order?.orderId?{orderId:recovered.order.orderId}:{}),evidence:'the Schwab API position became the expected number, this symbol has no open orders and the order list has no live candidate (not matched by order ID)'});
              else emit('fillVerified',{quantity,orderId:recovered.order.orderId,evidence:'unique broker execution after recovery'});
              return;}
          }
          if(recovered.kind==='retry'){
            needsReconciliation=false;sendInFlight=false;task.blockedReason=null;

            const resendUntil = action === 'close-all' ? sessionEnd : expiresAt;
            if(abort.aborted||!connected()||now()>=resendUntil){task.unfilled=true;throw Error('Confirmed unfilled; the original command is past its deadline, not resending');}
            emit('retry',{message:'A unique final order status, or repeated no-order and position checks, confirmed it was unfilled; resending under the original authorization'});
            const again=now();return steps.filled(side,await place(again,Math.min(resendUntil,again+SEND_WINDOW),false));
          }
          emit('warning',{code:'PAGE',direct:true,message:`${symbol} order outcome is still unknown; nothing was sent twice, the backend keeps checking`});
          throw Error('The order result is still being checked; duplicate orders are blocked');
        }
        if (side === 'sell' && firstReceipt.route === 'web' && firstReceipt.positionCheck) {
          task.blockedReason = 'Order sent; its fill is pending verification';
          partialNoted = false;
          const verifyUntil = now() + 20000, reconciliationUntil = now() + VERIFY_LIMIT_MS;
          while (!abort.aborted && connected() && now() < reconciliationUntil) {
            let timer;
            const budget = now() < verifyUntil ? Math.max(1, verifyUntil - now()) : 8000;
            const fill = await Promise.race([
              transport('verifySell', side, { quantity, since: firstReceipt.sendButtonCalledAt, orderId:firstReceipt.orderId, limit: firstReceipt.limit, deadline: now() + budget }).catch(() => null),
              new Promise(resolve => { timer = setTimeout(() => resolve(null), budget); }),
            ]).finally(() => clearTimeout(timer));
            const position = fill ? await transport('state', side).catch(() => null) : null;
            if (fill && position?.working === 0) {
              if (firstReceipt.positionCheck.verificationStatus === 'conflict') {
                if (!['verified-flat','verified-held'].includes(position.verificationStatus)) {

                  if (!partialNoted) {
                    partialNoted = true;
                    emit('fillVerified',{quantity,orderId:fill.orderId,partial:true,evidence:'partial API fill confirmed; remaining holding not reconciled yet'});
                  }
                  needsReconciliation=false;sendInFlight=false;
                  task.blockedReason = 'The smaller number was sold and verified; the rest sells automatically once web page and API agree';
                  if (now()-webPendingWarnedAt >= 600000) {webPendingWarnedAt=now();emit('warning',{code:'PAGE',direct:true,message:`${task.blockedReason} (web ${position.pagePosition ?? 'unknown'}, API ${position.brokerPosition ?? 'unknown'})`});}
                  if (stops.includes(action)) throw Object.assign(Error(task.blockedReason), { rearmNote: `The stop sold the smaller number, ${quantity} shares, and verified it; the rest sells automatically once web page and API agree (held off if the price recovers above the stop)` });
                  await nap(2000); continue;
                }
                if (position.positionQuantity > 0) {
                  if (firstReceipt.recoveredWithoutReceipt) throw Error('No send receipt; check the remaining position before continuing');
                  if (!partialNoted) emit('fillVerified',{quantity,orderId:fill.orderId,partial:true,evidence:'partial API fill confirmed; remaining holding reconciled'});
                  partialNoted = false;
                  needsReconciliation=false;sendInFlight=false;
                  const again=now();
                  return steps.filled(side,await place(again,Math.min(sessionEnd,again+SEND_WINDOW),false));
                }
              }
              emit('fillVerified', { quantity, orderId: fill.orderId, verificationStatus: position.verificationStatus, evidence: 'correlated API FILLED order with execution evidence and no working order' });
              needsReconciliation = false;
              task.blockedReason = null;
              return;
            }
            if (now() >= verifyUntil) {
              let inspectionTimer;
              const order = await Promise.race([
                inspect(unresolvedOrder).catch(() => null),
                new Promise(resolve => { inspectionTimer = setTimeout(() => resolve(null), 2000); }),
              ]).finally(() => clearTimeout(inspectionTimer));
              if (!firstReceipt.recoveredWithoutReceipt && order?.status === 'WORKING' && !order.ambiguous && order.orderId && chaseAfter > 0 && stops.includes(action) && webChaseRounds < CHASE_ROUNDS) {
                const gone = await transport('cancel', side, { quantity, deadline: now() + 12000, patience: 5000 }).catch(() => null);
                const after = gone?.cancelled ? await transport('state', side, { beforeOrder: true }).catch(() => null) : null;
                if (after?.working === 0 && after.positionQuantity === firstReceipt.positionCheck.pagePosition && after.sellQuantity > 0 && active()) {
                  webChaseRounds++;
                  emit('chase', { round: webChaseRounds, orderId: order.orderId, message: 'The fill was not verified within 20 s; the only linked order is still WORKING; the cancel is confirmed first, then the order is re-placed' });
                  sendInFlight = false;
                  needsReconciliation = false;
                  const again = now();
                  const receipt = await place(again, Math.min(expiresAt, again + SEND_WINDOW), false);
                  return steps.filled(side, receipt);
                }
              }
              task.blockedReason = 'The web sell order was not verified within 20 s and the order status or cancel result is unclear; staying blocked, duplicate orders are not allowed';
              if (now() - webPendingWarnedAt >= 600000) {
                webPendingWarnedAt = now();
                emit('warning', { code: 'PAGE', direct: true, message: task.blockedReason });
              }
            }
            await nap(2000);
          }
          if (partialNoted) throw Error(`Sold ${quantity} shares and verified; the remaining position on web page and API still does not match after 10 minutes, so nothing more was sold: check the position`);
          throw Error('The fill of the web sell order was not verified; resending is not allowed');
        }

        const verify = async (receipt, end) => {
          let suspect = null;
          while (!abort.aborted && connected() && now() < end) {
            let s;
            try {
              s = await transport('state', side);
              if (task.positionAssumed && side === 'buy' && s.working === 0) {
                const fill = await lookup('verifyFill', unresolvedOrder).catch(()=>null);
                if (fill?.orderId) { emit('fillVerified',{quantity,orderId:fill.orderId,evidence:'API order execution; initial holding unknown'}); needsReconciliation=false; return true; }
              }
              if (!(side === 'buy' && task.positionAssumed) && s.working === 0 && s.positionQuantity === (side === 'buy' ? basePosition + quantity : 0)) {
                if (receipt.route === 'web' && receipt.positionCheck) {
                  const fill = await transport('verifyFill', side, {quantity,since:receipt.sendButtonCalledAt,limit:receipt.limit,deadline:now()+2000}).catch(()=>null);
                  if (!fill) { await nap(250); continue; }
                }
                emit('fillVerified', { quantity, evidence: 'exact position delta and no working order of this symbol; not order-ID correlated' });
                needsReconciliation = false;
                return true;
              }

              if (Array.isArray(receipt.rejectedBefore) && s.working === 0 && s.positionQuantity === (side === 'buy' ? basePosition : quantity)) {
                const hit = await transport('rejected', side, { before: receipt.rejectedBefore, since: receipt.sendButtonCalledAt, quantity }).catch(() => null);
                if (hit && typeof hit.reason === 'string') {
                  if (suspect?.order === hit.order) return { rejected: hit };
                  suspect = hit;
                } else suspect = null;
              } else suspect = null;
            } catch { s = null; }
            await nap(250);
          }
          return false;
        };
        if (fixed) return fixedSettle(firstReceipt, verify);
        const patient = () => Math.min(now() + 30000, sessionEnd);

        const chasing = chaseAfter > 0 && (side === 'buy' || stops.includes(action));
        const seconds = Math.round(chaseAfter / 100) / 10;
        const word = side === 'buy' ? 'Buy order' : 'Sell order';

        const restPosition = side === 'buy' ? basePosition : quantity;
        const donePosition = side === 'buy' ? basePosition + quantity : 0;
        let receipt = firstReceipt, rejects = 0;

        const repostUntil = () => (side === 'buy' ? Math.min(sessionEnd, intent.flatOnly === true ? intent.stopAfter.expiresAt : Infinity) : expiresAt);

        const stopSell = side === 'sell' && stops.includes(action);
        const settle = async end => {
          for (;;) {
            const span = Math.max(0, end - now());
            const seen = await verify(receipt, end);
            if (seen === true || seen === false) return seen;
            rejects++;
            brokerRejected = true;
            needsReconciliation = false; sendInFlight = false;
            const market = receipt.orderType === 'market';
            const retry = !abort.aborted && connected() && (stopSell ? rejects <= STOP_REJECT_RESENDS : market && rejects === 1);
            const reason = seen.rejected.reason;
            const how = market ? 'Resending as a limit order' : `${Math.round(STOP_REJECT_GAP_MS / 1000)} s until it is resent at the latest price (attempt ${rejects} of at most ${STOP_REJECT_RESENDS})`;
            emit('brokerRejected', { orderType: receipt.orderType, limit: receipt.limit ?? undefined, reason, summary: seen.rejected.summary, retry,
              message: `Broker rejected the order (${market ? 'market order' : `limit ${receipt.limit}`}): ${retry ? `${reason.replace(/[\u3002.]\s*$/, '')}. ${how}` : reason}` });
            if (!retry && stopSell) {
              const note = `The stop sell order was refused by the broker ${rejects} times in a row (${reason.replace(/[\u3002.]\s*$/, '')}): back to watching; it tries again if the price is still below the stop`;
              throw Object.assign(Error(note), { retryable: true, rearmNote: note });
            }
            if (!retry) throw Error(`Broker rejected the order: ${reason}`);
            if (!market) await nap(STOP_REJECT_GAP_MS);
            const again = now();
            receipt = await place(again, Math.min(repostUntil(), again + SEND_WINDOW), false, { afterReject: true }, true);
            end = Math.min(now() + span, sessionEnd);
          }
        };
        for (let round = 1; ; round++) {

          const extended = chasing && stopSell && round > CHASE_ROUNDS;
          const last = !chasing || (round > CHASE_ROUNDS && !extended);
          if (await settle(last || extended ? patient() : Math.min(now() + chaseAfter, sessionEnd))) return;
          if (last || abort.aborted || !connected()) break;

          if (extended && now() + SEND_WINDOW >= expiresAt) break;
          const recovered = extended && (await stillBelow()) === false;
          let gone;
          try { gone = await transport('cancel', side, { quantity, deadline: now() + 12000, patience: 5000 }); }
          catch (error) {

            emit('chase', { round, failed: true, message: `${word} ${seconds} s without a fill; the cancel failed, not re-placing: ${error.message}` });
            if (await settle(patient())) return;
            break;
          }
          if (!gone.cancelled) {

            if (await settle(patient())) return;
            break;
          }

          let s = null;
          for (let look = 0; look < 3 && !s; look++) {
            await nap(300);
            s = await transport('state', side).catch(() => null);
          }
          if (!s || s.working !== 0 || s.positionQuantity !== restPosition) {
            emit('chase', { round, failed: true, message: `${word} was cancelled, but the position or open orders afterwards do not match (position ${s?.positionQuantity ?? 'not readable'}, open orders ${s?.working ?? 'not readable'}); not re-placing` });
            if (s && s.positionQuantity === donePosition && await settle(patient())) return;
            break;
          }
          needsReconciliation = false;
          sendInFlight = false;
          const price = receipt.limit ? ` (limit ${receipt.limit})` : '';
          if (recovered) {
            emit('chase', { round, limit: receipt.limit ?? undefined, message: `Stop sell order${price} re-placed ${round - 1} times without a fill; the price is back above the stop: order cancelled, back to watching` });
            throw Object.assign(Error('The stop sell order was not filled and the price is back above the stop: order cancelled, back to watching'), { rearmNote: `The stop sell order was re-placed ${round - 1} times without a fill; the price is back above the stop: order cancelled, back to watching; it sells again on the next break` });
          }

          if (side === 'buy' && addon === task && running?.triggered)
            release(receipt, `Buy order${price} was not filled and the order was cancelled; the stop has triggered, so it is not re-placed and nothing was bought`, round === 1 ? gone.look : undefined);
          emit('chase', { round, limit: receipt.limit ?? undefined, look: round === 1 ? gone.look : undefined,
            message: `${word}${price} ${seconds} s without a fill; order cancelled, re-placing at the latest price (attempt ${round})` });
          const again = now();
          receipt = await place(again, Math.min(repostUntil(), again + SEND_WINDOW), false, { repost: round });
        }
        if (side === 'buy' && chaseAfter > 0 && !abort.aborted && connected()) return restingBuy(receipt, async (r, end) => (await verify(r, end)) === true);
        throw Error('Send was clicked, but no fill confirmed within 30 seconds: check open orders and position at the broker; do not resend');
      })(); } catch (error) { const again = await recoverStop(error); if (again) throw again; } },
    };

    const fixedSettle = async (receipt, verify) => {
      const ordered = quantity, P = fixed.limit, tag = `Max buy order (limit ${P}, ${ordered} shares): `;
      const read = () => transport('orderStatus', side).catch(() => null);
      const final = o => Boolean(o && FIXED_TERMINAL.includes(o.status));
      const sane = o => Number.isSafeInteger(o.filledQuantity) && o.filledQuantity >= 0 && o.filledQuantity <= ordered && o.quantity === ordered &&
        samePrice(o.price, P) && o.instruction === 'BUY' && o.symbol === symbol;
      const unclear = why => {
        needsReconciliation = true; sendInFlight = true;
        const message = `${tag}${why}: fill and cancel status cannot be verified; the review lock stays on. Check open orders and position at the broker; do not resend`;
        emit('warning', { code: 'MAX_UNVERIFIED', direct: true, message });
        throw Error(message);
      };

      const settledAt = async expected => {
        const until = now() + FIXED_VERIFY_MS;
        for (;;) {
          const s = await transport('state', side).catch(() => null);
          if (s && s.working === 0 && s.positionQuantity === expected) return s;
          if (now() >= until) return null;
          await pause(500);
        }
      };
      const sentAt = now(), waitUntil = Math.min(sentAt + FIXED_WAIT_MS, sessionEnd);
      let o = null;
      while (!abort.aborted && connected() && now() < waitUntil) {
        o = await read();
        if (final(o)) break;
        if (addon === task && running?.triggered) break;
        await pause(Math.min(1000, Math.max(1, waitUntil - now())));
      }
      const waited = Math.max(1, Math.round((now() - sentAt) / 1000));
      let cancelError = '';
      if (!final(o)) {

        try { await transport('cancel', side, { quantity: ordered, deadline: now() + 12000, patience: 5000 }); }
        catch (error) { cancelError = error.message; }
        const until = now() + FIXED_VERIFY_MS;
        for (;;) {
          o = await read();
          if (final(o) || now() >= until) break;
          await pause(500);
        }
      }
      if (!o) unclear(cancelError ? `${waited} s without a fill; the cancel failed (${cancelError}), and the order status is unreadable too` : 'the order status is unreadable');
      if (!sane(o)) unclear(`the order returned by the broker does not match what was sent (status ${o.status})`);
      unresolvedOrder.open = !TERMINAL.includes(o.status);
      if (unresolvedOrder.open) unresolvedOrder.openId = o.orderId;
      if (!final(o)) unclear(`${waited} s without a fill; after the cancel the order is still ${o.status}${cancelError ? ` (cancel: ${cancelError})` : ''}`);
      if (o.status === 'REPLACED') unclear('the order was modified (REPLACED)');
      const filled = o.filledQuantity;
      if (o.status === 'REJECTED') {
        if (filled !== 0 || !(await settledAt(basePosition))) unclear('the broker rejected the order, but the position or open orders do not match');
        needsReconciliation = false; sendInFlight = false; brokerRejected = true;
        const reason = o.reason || 'the broker gave no reason';
        emit('brokerRejected', { orderType: 'limit', limit: P, reason, retry: false, message: `Broker rejected the order (limit ${P}): ${reason}. Fixed-price Max does not change its price and is not resent` });
        throw Error(`Broker rejected the order: ${reason}`);
      }
      if (filled === ordered) {
        if (await verify(receipt, now() + FIXED_VERIFY_MS) === true) return;
        unclear('the broker reports a full fill, but the position has not caught up');
      }
      if (filled === 0) {
        if (!(await settledAt(basePosition))) unclear(`${o.status === 'EXPIRED' ? 'it lapsed unfilled' : 'it was unfilled and the order was cancelled'}, but the position or open orders after the cancel do not match`);
        release(receipt, `${tag}${o.status === 'EXPIRED' ? 'it was not filled and the broker let it lapse' : `${waited} s without a fill; order cancelled`}; nothing was bought; it does not chase and is not re-placed`);
      }

      if (!(await settledAt(basePosition + filled))) unclear(`partially filled ${filled} shares, but the position or open orders after the cancel do not match`);
      quantity = filled; task.quantity = filled;
      needsReconciliation = false; sendInFlight = false;
      emit('warning', { code: 'MAX_PARTIAL', direct: true, message: `${tag}partially filled ${filled} shares; the remaining ${ordered - filled} shares had their order cancelled; not topped up, not re-placed${intent.stopAfter ? '; the after-buy stop is armed for the actual position' : ''}` });
      emit('fillVerified', { quantity: filled, ordered, partial: true, orderId: o.orderId, evidence: 'API order status with filledQuantity, exact position delta and no working order of this symbol' });
    };

    const release = (receipt, message, look) => {
      needsReconciliation = false; sendInFlight = false; task.resting = false; task.unfilled = true;
      emit('unfilled', { quantity, limit: receipt.limit ?? undefined, message, look });
      throw Error(message);
    };

    const restingBuy = async (receipt, verify) => {
      const price = receipt.limit ? ` (limit ${receipt.limit})` : '';
      const read = () => transport('state', side).catch(() => null);

      const untouched = async s => s.positionQuantity === basePosition;
      const bought = s => s.working === 0 && s.positionQuantity === basePosition + quantity;
      let why = '', gone = null;
      try { gone = await transport('cancel', side, { quantity, deadline: now() + 12000, patience: 5000 }); }
      catch (error) { why = error.message; }
      if (gone?.cancelled) {
        await nap(300);
        const s = await read();
        if (s && s.working === 0 && await untouched(s)) release(receipt, `Buy order${price} was never filled; order cancelled, nothing was bought`, gone.look);
      }
      if (await verify(receipt, Math.min(now() + 5000, sessionEnd))) return;

      if (addon === task) throw Error('Send was clicked, but no fill confirmed within 30 seconds: check open orders and position at the broker; do not resend');
      task.resting = true;
      needsReconciliation = false;
      emit('pending', { quantity, limit: receipt.limit ?? undefined,
        message: `Buy order${price} is unfilled${why ? `; the cancel failed (${why.split(' (on the page')[0]})` : ''}: still watching this open order; the stop arms after it fills. If you do not want it, cancel it at the broker` });
      let odd = 0;
      while (!abort.aborted && connected() && now() < sessionEnd) {
        const s = await read();
        const same = s ? await untouched(s) : false;
        if (s && s.working === 0 && same) release(receipt, `Buy order${price} was not filled and the open order is gone (cancelled or lapsed); nothing was bought`);
        if (s && bought(s)) {
          if (await verify(receipt, Math.min(now() + 10000, sessionEnd))) { task.resting = false; return; }
          break;
        }

        if (s && !(s.working === 1 && same)) { if (++odd >= 15) break; } else if (s) odd = 0;
        await nap(2000);
      }
      task.resting = false;
      needsReconciliation = true; sendInFlight = true;
      throw Error('The buy order was not filled, and the open orders, fills and position read afterwards do not match: check open orders and position at the broker; do not resend');
    };

    const refreshFixed = async () => {
      let found;
      try { found = await maxBuy({ limit: fixed.limit, since: now() }); if (!whole(found?.quantity)) throw Error('the computed share count is wrong'); }
      catch (error) { throw Object.assign(Error(`Max order not placed: re-reading funds before sending failed (${error.message})`), { fixedFunds: true }); }
      if (found.quantity < fixedQuantity) emit('maxQuantity', { quantity: found.quantity, shown: fixedQuantity, computed: found.quantity, basis: 'fixed-limit', price: fixed.limit, recheck: true,
        message: `Max: funds were re-read before sending; this order now buys ${found.quantity} shares (previously ${fixedQuantity} shares)` });
      fixedQuantity = Math.min(fixedQuantity, found.quantity);
      fixedFundsAt = found.at;
    };

    const place = async (signalAt, deadline, first, extra = {}, limitOnly = false) => {
      const alive = () => {
        if (abort.aborted || !connected()) throw Error('resident transport unavailable or action superseded');
        if (now() >= deadline) throw Error('send window elapsed before the order was sent');
      };

      let useMarket = !limitOnly && !brokerRejected && live && limit === undefined && isRegularSession(signalAt);

      let state, controls, receipt, rebuilds = 0;
      for (let fallbacks = 0; ; fallbacks++) {
      for (let attempt = 1; ; attempt++) {
        alive();
        try {

          if (fixed && orderRoute?.pick?.() !== 'api') throw Object.assign(Error(FIXED_WEB), { fixedRoute: true });
          state = await transport('state', side, { beforeOrder: true });

          quantity = guard(state, side === 'buy' ? quantity : undefined);

          if (side === 'sell' && task.positionUnverified) {
            const apiHeld = state?.source === 'api' ? state.positionQuantity > 0 : Number.isSafeInteger(state?.brokerPosition) && state.brokerPosition > 0;
            if (!apiHeld) {
              task.blockedReason = `${symbol} : this stop was restored at a restart while the position was not confirmed by the Schwab API: armed only; no sell order is sent until the API confirms a long position (web ${state?.pagePosition ?? state?.positionQuantity ?? 'unknown'}, API ${state?.brokerPosition ?? 'unknown'})`;
              if (!task.unverifiedWarned) { task.unverifiedWarned = true; emit('warning', { code: 'POSITION_UNVERIFIED_STOP', direct: true, message: task.blockedReason }); }
              throw Error(task.blockedReason);
            }
            task.positionUnverified = false; task.blockedReason = null;
            emit('positionConfirmed', { message: `The Schwab API confirmed ${state.source === 'api' ? state.positionQuantity : state.brokerPosition} shares held; this restored stop works as usual` });
          }
          if (fixed) {
            if (now() - fixedFundsAt > FIXED_FUNDS_FRESH) await refreshFixed();
            quantity = Math.min(quantity, fixedQuantity);
          }
          if (first && !announced) { announced = true; emit('signal', { ...timing, quantity }); }
          alive();
          if (!live) {
            const simulatedSendAt = now();
            emit('dispatched', { ...timing, quantity, simulated: true, simulatedSendAt, signalToSimulatedSendMs: simulatedSendAt - signalAt,
              sendButtonCalledAt: null, signalToSendButtonMs: null });
            return { simulated: true };
          }
          controls = { deadline, limit, quantity, pagePosition: state.pagePosition, basePosition, otherWorking: state.otherWorking, ...(useMarket ? { market: true, patience: 1500 } : {}),
            ...(fixed ? { fixedLimit: fixed.limit } : {}) };
          await transport('prepare', side, controls);
          alive();
          await transport('review', side, controls);
          alive();

          if (fixed && now() - fixedFundsAt > FIXED_FUNDS_FRESH) {
            if (++rebuilds > 2) throw Object.assign(Error('Max order not placed: the funds reading stayed too old'), { fixedFunds: true });
            attempt--;
            continue;
          }
          break;
        } catch (error) {

          if (error.recheckStop || error.noPosition) throw error;

          error = await recheckNoPosition(error, state);
          if (error.noPosition) throw error;
          const hopeless = /no long position|differs from the authorized|does not permit a buy/.test(error.message) || error.fixedRoute === true || error.fixedFunds === true;
          if (useMarket && !hopeless && !abort.aborted && connected() && now() < deadline) {
            useMarket = false;
            emit('retry', { attempt: 0, message: `The market order did not go through; using a limit order instead: ${error.message}` });
            attempt--;
            continue;
          }
          if (hopeless || attempt >= SEND_ATTEMPTS || abort.aborted || !connected() || now() >= deadline) throw error;
          emit('retry', { attempt, message: error.message });
          await pause(state?.verificationStatus ? 2000 : 300);
        }
      }

      if (timing?.trigger === 'trailing') {
        if (!await require('./trailing-stop.cjs').poll(steps, true)) throw Error('The trailing close condition no longer holds or the stop is not working; this resend is stopped');
        alive();
      }
      if (timing?.trigger === 'trailing') controls.beforeSend = async () => {
        if (!await require('./trailing-stop.cjs').poll(steps, true)) throw Object.assign(Error('The trailing condition is not met; no order was sent'), {notPlaced:true});
        alive();
        return (Math.floor(now()/60000)+1)*60000;
      };

      needsReconciliation = true;
      sendInFlight = true;

      const base = side === 'sell' ? (state.source === 'api' ? state.positionQuantity : state.brokerPosition ?? null)
        : task.positionAssumed ? null : basePosition;
      unresolvedOrder = {id,action,side,quantity,since:now(),limit:fixed?.limit,base,
        expected:base === null ? null : side === 'buy' ? base + quantity : base - quantity};
      try {
        receipt = await transport('send', side, controls);
        unresolvedOrder.since = receipt?.sendButtonCalledAt ?? unresolvedOrder.since;
        unresolvedOrder.limit ??= receipt?.limit;
        unresolvedOrder.orderId = receipt?.orderId;
        break;
      }
      catch (error) {

        if (error.notPlaced !== true && orderRoute?.recoverSend) {
          const recovered=await require('./recover-send.cjs')({now,pause:nap,until:now()+VERIFY_LIMIT_MS,before:base,after:unresolvedOrder.expected,
            readOrder:()=>inspect(unresolvedOrder),
            readPosition:()=>transport('brokerPosition',side),readWorking:()=>transport('state',side).then(s=>s?.working),
            onAmbiguous:order=>retainAmbiguity({order}),
            note:order=>emit('warning',{code:'PAGE',direct:true,message:`${symbol} order candidates are not unique; nothing was cancelled or resent, please check: ${JSON.stringify(order.candidates ?? [])}`})});
          retainAmbiguity(recovered);
          if(recovered.kind==='filled'){receipt={sendButtonCalledAt:unresolvedOrder.since,route:'web',recoveredWithoutReceipt:true,positionCheck:state,limit:unresolvedOrder.limit};break;}
        }
        if (error.notPlaced !== true) throw error;
        needsReconciliation = false; sendInFlight = false;

        if (fixed) throw Error(error.fixedRoute ? error.message : `The Schwab API did not accept this Max order (${error.message}): no order was placed, and it does not fall back to the web page`);
        if (fallbacks >= 1 || abort.aborted || !connected() || now() >= deadline) throw error;
        emit('retry', { attempt: 0, message: `The Schwab API could not place the order (${error.message}); using the web page instead` });
      }
      }
      if (!Number.isSafeInteger(receipt?.sendButtonCalledAt) || receipt.sendButtonCalledAt < signalAt ||
          receipt.sendButtonCalledAt > now() || receipt.sendButtonCalledAt >= deadline) throw Error('send response missing or invalid');
      emit('dispatched', { ...timing, quantity, simulated: false, orderType: controls.market ? 'market' : 'limit', limit: receipt.limit ?? undefined, sendButtonCalledAt: receipt.sendButtonCalledAt,
        signalToSendButtonMs: receipt.sendButtonCalledAt - signalAt, route: receipt.route ?? 'web', ...(receipt.orderId ? { orderId: receipt.orderId } : {}), ...(fixed ? { fixedLimit: fixed.limit } : {}), ...extra });
      return { ...receipt, orderType: controls.market ? 'market' : 'limit' };
    };
    const authorizedQuantity = isBuy(action) ? intent.quantity ?? 1 : chainedQuantity ?? intent.quantity;
    emit('received', { receivedAt, expiresAt, limit, threshold: intent.threshold, quantity: authorizedQuantity, minutes: task.minutes ?? undefined, buffer: task.buffer ?? undefined, ...(task.trailing?{trailing:task.trailing}:{}), ...(intent.lowerRef ? {lowerRef:intent.lowerRef} : {}), ...(task.positionUnverified ? { positionUnverified: true } : {}) });
    if (intent[NO_BARS] && action === 'lower-low') { task.waitingBars = true; }
    try {

      task.noBarsNote = problem => emit('warning', { code: 'LOWER_LOW_NO_BARS',
        message: `Cannot read ${symbol} candles (${problem}): the low stop is armed, but its low part is not working now; it resumes by itself once candles return${positive(task.threshold) ? `; price stop ${task.threshold} works as usual` : '; this rule has no price stop now, adding one is recommended'}` });
      if (task.waitingBars) task.noBarsNote(intent[NO_BARS]);
      if (action === 'lower-low') {
        if (!active()) throw Error('expired or disconnected before arming');
        const arm = await armingRead();
        if (live && apiFlat(arm)) standby();
        else if (arm.verificationStatus && !arm.sellQuantity) task.blockedReason = arm.reason;
        else {
          try { guard(arm); }
          catch (error) {
            const checked = await recheckNoPosition(error, arm);
            if (checked.noPosition) standby(); else if (!(checked.apiHeld > 0)) throw checked;
          }
        }
        if (!active()) throw Error('expired or disconnected before arming');
      }
      let outcome = await ACTIONS.get(action)(steps, intent.threshold);

      if (outcome === 'upgrade') outcome = await ACTIONS.get('lower-low')(steps);
      if (task.superseded) return 'superseded';
      if (outcome === 'expired-position-needs-attention') return connected() && !closed ? outcome : 'disconnected-position-needs-attention';
      return live ? 'fill-verified' : 'simulated';
    } catch (error) {
      if (task.superseded) return 'superseded';
      if (task.unfilled) { task.unfilled = false; return 'unfilled'; }
      emit('error', { message: error.message, sendStatus: sendInFlight ? 'possibly-sent-or-fill-unverified' : 'not-sent',
        draftMayRemain: needsReconciliation && !sendInFlight });
      if (sendInFlight && needsReconciliation) return 'reconcile';
      if (closed || !connected()) return 'disconnected';
      return now() >= expiresAt ? 'expired' : 'rejected';
    }
  }

  const PAGE_ONLY = ['repair', 'order-route', 'bar-source', 'cancel'];
  const intakeIds = new Set();
  async function dispatch(raw) {
    if (PAGE_ONLY.includes(raw?.action)) return intake(raw);
    const key = validId(raw?.id) && ACTIONS.has(raw?.action) ? raw.id.toLowerCase() : null;
    if (key && (seen.has(key) || intakeIds.has(key))) {
      const reply={event:'result',id:raw.id,status:'duplicate'};log(reply);return reply;
    }
    if(key) intakeIds.add(key);
    entering++;
    try { return await intake(raw); } finally { entering--; if(key) intakeIds.delete(key); }
  }

  async function intake(raw) {
    const claim = { held: false };
    try { return await intakeOne(raw, claim); }
    finally { if (claim.held) maxBusy = false; }
  }
  async function intakeOne(raw, claim) {
    const receivedAt = now(), originalTask = running;
    const result = (status, extra = {}) => {
      const reply = { event: 'result', id: validId(raw?.id) ? raw.id : null, status, ...(needsReconciliation ? { reconciliationRequired: true } : {}), ...extra };
      log(reply);
      return reply;
    };
    if (raw?.action === 'repair') {

      const bad = !plain(raw) || !fields(raw, ['id', 'action', 'mode', 'symbol', 'expiresAt', 'chart']) || !validId(raw.id) || raw.symbol !== symbol ? 'invalid intent or pinned symbol mismatch'
        : !Number.isSafeInteger(raw.expiresAt) || raw.expiresAt <= receivedAt ? 'expired intent or invalid expiresAt'
        : !['shadow', 'live'].includes(Object.hasOwn(raw, 'mode') ? raw.mode : 'shadow') || (raw.mode === 'live' && mode !== 'live') ? 'live not authorized'
        : Object.hasOwn(raw, 'chart') && typeof raw.chart !== 'boolean' ? 'invalid chart flag' : null;
      if (bad) return result('rejected', { reason: bad });
      const key = raw.id.toLowerCase();
      if (seen.has(key) || repairIds.has(key)) return result('duplicate');
      repairIds.add(key);
      if (repairIds.size > 2000) repairIds.delete(repairIds.values().next().value);
      if (closed) return result('disconnected');

      if (raw.chart !== false) { try { repairChart?.(); } catch {   } }
      if (!connected()) return result('disconnected');
      if (checking || pageBusy || entering > (running ? 1 : 0) || handoff || addon || running?.triggered || (running && !watchers.has(running.action))) return result('busy');
      if (staleSteps > 0) return result('busy', { reason: 'An action the last check sent to the trading page has not returned; skipping the check this time' });

      const readOnly = Boolean(running);
      let halted = null, stop, inFlight = null;
      const stopped = new Promise((_, reject) => {
        stop = reason => {
          if (halted) return;
          halted = reason;
          if (inFlight && !readOnly) {
            const timer = new AbortController();

            const budget = Promise.race([inFlight, sleep(checkYieldMs, undefined, { signal: timer.signal }).catch(() => {})])
              .then(() => { timer.abort(); if (giveWay === budget) { giveWay = null; giveWayStop = null; } });
            giveWay = budget;
            giveWayStop = () => timer.abort();
          }
          reject(Error(reason));
        };
      });
      stopped.catch(() => {});
      const call = (...args) => {
        if (halted) throw Object.assign(Error(halted), { halted: true });
        const step = Promise.resolve().then(() => direct(...args)), settled = step.then(() => {}, () => {});
        inFlight = settled; staleSteps++;
        if (!readOnly) unsettledSteps++;
        settled.then(() => { staleSteps--; if (!readOnly) unsettledSteps--; if (inFlight === settled) inFlight = null; });
        return step;
      };
      const mine = checking = { stop, readOnly };
      const limit = setTimeout(() => stop(`Checking the trading page took more than ${Math.round(checkLimitMs / 1000)} s without finishing; this check is void (actions already sent to the page cannot be recalled and may arrive late)`), checkLimitMs);
      limit.unref?.();
      try {

        const work = readOnly ? call('state', 'buy', { web: true }) : repaired('state', 'buy', { web: true }, call);
        work.catch(() => {});
        const page = await Promise.race([work, stopped]);
        return result('repaired', { positionQuantity: page.positionQuantity, working: page.working, ...(readOnly ? { readOnly: true } : {}) });
      } catch (err) {
        const kind = readOnly && !halted ? repairFor(err.message) : null;

        if (kind) return result('repair-failed', { deferred: true, needs: kind,
          reason: `${READ_ONLY_KINDS[kind] ?? 'The trading page needs adjusting'}. A rule is waiting, so this time the page was only read, not touched (adjusting it could collide with a stop sell order): when the rule triggers, the order switches the page back and adjusts it by itself; nothing to do` });
        return result('repair-failed', { reason: err.message });
      }
      finally { clearTimeout(limit); halted ??= 'the check has ended'; if (checking === mine) checking = null; }
    }
    if (raw?.action === 'order-route') {

      if (!orderRoute || !orderRoute.list.includes(raw.route)) return result('rejected', { reason: 'invalid order route' });
      orderRoute.set(raw.route);
      log({ event: 'orderRoute', symbol, preferred: raw.route });
      return result('order-route', { route: raw.route });
    }
    if (raw?.action === 'bar-source') {

      if (!barSource || !barSource.list.includes(raw.source)) return result('rejected', { reason: 'invalid bar source' });
      barSource.set(raw.source);
      log({ event: 'barSource', symbol, source: raw.source });
      return result('bar-source', { source: raw.source });
    }
    if (raw?.action === 'cancel') {

      const victim = running;
      if (!victim || !watchers.has(victim.action)) return result('nothing-to-cancel');
      if (handoff || victim.triggered || addon) return result('busy');
      handoff = true;
      victim.superseded = true;
      victim.controller.abort();
      await victim.done;
      handoff = false;
      return result('cancelled', { cancelled: victim.id });
    }
    let intent;
    try { intent = validateIntent(raw, symbol, mode, receivedAt, sessionEnd); }
    catch (err) { return result('rejected', { reason: err.message }); }
    if (closed || !connected()) return result('disconnected');

    if (unsettled() && !onApi()) {
      const hold = await settle();
      if (hold) return result('rejected', { reason: hold });
      if (closed || !connected()) return result('disconnected');
    }
    if (needsReconciliation && !(await unlock())) return result('reconcile', {notExecuted:true});
    if (intent.flatOnly === true && (running || addon || handoff)) return result('busy');

    const stopWaiting = () => running && stops.includes(running.action) && !running.triggered &&
      running.mode === intent.mode && !handoff && !addon;
    const adding = () => intent.action === 'buy-one' && intent.flatOnly !== true && stopWaiting();

    const otherPeriod = () => intent.action === 'lower-low' && running.action === 'lower-low' &&
      ((intent.minutes ?? 3) !== (running.minutes ?? 3) || (intent.buffer !== undefined && intent.buffer !== (running.buffer ?? 'atr')));
    const merging = () => stops.includes(intent.action) && stopWaiting() &&
      (intent.action === 'stop-one' || running.action === 'stop-one' || intent.threshold !== undefined || intent.action === 'trailing-stop' || running.action === 'trailing-stop' || otherPeriod());
    let barsProblem = null;
    if (!adding() && (intent.action === 'lower-low' || intent.stopAfter?.action === 'lower-low')) {
      if (!bars) return result('rejected', {reason: 'No source of 3-minute candles'});

      const wanted = intent.action === 'lower-low' ? intent.minutes ?? 3 : intent.stopAfter.minutes ?? 3;
      const check = async () => { const f = await bars(undefined, { minutes: wanted }); if (wanted === 5 && !f?.frames?.[5]) throw Error('Cannot build 5-minute candles (TradingView needs a 1-minute chart)'); };
      try { await check(); }
      catch (first) {

        let failure = first;
        if (repairBars) {
          const fixing = Promise.resolve().then(repairBars).catch(() => false);
          await Promise.race([fixing, pause(5000)]);
          try { await check(); failure = null; } catch (again) { failure = again; }
        }
        if (failure) {

          let hint = '';
          try { hint = String(repairHint?.() ?? ''); } catch {   }
          barsProblem = `${failure.message}${hint ? `. ${hint}` : ''}`;
        }
      }
      if (closed || !connected()) return result('disconnected');
      if (needsReconciliation) return result('reconcile', {notExecuted:true});
    }
    if (barsProblem) {
      if (intent.action === 'lower-low') intent = { ...intent, [NO_BARS]: barsProblem };
      else if (intent.stopAfter?.action === 'lower-low') intent = { ...intent, stopAfter: { ...intent.stopAfter, [NO_BARS]: barsProblem } };
    }

    let fixed = null;
    if (intent.max === true) {
      if (typeof maxBuy !== 'function') return result('rejected', { reason: 'Max order not placed: this backend cannot compute the maximum share count (account funds are not connected)' });
      const price = fixedPrice(intent.limit);
      if (orderRoute?.pick?.() !== 'api') return result('rejected', { reason: `Max order not placed: ${FIXED_WEB}` });
      if (maxBusy) return result('busy', { reason: 'Max order not placed: another Max order is being computed or placed; this one is not accepted' });
      maxBusy = true; claim.held = true;
      let found;
      try {
        found = await maxBuy({ limit: price, since: receivedAt });
        if (!whole(found?.quantity)) throw Error('the computed share count is wrong');
      } catch (error) { return result('rejected', { reason: `Max order not placed: ${error.message}` }); }
      if (closed || !connected()) return result('disconnected');
      if (needsReconciliation) return result('reconcile', {notExecuted:true});
      if (now() >= intent.expiresAt) return result('expired');
      const shown = intent.quantity, quantity = Math.min(shown, found.quantity);
      log({ event: 'maxQuantity', id: intent.id, action: intent.action, symbol, mode: intent.mode, quantity, shown, computed: found.quantity, basis: 'fixed-limit', price, field: found.field,
        ...(quantity < shown ? { message: `Max: available funds changed; this order buys ${quantity} shares (just now it showed ${shown} shares)` } : {}) });
      fixed = { limit: price, fundsAt: found.at, quantity };
      intent = { ...intent, quantity };
      delete intent.max;
    }

    if (intent.action === 'buy-one' && originalTask !== running) return result('busy');
    const add = adding();
    if (add) intent = { ...intent, stopAfter: undefined };
    const merge = !add && merging();

    if (merge && intent.limit !== undefined) return result('rejected', { reason: 'limit protection cannot be merged into a waiting stop' });
    const ids = [intent.id, ...(intent.stopAfter ? [intent.stopAfter.id] : [])].map(id => id.toLowerCase());
    if (ids.some(id => seen.has(id))) return result('duplicate');
    const victim = add || merge ? undefined : running;
    const replacingStop = victim && stops.includes(victim.action);
    const finishClose = status => {

      if (replacingStop && !['simulated', 'fill-verified'].includes(status))
        return result('position-needs-attention', {closeStatus: status});
      return result(status);
    };
    if (handoff || (!add && addon) || (victim && !(intent.action === 'close-all' && victim.mode === intent.mode && watchers.has(victim.action) && !victim.triggered)))
      return result('busy');
    for (const old of seen) { if (seen.size + ids.length <= SEEN_LIMIT) break; seen.delete(old); }
    if (intent.mode === 'live') {
      try { journal(ids); }
      catch (err) {
        if (err.code === 'EEXIST') return result('duplicate');

        return result('rejected', { reason: `The replay-protection record cannot be written (${err.message}): this command was not executed (no order placed, nothing armed); you can send it again` });
      }
    }
    for (const id of ids) seen.add(id);
    if (merge) {

      const kept = running;
      kept.version = (kept.version ?? 0) + 1;
      if (intent.action === 'trailing-stop') kept.trailing = kept.trailing ? require('./trailing-close.cjs').setPercent(kept.trailing,intent.percent,now()) : {percent:intent.percent,armedAt:now(),high:null,lastStart:null};
      if (intent.action === 'lower-low') { kept.action = 'lower-low'; kept.minutes = intent.minutes ?? 3; kept.buffer = intent.buffer ?? kept.buffer ?? 'atr'; }
      if (intent.threshold !== undefined) kept.threshold = intent.threshold;
      if (intent[NO_BARS] && kept.action === 'lower-low') { kept.waitingBars = true; kept.noBarsNote?.(intent[NO_BARS]); }
      log({ event: 'merged', id: kept.id, by: intent.id, action: kept.action, symbol, mode: intent.mode, threshold: kept.threshold, minutes: kept.minutes ?? undefined, buffer: kept.buffer ?? undefined, ...(kept.trailing?{trailing:kept.trailing}:{}) });
      return result('merged', { into: kept.id, action: kept.action, threshold: kept.threshold, minutes: kept.minutes ?? undefined, buffer: kept.buffer ?? undefined, ...(kept.trailing?{trailing:kept.trailing}:{}) });
    }
    if (add || replacingStop) {
      let finish;
      const extra = { mode: intent.mode, controller: new AbortController(), done: new Promise(resolve => { finish = resolve; }) };
      const kept = running;
      addon = extra;
      try {
        const status = await execute(intent, receivedAt, extra, undefined, undefined, fixed);
        if (add) return result(status, { stopKept: kept.id });

        if (['simulated','fill-verified'].includes(status)) {
          kept.superseded = true;
          kept.controller.abort();
        }
        return finishClose(status);
      }
      finally { addon = undefined; lockSeenAt = null; finish(); }
    }
    if (victim) {
      handoff = true;
      victim.superseded = true;
      victim.controller.abort();
      await victim.done;
      handoff = false;
      if (closed || !connected()) return finishClose('disconnected');
      if (needsReconciliation) return finishClose('reconcile');
      if (now() >= intent.expiresAt) return finishClose('expired');
    }
    return run();
    async function run(lateQuantity) {
      let done;
      const task = { mode: intent.mode, controller: new AbortController(), done: new Promise(resolve => { done = resolve; }) };
      running = task;
      try {
        const status = lateQuantity ? 'fill-verified' : await execute(intent, receivedAt, task, undefined, undefined, fixed);
        if (claim.held) { maxBusy = false; claim.held = false; }

        if (status === 'reconcile' && intent.stopAfter) unresolvedOrder.resume = quantity => {
          if (now() < intent.stopAfter.expiresAt) void run(quantity);
          else result('fill-verified', {stopId:intent.stopAfter.id,stopStatus:'expired'});
        };
        if (!intent.stopAfter || !['simulated', 'fill-verified'].includes(status)) return finishClose(status);
        const stopStatus = await execute({ ...intent.stopAfter, mode: intent.mode }, now(), task, intent.id, lateQuantity ?? task.quantity);
        return result(status, { stopId: intent.stopAfter.id, stopStatus });
      } finally { running = undefined; lockSeenAt = null; done(); }
    }
  }

  const status = () => ({ reconcile: needsReconciliation, rule: running ? { id: running.id, action: running.action, threshold: running.threshold, ...(running.minutes ? { minutes: running.minutes } : {}), ...(running.buffer ? { buffer: running.buffer } : {}),
    ...(running.blockedReason ? { blockedReason: running.blockedReason } : {}),

    ...(running.waitingBars ? { waitingBars: true } : {}), ...(running.flatStandby ? { flatStandby: true, standby: 'Flat standby: there is no position now; the stop becomes active automatically when a position appears' } : {}), ...(running.trailing ? {trailing:running.trailing}:{}), reference: running.reference, quantity: running.quantity, triggered: running.triggered === true, ...(running.resting ? { resting: true } : {}) } : null });

  function changePage(label, change, { limitMs = pageChangeLimitMs, confirm, confirmEveryMs = pageConfirmEveryMs, verifyAfterMs = pageVerifyAfterMs, requirePosition = false } = {}) {
    if (closed || !connected()) return { status: 'deferred', why: 'disconnected' };

    const idle = running && (running.resting || (watchers.has(running.action) && !running.triggered));
    if ((running && !idle) || addon || handoff || entering > (running ? 1 : 0)) return { status: 'deferred', why: 'trading' };
    if (unsettled() || staleSteps > 0 || checking) return { status: 'deferred', why: 'settling' };
    const seconds = Math.round(limitMs / 1000);
    let halted = null, giveUp, timer, phase = 'changing', reported = false, report;
    const step = fn => {
      if (halted) return Promise.reject(Object.assign(Error(halted), { halted: true }));
      const going = Promise.resolve().then(fn), settled = going.then(() => {}, () => {});
      unsettledSteps++; staleSteps++;
      settled.then(() => { unsettledSteps--; staleSteps--; });
      return going;
    };
    const stopped = new Promise((_, reject) => { giveUp = reason => { if (halted) return; halted = reason; reject(Error(reason)); }; });
    stopped.catch(() => {});
    const mine = pageBusy = { label, ok: false, uncertain: null, since: Date.now(), stop: reason => giveUp(reason), done: null };
    mine.done = new Promise(resolve => { report = value => { if (!reported) { reported = true; resolve(value); } }; });
    const unconfirmed = why => ({ ok: false, uncertain: true, reason: `${why}: the browser may navigate late; new web-route rules and orders are not accepted for now (API ones work as usual) until the new page has loaded and been re-checked` });

    const onLimit = () => {
      if (phase === 'verifying') giveUp(`Trading page: ${label} has not passed its check after ${seconds} s (actions already sent to the page cannot be recalled and may arrive late)`);
      else report(unconfirmed(`Trading page: ${label} was sent but after ${seconds} s it is still not confirmed complete`));
    };
    timer = setTimeout(onLimit, limitMs);
    const work = pageScope.run(true, async () => {
      try { await step(() => change({ deadline: Date.now() + limitMs })); }
      catch (error) {
        if (error?.uncertain !== true || typeof confirm !== 'function') throw error;
        phase = 'uncertain'; mine.uncertain = error.message;
        report(unconfirmed(`Trading page: ${label} was sent but is not confirmed complete (${error.message})`));
        const uncertainSince = Date.now();
        for (;;) {
          if (halted) throw Error(halted);
          let ok = false;
          try { ok = await step(() => confirm()) === true; } catch (again) { if (again.halted) throw again; }
          if (ok) break;

          if (Date.now() - uncertainSince >= verifyAfterMs) {
            try {
              const page = await step(() => direct('state', 'buy', { web: true }));
              if (Number.isSafeInteger(page?.working)) {
                log({ event: 'restore', kind: 'reload-verified', symbol, message: `Trading page: ${label} was sent but after ${Math.round((Date.now() - uncertainSince) / 1000)} s it was still not confirmed complete; the page was read once on purpose (account, symbol, positions table and order book are all readable) and is being re-checked` });
                break;
              }
            } catch (again) { if (again.halted) throw again; }
          }
          await Promise.race([sleep(confirmEveryMs), stopped]);
        }
        mine.uncertain = null;
      }
      phase = 'verifying';
      if (reported && !halted) { clearTimeout(timer); timer = setTimeout(onLimit, limitMs); }
      let last = null;
      while (!halted && connected()) {
        try {
          const page = await repaired('state', 'buy', { web: true }, (...args) => step(() => direct(...args)));

          if (requirePosition && (!Number.isSafeInteger(page.positionQuantity) || (page.positionAssumed && page.verificationStatus !== 'conflict') || !Number.isSafeInteger(page.working))) throw Error('The position or open orders are still unknown after switching back');
          return page;
        }
        catch (error) { if (error.halted) throw error; last = error; }
        await sleep(500);
      }
      throw last ?? Error('Lost connection to the trading page');
    });
    work.catch(() => {});
    const settled = Promise.race([work, stopped]).then(page => { mine.ok = true; return { ok: true, positionQuantity: page.positionQuantity, working: page.working, navigationReady: true, pagePosition: page.pagePosition ?? page.positionQuantity, brokerPosition: page.brokerPosition ?? null, source: page.source ?? 'web', observedAt: page.observedAt ?? now(), verificationStatus: page.verificationStatus ?? 'unknown' }; },
      error => ({ ok: false, reason: error.message }))
      .finally(() => { clearTimeout(timer); halted ??= 'already ended'; if (pageBusy === mine) pageBusy = null; });
    mine.released = settled.then(() => {}, () => {});
    settled.then(report);
    return { status: 'started', done: mine.done, settled };
  }

  const pageHold = () => (pageBusy?.uncertain ? { label: pageBusy.label, uncertain: pageBusy.uncertain, since: pageBusy.since } : null);

  const ordering = () => Boolean(checking || pageBusy || handoff || (addon && !addon.resting) || (running && !running.resting && (running.triggered || !watchers.has(running.action))));
  return { dispatch, status, ordering, reconcile: unlock, changePage, pageHold, shutdown: () => { closed = true; shuttingDown = true; giveWayStop?.(); pageBusy?.stop('the backend is shutting down'); running?.controller.abort(); addon?.controller.abort(); }, requiresReconciliation: () => needsReconciliation };
}

module.exports = { createResident, regularSession, validateIntent };
