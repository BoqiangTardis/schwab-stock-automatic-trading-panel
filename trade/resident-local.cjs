'use strict';

const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { randomUUID } = require('node:crypto');

const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const defaultDir = path.join(__dirname, '../output/price_alert/resident-events');
const ROTATE_BYTES = 2 * 1024 * 1024;
const WATCHERS = { 'trailing-stop':'Percent trailing stop', 'stop-one': 'Price stop', 'lower-low': '3-min low stop', 'breakout-one': 'Breakout buy' };
const watcherName = rule => (rule.action === 'lower-low' ? `${rule.minutes ?? 3}-min low stop` : WATCHERS[rule.action]);

function eventWriter(channel, dir = defaultDir, sessionId = randomUUID()) {
  if (!/^[a-z0-9-]{1,32}$/.test(channel)) throw Error('invalid channel');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, channel + '.jsonl');
  return data => {
    const row = { ...data, sessionId, pid: process.pid, loggedAt: new Date().toISOString() };
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
    return row;
  };
}

function rotate(channel, dir) {
  const file = path.join(dir, channel + '.jsonl');
  try {
    if (fs.statSync(file).size > ROTATE_BYTES) fs.renameSync(file, path.join(dir, `${channel}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`));
  } catch {   }
}

function discordNotify(text) {
  const python = process.env.TRADINGSYS_NOTIFY_PYTHON || '<<NOTIFY_PYTHON_EXE>>';
  const script = process.env.TRADINGSYS_NOTIFY_SCRIPT || '<<NOTIFY_SCRIPT_PATH>>';
  if (process.env.TRADINGSYS_NOTIFY === '0' || !fs.existsSync(python) || !fs.existsSync(script)) return;
  try { spawn(python, ['-I', script, text], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}).unref(); }
  catch {   }
}

function createNotifier(notify, options = {}) {
  const rules = new Map();
  let symbol = '', routeWarnedAt = -Infinity;
  const pageWarned = new Map();
  let held = null, account = null;
  const money = v => Math.abs(v).toFixed(2);
  const pct = v => `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(2)}%`;

  const realized = (quantity, cost, got) => {
    if (!cost || !(cost.averagePrice > 0) || !Number.isFinite(got) || !Number.isSafeInteger(quantity) || quantity <= 0) return null;
    const basis = cost.averagePrice * quantity;
    const pnl = Math.round((got - basis) * 100) / 100;
    return { pnl, pct: pnl / basis * 100 };
  };

  const proceedsOf = (quantity, fill) => {
    if (!fill || !(fill.price > 0) || !Number.isSafeInteger(quantity) || quantity <= 0) return null;
    if (Number.isFinite(fill.net)) return { got: fill.net, byPrice: false };
    if (fill.quantity !== undefined && fill.quantity !== null && fill.quantity !== quantity) return null;
    return { got: Math.round(fill.price * quantity * 100) / 100, byPrice: true };
  };
  const BY_PRICE = ', based on fill price, before fees';
  const filledText = (rule, quantity, cost, fill) => {
    const how = rule.market ? 'market order' : rule.limit ? `limit ${rule.limit}` : '';
    let text = `Filled${fill ? `, avg price ${fill.price.toFixed(2)}${how ? ` (${how})` : ''}` : how ? ` (${how})` : ''}.`;
    if (side(rule) !== 'Sell' || !Number.isSafeInteger(quantity) || quantity <= 0) return text;
    if (!cost) return `${text} Position cost was not available, so P&L was not calculated.`;
    const got = proceedsOf(quantity, fill);
    const result = got ? realized(quantity, cost, got.got) : null;
    if (!result) return `${text} The actual fill price was not found, so P&L was not calculated (position cost ${cost.averagePrice.toFixed(2)}).`;

    return `${text} This trade ${result.pnl > 0 ? 'gained' : result.pnl < 0 ? 'lost' : 'broke even'} ${money(result.pnl)} USD (${result.pnl === 0 ? '0.00%' : pct(result.pct)}${got.byPrice ? BY_PRICE : ''}), position cost ${cost.averagePrice.toFixed(2)}.`;
  };

  const orders = new Map();
  const DETAIL_NAMES = { 'buy-one': 'Buy', 'breakout-one': 'Breakout buy', 'close-all': 'Sell all', 'stop-one': 'Price stop sell' };
  const signed = (v, digits = 2) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;

  const costOf = quantity => (held && held.symbol === symbol && Number.isSafeInteger(quantity) && quantity > 0 && held.quantity >= quantity
    ? { symbol: held.symbol, quantity: held.quantity, averagePrice: held.averagePrice } : null);
  const fillDetail = (event, order, sideNow, quantity, cost, fill, sym) => {
    const action = order?.action ?? event.action ?? '';
    const name = action === 'lower-low' ? `${order?.minutes ?? event.minutes ?? 3}-min low stop sell` : DETAIL_NAMES[action] ?? (sideNow === 'buy' ? 'Buy' : 'Sell');
    const price = fill && fill.price > 0 ? fill.price : null;
    const orderId = order?.orderId ?? (price !== null && fill.orderId ? String(fill.orderId) : null);
    const detail = { id: event.id, action, symbol: sym, mode: 'live', side: sideNow, quantity: quantity ?? null, price, ...(orderId ? { orderId } : {}),
      ...(order?.market ? { orderType: 'market' } : order?.limit ? { orderType: 'limit', limit: order.limit } : {}) };
    let text = `Fill details: ${name}${Number.isSafeInteger(quantity) ? ` ${quantity} shares` : ''}, ${price === null ? 'avg fill price unknown (this trade was not found in the broker\'s fill records)' : `avg fill price ${price.toFixed(2)}`}`;
    if (sideNow === 'sell') {
      const got = price === null ? null : proceedsOf(quantity, fill);
      const result = got ? realized(quantity, cost, got.got) : null;

      Object.assign(detail, { cost: cost ? cost.averagePrice : null, net: price === null ? null : Number.isFinite(fill.net) ? fill.net : null,
        ...(result && got.byPrice ? { proceeds: got.got, pnlBasis: 'fill-price' } : {}),
        pnl: result ? result.pnl : null, pnlPct: result ? Math.round(result.pct * 100) / 100 : null });
      if (result) text += `, cost ${cost.averagePrice.toFixed(2)}, this trade ${result.pnl > 0 ? 'gained' : result.pnl < 0 ? 'lost' : 'broke even'} ${signed(result.pnl)} USD (${signed(result.pct)}%${got.byPrice ? BY_PRICE : ''})`;
      else text += cost ? `, cost ${cost.averagePrice.toFixed(2)}, P&L not calculated` : ', cost unknown (the average price before the sale was not available), P&L not calculated';
    }
    return { ...detail, message: text };
  };

  const describe = rule => `${symbol} ${watcherName(rule)}${rule.threshold ? `${rule.action === 'lower-low' ? ' + price stop' : ''} ${rule.threshold}` : ''}`;
  const side = rule => (rule.action === 'breakout-one' ? 'Buy' : 'Sell');
  const finish = (id, status) => {
    const rule = rules.get(id);
    if (!rule) return;
    rules.delete(id);
    if (rule.done || status === 'superseded' || status === 'cancelled') return;

    if (options.autoRestart && /^disconnected/.test(status ?? '')) return;
    const what = describe(rule);
    if (status === 'reconcile') notify(`[Trading Panel] ${what} triggered and was sent, but no fill confirmed within 30 seconds. Check open orders and position at the broker.`);
    else if (rule.triggered || rule.error) notify(`[Trading Panel] ${what} triggered but no order was placed: ${rule.error || status}.${side(rule) === 'Sell' ? ' The position has no stop protection.' : ''}`);
    else if (/expired/.test(status)) notify(`[Trading Panel] ${what} lapsed without triggering.`);
    else notify(`[Trading Panel] ${what} is no longer active (${status}).`);
  };
  const feed = event => {
    const rule = rules.get(event.id);
    switch (event.event) {
      case 'ready': symbol = event.symbol; if (held?.symbol !== symbol) held = null; break;
      case 'received':
        if (WATCHERS[event.action]) rules.set(event.id, { action: event.action, threshold: event.threshold, minutes: event.minutes });
        if (typeof event.id === 'string' && typeof event.action === 'string') {
          orders.set(event.id, { action: event.action, minutes: event.minutes });
          if (orders.size > 200) orders.delete(orders.keys().next().value);
        }
        break;
      case 'merged':
        if (rule) Object.assign(rule, { action: event.action, threshold: event.threshold ?? rule.threshold, minutes: event.minutes ?? rule.minutes });
        if (orders.has(event.id)) Object.assign(orders.get(event.id), { action: event.action ?? orders.get(event.id).action, minutes: event.minutes ?? orders.get(event.id).minutes });
        break;
      case 'signal': if (rule) { rule.triggered = true; rule.by = event.trigger === 'trailing' ? 'Percent trailing stop' : event.trigger === 'price' ? 'Price stop' : event.trigger === 'lower-low' && rule.threshold ? `${rule.minutes ?? 3}-min low` : ''; } break;
      case 'dispatched': {
        const sent = { quantity: event.quantity, limit: event.limit, market: event.orderType === 'market', dispatchedAt: Date.parse(event.at ?? event.loggedAt ?? '') || Date.now() };
        if (rule) Object.assign(rule, sent);
        const order = orders.get(event.id);
        if (order && event.simulated !== true) {
          const sideNow = ['buy', 'sell'].includes(event.side) ? event.side : ['buy-one', 'breakout-one'].includes(order.action) ? 'buy' : 'sell';

          Object.assign(order, sent, { side: sideNow, symbol, account,
            orderId: event.orderId !== undefined && event.orderId !== null && event.orderId !== '' ? String(event.orderId) : null,
            clickedAt: Number.isSafeInteger(event.sendButtonCalledAt) ? event.sendButtonCalledAt : null,
            cost: sideNow === 'sell' ? costOf(event.quantity) : null });
        }
        break;
      }
      case 'error': if (rule) rule.error = event.message; break;
      case 'unfilled': if (rule) rule.error = event.message; break;
      case 'rearmed': if (rule) { rule.triggered = false; rule.error = undefined; } break;

      case 'pending': notify(`[Trading Panel] ${symbol || event.symbol} ${event.message}`); break;

      case 'orderRoute': {
        const at = Date.parse(event.loggedAt ?? '') || Date.now();
        if (event.fallback && at - routeWarnedAt >= 7200000) { routeWarnedAt = at; notify(`[Trading Panel] ${symbol || event.symbol} ${event.message}.`); }
        break;
      }
      case 'warning':
        if(event.direct && /^TRAILING_/.test(event.code??'')) { notify(`[Trading Panel] ${event.message}`); break; }

        if (event.code === 'LOGGED_OUT') { notify(`[Trading Panel] ${event.message}.`); break; }

        if (['MAX_PARTIAL', 'MAX_UNVERIFIED'].includes(event.code) && event.direct === true) { notify(`[Trading Panel] ${symbol || event.symbol} ${event.message}.`); break; }

        if (!rule && event.code === 'PAGE' && event.direct === true) {
          const key = String(event.id ?? event.key ?? 'page'), at = Date.parse(event.loggedAt ?? '') || Date.now();
          if (at - (pageWarned.get(key) ?? -Infinity) >= 600000) {
            pageWarned.set(key, at);
            if (pageWarned.size > 200) pageWarned.delete(pageWarned.keys().next().value);
            notify(`[Trading Panel] ${symbol || event.symbol} ${event.message}.`);
          }
          break;
        }

        if (rule && ['PAGE', 'POSITION_UNKNOWN_STOP', 'LOWER_LOW_CONFIRM', 'LOWER_LOW_FEED', 'LOWER_LOW_STALE', 'LOWER_LOW_BLIND', 'TRAILING_FEED', 'STOP_RETRY'].includes(event.code)) {
          rule.warned ??= {};
          const at = Date.parse(event.loggedAt ?? '') || Date.now();

          if (event.code === 'LOWER_LOW_STALE' ? rule.warned[event.code] === undefined : at - (rule.warned[event.code] ?? -Infinity) >= 600000) {
            rule.warned[event.code] = at;
            notify(event.code === 'STOP_RETRY' ? `[Trading Panel] ${describe(rule)} ${event.message}.` : `[Trading Panel] ${describe(rule)} is still waiting, but ${event.code === 'PAGE' ? '' : rule.action === 'lower-low' && rule.threshold ? `${rule.minutes ?? 3}-min low part is not working now (the price stop works as usual): ` : 'it is not working now: '}${event.message}.`);
          }
        }
        break;
      case 'fillVerified': {
        const order = orders.get(event.id);
        if (rule) rule.done = true;
        if (!rule && !(order && options.logFill)) break;
        const snap = order?.symbol ? order : null;

        const quantity = event.partial === true && Number.isSafeInteger(event.quantity) ? event.quantity : snap ? snap.quantity : event.quantity ?? rule?.quantity ?? order?.quantity;
        const sideNow = snap?.side ?? (rule ? (side(rule) === 'Sell' ? 'sell' : 'buy') : ['buy', 'sell'].includes(event.side) ? event.side : ['buy-one', 'breakout-one'].includes(order.action) ? 'buy' : 'sell');
        const sym = snap?.symbol ?? symbol, tail = snap?.account ?? account;
        const head = rule ? `[Trading Panel] ${describe(rule)} triggered${rule.by ? ` (${rule.by} came first)` : ''}: ${side(rule)} ${quantity ?? ''} shares. ` : '';

        const cost = sideNow === 'sell' && snap?.cost && snap.cost.symbol === sym && snap.cost.quantity >= quantity ? snap.cost : null;
        const report = fill => {
          if (rule) notify(head + filledText(rule, quantity, cost, fill));
          if (order && options.logFill) { try { options.logFill(fillDetail(event, order, sideNow, quantity, cost, fill, sym)); } catch {   } }
        };

        if (!options.lookupFill || !Number.isSafeInteger(quantity) || !snap || (!snap.orderId && snap.clickedAt === null)) { report(null); break; }
        const until = Date.parse(event.at ?? event.loggedAt ?? '') || Date.now();
        Promise.resolve()
          .then(() => options.lookupFill({ symbol: sym, tail, side: sideNow, quantity, orderId: snap.orderId, since: snap.clickedAt ?? snap.dispatchedAt, until }))
          .catch(() => null)
          .then(report)
          .catch(() => {   });
        break;
      }
      case 'result':

        for (const [id, status] of [[event.id, event.status], [event.stopId, event.stopStatus]]) {
          if (!id) continue;
          orders.delete(id);
          if (Array.isArray(event.carrying) && event.carrying.includes(id)) rules.delete(id); else finish(id, status);
        }
        break;
      case 'shutdownRequested': rules.clear(); break;
      case 'switchRequested': rules.clear(); break;

      case 'executorRestarting': rules.clear(); break;
      case 'fatal':
        if (options.autoRestart) { rules.clear(); break; }

      case 'serviceStopped':
        if (rules.size) notify(`[Trading Panel] The executor exited; ${[...rules.values()].map(describe).join(', ')} no longer active.${event.message ? ' Reason: ' + event.message : ''}`);
        rules.clear();
        break;
    }
  };

  feed.status = s => {
    if (typeof s?.account === 'string') account = s.account;
    if (s?.symbol && s.symbol !== held?.symbol) held = null;
    if (s?.averagePrice > 0 && Number.isSafeInteger(s.positionQuantity) && s.positionQuantity > 0) {
      held = { symbol: s.symbol, quantity: s.positionQuantity, averagePrice: s.averagePrice };
    } else if (Number.isSafeInteger(s?.positionQuantity) && s.positionQuantity !== held?.quantity) held = null;
  };
  return feed;
}

function idleHeartbeat(s, now) {
  return Number.isSafeInteger(s?.sampledAt) && s.sampledAt <= now && now - s.sampledAt <= 10000 &&
    s.page === 'ok' && s.positionStatus === 'verified-flat' && s.positionQuantity === 0 &&
    s.working === 0 && s.otherWorking === 0 && s.rule === null && s.reconcile === false;
}

function serve(channel, exe, args, options = {}) {
  const cwd = __dirname, dir = options.dir || defaultDir, sessionId = randomUUID();
  rotate(channel, dir);
  const write = eventWriter(channel, dir, sessionId);
  const statusFile = path.join(dir, channel + '.status.json');

  const { pinnedSymbols, pinnedSymbolOf, channelFile } = require('./channels.cjs');
  const pinned = options.pinned ?? pinnedSymbols();
  const pinnedTo = pinnedSymbolOf(channel, pinned);
  const authority = require('./pending-authority.cjs').createAuthority(dir, channelFile('delivery-pending', channel, pinned));

  const notifier = createNotifier(options.notify || (() => {}), { lookupFill: options.lookupFill, autoRestart: Boolean(options.autoRestart),
    logFill: options.lookupFill ? detail => emit({ event: 'fillDetail', ...detail }) : undefined });
  const service = new EventEmitter();
  service.once('exit',()=>authority.close());
  const pending = new Map();
  let child = null, live = args, bridge = null, ending = false, uncertain = false, delivering = false, stopOnReceipt = false, reaper = null;
  let ready = false, switching = null, browser = null;
  const grace = options.exitGraceMs ?? 5000;

  const restartPlan = options.autoRestart ? { delaysMs: [30000, 60000, 120000, 300000], stableMs: 300000, warnAfter: 3, ...(options.autoRestart === true ? {} : options.autoRestart) } : null;
  let alive = false, restarting = false, restartTimer = null, restartFails = 0, restartWarned = false, readyAt = null, lastFatal = null, reported = false;

  const notify = options.notify || (() => {});
  const STOPS = new Set(['stop-one', 'lower-low','trailing-stop']);
  const { validRef } = require('./lower-low.cjs');
  let watchedRuleId = null;
  const watcherId = r => typeof r?.id === 'string' && Object.hasOwn(WATCHERS, r.action) && !r.triggered ? r.id : null;
  const rules = new Map();
  let sessionEnd = null, symbolNow = null, rollTimer = null, carry = null, carrying = null;
  let marked = [];

  const armedFile = options.armedFile ?? (dir === defaultDir ? path.join(dir, '..', channelFile('armed-stop', channel, pinned)) : null);
  let keep = null, everReady = false, stopSaveError = null, parked = null;
  const label = kind => (kind === 'restart' ? 'Backend restart' : '20:00 ET rollover');

  const endedIds = new Set(), firedRules = new Map();
  function writeArmed(rule) {
    const temp = `${armedFile}.${process.pid}.tmp`;
    const { id, action, threshold, limit, expiresAt, minutes, buffer, trailing, lowerRef, triggered, triggeredAt, prevId } = rule;

    fs.writeFileSync(temp, JSON.stringify({ symbol: symbolNow, sessionEnd, savedAt: Date.now(), rule: { id, action, threshold, limit, expiresAt, minutes, buffer, trailing, lowerRef, ...(prevId ? { prevId } : {}), ...(triggered ? { triggered: true, triggeredAt: triggeredAt ?? null } : {}) } }));
    fs.renameSync(temp, armedFile);
  }
  function persistArmed() {
    if (!armedFile) return;
    if (ending) {
      try {
        const saved = JSON.parse(fs.readFileSync(armedFile, 'utf8'));
        const id = saved?.rule?.id, fired = typeof id === 'string' ? firedRules.get(id) : undefined;
        if (typeof id === 'string' && endedIds.has(id)) fs.rmSync(armedFile, { force: true });
        else if (fired && saved.rule.triggered !== true) writeArmed(fired);
      } catch {   }
      return;
    }
    const rule = [...rules.values()].at(-1) ?? carry ?? carrying?.rule ?? keep;
    try {
      if (!rule || !symbolNow) { fs.rmSync(armedFile, { force: true }); return; }
      writeArmed(rule);
      stopSaveError = null;
    } catch(error) {
      const message='The stop state was not saved; it may not be restored after a restart';
      if(!stopSaveError) { emit({event:'warning',code:'STOP_SAVE',direct:true,message,reason:error.message}); try { (options.notify || (()=>{}))(`[Trading Panel] ${message}`); } catch {} }
      stopSaveError=message;
    }
  }

  function restoreArmed(readyEvent, given) {
    if ((!armedFile && !given) || readyEvent.mode !== 'live') return;
    let saved = given;
    if (!saved) { try { saved = JSON.parse(fs.readFileSync(armedFile, 'utf8')); } catch { return; } }
    const rule = saved?.rule;
    const drop = (message, warn, extra = {}) => {
      if (!given && armedFile) { try { fs.rmSync(armedFile, { force: true }); } catch {   } }
      emit({ event: 'carrySkipped', from: rule?.id ?? null, restart: true, message, ...extra });
      if (warn) notify(`[Trading Panel] ${message}.`);
    };
    if (!rule || !STOPS.has(rule.action) || typeof rule.id !== 'string' || !Number.isSafeInteger(rule.expiresAt)) { drop('Backend restart: the saved stop record is unreadable; not restored'); return; }
    const was = `${saved.symbol} ${describe(rule).slice((symbolNow ?? '').length).trim()}`;
    if (!Number.isSafeInteger(saved.savedAt) || Date.now() - saved.savedAt > 86400000) { drop(`Backend restart: ${was} was set more than 24 hours ago; not restored`, true); return; }

    if (saved.symbol !== symbolNow) {
      if (rule.triggered !== true) parked = saved;
      drop(`Backend restart: the last waiting stop was ${was}, this time the symbol is ${symbolNow}; not restored. If ${saved.symbol} still has a position, it has no stop protection now${rule.triggered !== true ? ` (switching back to ${saved.symbol} offers a one-click restore)` : ''}`, true,
        rule.triggered !== true ? { resumable: { symbol: saved.symbol, action: rule.action, threshold: rule.threshold ?? null, minutes: rule.minutes ?? null } } : {});
      return;
    }
    if (rule.triggered === true) { drop(`Backend restart: ${was} had already triggered (the sell order may have been sent, its fill is not verified); not restored automatically. Check the position and orders, then set it again`, true); return; }

    if (readyEvent.positionQuantity === 0) { drop(`Backend restart: ${was} was not restored: there is no position now`); return; }

    const untilEnd = Number.isSafeInteger(saved.sessionEnd) && rule.expiresAt >= saved.sessionEnd;
    const expiresAt = untilEnd ? readyEvent.sessionEnd : rule.expiresAt;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() + 5000) {

      if (untilEnd && canRoll()) { carry = { ...rule, restoreAfterRoll: true }; return; }
      drop(`Backend restart: ${was} is past its validity period; not restored`, true);
      return;
    }
    const lowerRef = saved.sessionEnd === readyEvent.sessionEnd && validRef(rule.lowerRef, Date.now()) ? rule.lowerRef : undefined;
    sendRestored({ ...rule, lowerRef }, expiresAt, readyEvent);
  }
  function sendRestored(rule, expiresAt, readyEvent) {
    keep = null;
    const confirmed = Number.isSafeInteger(readyEvent.brokerPosition) && readyEvent.brokerPosition > 0;

    const migrate = authority.startedEmpty() && !authority.snapshot().records[`${symbolNow}:stop`];
    sendCarry(rule, expiresAt, confirmed ? '' : ' (position not confirmed by the Schwab API: armed only; no sell order is sent until the API confirms a long position)', 'restart', !confirmed, migrate);
  }
  const describe = r => `${symbolNow ?? ''} ${r.action === 'lower-low' ? (r.threshold ? `${r.minutes ?? 3}-min low stop + price stop ${r.threshold}` : `${r.minutes ?? 3}-min low stop`) : `Price stop ${r.threshold}`}`.trim();
  const canRoll = () => Boolean(options.switchArgs) && sessionEnd !== null && !ending;

  const endsWithSession = (rule, status) => canRoll() && !rule.triggered && /^(expired|disconnected)/.test(status ?? '') &&
    rule.expiresAt >= sessionEnd && Date.now() >= sessionEnd - 2000;

  let mend = null;
  const mendEvery = () => options.carryRetryMs ?? 60000;

  const hopeless = reason => /no long position|\bno position\b|position does not permit|disconnected evidence|pending/i.test(String(reason ?? ''));
  function stopMend(why) {
    if (!mend) return;
    clearTimeout(mend.timer);
    const m = mend; mend = null;
    if (why) emit({ event: 'carryRetryStopped', from: m.rule.id, message: `No longer auto-retrying to restore ${describe(m.rule)}: ${why}` });
  }
  function scheduleMend(ms = mendEvery()) {
    if (!mend) return;
    clearTimeout(mend.timer);
    mend.timer = setTimeout(mendNow, ms);
    mend.timer.unref?.();
  }
  function mendNow() {
    const m = mend;
    if (!m) return;
    m.timer = null;
    if (ending) return;
    if (symbolNow && symbolNow !== m.symbol) { stopMend(`now watching ${symbolNow}`); return; }
    if (Date.now() >= m.expiresAt - 5000) { stopMend('the validity period of this stop (end of session) is over'); return; }
    if (!ready || switching || restarting || carrying) { scheduleMend(); return; }
    const armed = m.armedId ? rules.get(m.armedId) : null;
    if (m.armedId && (!armed || armed.triggered)) { stopMend('the price stop restored first is no longer waiting'); return; }
    const record = authority.snapshot().records[`${m.symbol}:stop`];
    let how;
    if (armed) how = record?.id === armed.id && record.received && !record.triggered && !record.disconnected ? 'merge' : null;
    else if (!record) how = 'fresh';
    else how = record.id === m.lastId && record.disconnected && !record.triggered && !record.filled ? 'replace' : null;
    if (!how) { stopMend('the pending-confirmation record holds another stop (it may have triggered, or its sell is pending verification); by rule it is not resent automatically'); return; }
    m.attempts = (m.attempts ?? 0) + 1;
    sendCarry(m.rule, m.expiresAt, ` (auto-retry ${m.attempts})`, m.kind, m.unverified, true, { retry: true, into: how === 'merge' ? armed.id : undefined, replaceId: how === 'replace' ? m.lastId : undefined });
  }

  function mended(how) {
    const m = mend;
    if (!m) return;
    clearTimeout(m.timer); mend = null;
    const text = `${label(m.kind)}: the stop that was not carried over, ${describe(m.rule)}, has been restored automatically (${how})`;
    emit({ event: 'carryMended', from: m.rule.id, message: text });
    if (m.told) notify(`[Trading Panel] ${text}; the position has stop protection again.`);
  }

  function track(event) {
    const rule = typeof event.id === 'string' ? rules.get(event.id) : undefined;
    switch (event.event) {
      case 'received':
        if (watcherId(event)) watchedRuleId = event.id;
        if (STOPS.has(event.action) && event.mode === 'live' && Number.isSafeInteger(event.expiresAt)) {
          const lowerRef = event.action === 'lower-low' && validRef(event.lowerRef, Date.now()) ? event.lowerRef : undefined;
          rules.set(event.id, { id: event.id, action: event.action, threshold: event.threshold ?? null, limit: event.limit ?? null, expiresAt: event.expiresAt, minutes: event.minutes ?? null, buffer: event.buffer ?? null, trailing: event.trailing ?? null, lowerRef });
          keep = null;
          if (carry?.restoreAfterRoll) carry = null;
        }
        if (carrying && event.id === carrying.id) {
          const got = carrying; carrying = null;
          if (mend && got.partial) { mend.armedId = got.id; mend.lastId = got.id; scheduleMend(); }
          else if (mend && got.retry) mended('re-armed');
        } else if (STOPS.has(event.action) && mend) stopMend('a new stop was set manually');
        return null;
      case 'trailing': if(rule) rule.trailing=event.trailing; return null;
      case 'reference':
        if (rule?.action === 'lower-low' && validRef(event.lowerRef, Date.now())) rule.lowerRef = event.lowerRef;
        return null;
      case 'merged':

        if (rule) { rule.action = event.action; if(event.trailing) rule.trailing=event.trailing; if (event.threshold !== undefined && event.threshold !== null) rule.threshold = event.threshold; if (event.minutes) rule.minutes = event.minutes; if (event.buffer) rule.buffer = event.buffer; }
        if (carrying && event.by === carrying.id) { carrying = null; mended('merged into the waiting price stop'); }
        return null;
      case 'fillVerified': if(event.side==='sell' && event.partial!==true) { endedIds.add(event.id); firedRules.delete(event.id); rules.delete(event.id); if(keep?.id===event.id)keep=null; if(carry?.id===event.id)carry=null; if(carrying?.rule?.id===event.id)carrying=null; stopMend('a sell order filled'); } return null;
      case 'signal':
        if (watchedRuleId === event.id) watchedRuleId = null;
        if (rule) { rule.triggered = true; rule.triggeredAt = Date.now(); firedRules.set(rule.id, rule); }
        stopMend('a rule triggered'); return null;

      case 'rearmed':
        if (rule) { rule.triggered = false; firedRules.delete(rule.id); watchedRuleId = watcherId(rule); }
        else if (watcherId(event)) watchedRuleId = event.id;
        return null;
      case 'result': {
        let after = null;
        for (const [id, status] of [[event.id, event.status], [event.stopId, event.stopStatus]]) {
          if (typeof id !== 'string') continue;
          if (watchedRuleId === id) watchedRuleId = null;
          if (carrying && id === carrying.id) { const failed = carrying; carrying = null; after = () => carryFailed(failed, event.reason || status); }
          const r = rules.get(id);
          if (!r) continue;
          if (endsWithSession(r, status)) { (event.carrying ??= []).push(id); marked.push(r); }
          else {
            rules.delete(id);
            if (mend?.armedId === id) stopMend(`the price stop restored first has ended (${status})`);

            if (/^disconnected/.test(status ?? '') || status === 'reconcile') keep = r;
            else endedIds.add(id);
          }
        }
        return after;
      }
      default: return null;
    }
  }
  function scheduleRoll() {
    clearTimeout(rollTimer); rollTimer = null;
    if (!options.switchArgs || sessionEnd === null) return;
    const wait = sessionEnd - Date.now() + (options.rolloverDelayMs ?? 1000);
    if (wait <= 2147483647) rollTimer = setTimeout(roll, Math.max(0, wait));
  }

  function giveUp(reason) {
    const lost = marked.at(-1);
    marked = [];
    if (!lost) return;
    const text = `20:00 ET rollover did not complete (${reason}); ${describe(lost)} ended and was not carried over: the position has no stop protection now, set it again`;
    emit({ event: 'carryFailed', from: lost.id, message: text });
    notify(`[Trading Panel] ${text}.`);
  }
  function roll() {
    rollTimer = null;
    if (ending || switching) return;
    if (restarting) return;
    if (!canRoll() || !ready) { giveUp('the backend is not ready'); return; }

    if (pending.size || [...rules.values()].some(r => r.triggered)) { rollTimer = setTimeout(roll, 250); return; }
    carry = [...rules.values()].filter(r => !r.triggered && r.expiresAt >= sessionEnd).at(-1) ?? carry;
    rules.clear();
    marked = [];
    switchTo({ id: null, symbol: symbolNow }, true);
  }

  function sendCarry(rule, expiresAt, note = '', kind = 'rollover', unverified = false, fresh = false, how = {}) {
    const id = `${rule.id.slice(0, 48)}-n${Date.now().toString(36)}${how.retry ? Math.random().toString(36).slice(2, 5) : ''}`;
    const intent = { id, ...(rule.trailing ? {trailing:rule.trailing,...(rule.action==='trailing-stop'?{percent:rule.trailing.percent}:{})}:{}), action: rule.action, mode: 'live', symbol: symbolNow, expiresAt, ...(rule.threshold ? { threshold: rule.threshold } : {}), ...(rule.limit ? { limit: rule.limit } : {}), ...(unverified ? { positionUnverified: true } : {}),
      ...(rule.action === 'lower-low' && rule.minutes ? { minutes: rule.minutes } : {}), ...(rule.action === 'lower-low' && rule.buffer ? { buffer: rule.buffer } : {}),
      ...(rule.action === 'lower-low' && rule.lowerRef ? { lowerRef: rule.lowerRef } : {}) };
    try {

      if (how.into) { if (authority.claim(intent, true)) throw Error('The pending-confirmation record changed; cannot merge into the waiting stop'); }
      else if (how.replaceId) emit(authority.replaceDisconnected(how.replaceId, intent));
      else if(kind==='restart' && !fresh) emit(authority.replaceDisconnected(rule.prevId ?? rule.id,intent));
      else { const old=authority.claim(intent); if(old) emit(authority.replaceDisconnected(old.id === rule.prevId ? rule.prevId : rule.id,intent)); }
    } catch(error) { carryFailed({id,rule,expiresAt,kind,unverified,...how},error.message);return; }
    carrying = { id, rule, expiresAt, kind, unverified, ...how };
    if (mend) mend.lastId = id;
    emit({ event: 'carried', id, from: rule.id, action: rule.action, threshold: rule.threshold ?? undefined, ...(kind === 'restart' ? { restart: true } : {}), ...(unverified ? { positionUnverified: true } : {}), ...(how.retry ? { retry: true } : {}),
      message: kind === 'restart' ? `Backend restart: ${describe(rule)} was re-armed${note}` : `20:00 ET rollover: ${describe(rule)} continues into the next session${note}` });
    pending.set(id, (pending.get(id) || 0) + 1);
    child.stdin.write(JSON.stringify(intent) + '\n');
    persistArmed();
  }

  function deliverCarry(readyEvent) {
    const rule = carry;
    if (!rule) return;

    if (canRoll() && sessionEnd <= Date.now() + 5000) return;
    carry = null;

    if (readyEvent.positionQuantity === 0) {
      emit({ event: 'carrySkipped', from: rule.id, message: `20:00 ET rollover: ${describe(rule)} was not continued: there was no position when the new session started` });
      persistArmed();
      return;
    }
    const next = { ...rule, lowerRef: undefined };
    if (rule.restoreAfterRoll) sendRestored(next, readyEvent.sessionEnd, readyEvent);
    else sendCarry(next, readyEvent.sessionEnd);
  }
  function carryFailed(attempt, reason) {

    if (attempt.rule.action === 'lower-low' && attempt.rule.threshold && /\bcandles?\b/i.test(String(reason)) && !ending && !attempt.into) {
      if (!mend) mend = { rule: attempt.rule, symbol: symbolNow, expiresAt: attempt.expiresAt, kind: attempt.kind, unverified: attempt.unverified === true, lastId: attempt.id, armedId: null, told: false, timer: null };
      sendCarry({ ...attempt.rule, action: 'stop-one' }, attempt.expiresAt, ` (candles unavailable; restoring only price stop ${attempt.rule.threshold} for now, the low-stop part retries every minute)${attempt.unverified ? ' (position not confirmed by the Schwab API: armed only)' : ''}`, attempt.kind, attempt.unverified === true, true, { partial: true, retry: attempt.retry });
      return;
    }

    if (attempt.into && mend && !ending && !hopeless(reason)) { emit({ event: 'carryRetry', from: attempt.rule.id, message: `${describe(attempt.rule)}: the low-stop part is not carried over yet (${reason}); the price stop works as usual; retrying in 1 minute` }); scheduleMend(); return; }
    const unresolved=authority.snapshot().records[(symbolNow||'')+':stop'];
    const retry = !ending && !unresolved && !hopeless(reason) && Number.isSafeInteger(attempt.expiresAt) && attempt.expiresAt > Date.now() + 5000 && symbolNow;
    const text = unresolved ? `${label(attempt.kind)}: ${describe(attempt.rule)}: its sell result is pending verification; the original rule and recorded high are kept, and nothing is resent until the related order is checked (${reason})`
      : `${label(attempt.kind)}: ${describe(attempt.rule)} was not carried over (${reason}): the position has no stop protection now; ${retry ? 'the backend retries every minute until the session ends and reports once it succeeds' : 'set it again'}`;
    keep = attempt.rule;
    persistArmed();
    if (retry) {
      const first = !mend;
      if (first) mend = { rule: attempt.rule, symbol: symbolNow, expiresAt: attempt.expiresAt, kind: attempt.kind, unverified: attempt.unverified === true, lastId: attempt.id, armedId: null, told: false, timer: null };
      if (!first && mend.told) { emit({ event: 'carryRetry', id: attempt.id, from: attempt.rule.id, message: `${describe(attempt.rule)} was still not carried over this time (${reason}); retrying in 1 minute` }); scheduleMend(); return; }
      mend.told = true;
      scheduleMend();
    } else stopMend(unresolved ? 'the sell result is pending verification' : `retrying does not help with this cause (${reason})`);
    emit({ event: 'carryFailed', id: attempt.id, from: attempt.rule.id, message: text, ...(retry ? { retrying: true } : {}) });
    notify(`[Trading Panel] ${text}.`);
  }

  const recentFile = options.recentFile ?? (dir === defaultDir ? path.join(dir, '..', 'recent-symbols.json') : null);
  function rememberSymbol(sym) {
    if (!recentFile || typeof sym !== 'string' || !/^[A-Z]{1,5}$/.test(sym)) return;
    let list = [];
    try { list = JSON.parse(fs.readFileSync(recentFile, 'utf8')).symbols ?? []; } catch {   }
    list = [sym, ...list.filter(x => typeof x === 'string' && /^[A-Z]{1,5}$/.test(x) && x !== sym)].slice(0, 6);
    const temp = `${recentFile}.${process.pid}.tmp`;
    try { fs.writeFileSync(temp, JSON.stringify({ symbols: list, at: Date.now() })); fs.renameSync(temp, recentFile); } catch { try { fs.unlinkSync(temp); } catch {   } }
  }

  const lastQtyFile = options.lastQtyFile ?? (dir === defaultDir ? path.join(dir, '..', 'last-buy-qty.json') : null);
  function rememberQty(event) {
    if (!lastQtyFile || event.mode !== 'live' || !['buy-one', 'breakout-one'].includes(event.action)) return;
    const fixed = event.event === 'dispatched' && event.simulated === false && event.fixedLimit !== undefined;
    if (!(event.event === 'received' || fixed) || !Number.isSafeInteger(event.quantity) || event.quantity <= 0) return;
    const sym = typeof event.symbol === 'string' && /^[A-Z]{1,5}$/.test(event.symbol) ? event.symbol : symbolNow;
    if (!sym) return;
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(lastQtyFile, 'utf8')).symbols ?? {}; } catch {   }
    const temp = `${lastQtyFile}.${process.pid}.tmp`;
    try { fs.writeFileSync(temp, JSON.stringify({ symbols: { ...saved, [sym]: event.quantity }, at: Date.now() })); fs.renameSync(temp, lastQtyFile); }
    catch { try { fs.unlinkSync(temp); } catch {   } }
  }
  function emit(data) {
    const row = write(data);
    console.log(JSON.stringify(row));
    try { notifier(row); } catch {   }
  }

  let heartbeat, changedAt = 0, exitRequested = false, closePopup = false;
  function panelIdle(delivery = authority.snapshot()) {
    return ready && alive && !ending && !switching && !restarting && !uncertain && !stopSaveError &&
      !pending.size && !rules.size && !carry && !carrying && !marked.length && !mend && !keep && !parked &&
      !delivery.error && !Object.keys(delivery.records).length && idleHeartbeat(heartbeat, Date.now()) &&
      heartbeat.symbol === symbolNow && heartbeat.sampledAt > changedAt;
  }
  function publishStatus(data) {
    heartbeat = data;
    const temp = `${statusFile}.${process.pid}.tmp`;
    try {
      const delivery = authority.snapshot();
      fs.writeFileSync(temp, JSON.stringify({ ...data, panelIdle: panelIdle(delivery), delivery, stopSaveError, sessionId, pid: process.pid, at: Date.now() }));
      fs.renameSync(temp, statusFile);
    } catch { try { fs.unlinkSync(temp); } catch {   } }
  }

  function retire() {
    const old = child;
    old.stdin.end(closePopup ? 'PANEL_IDLE_EXIT\n' : undefined);
    if (old.exitCode === null && old.signalCode === null) reaper = setTimeout(() => {
      if (old.exitCode !== null || old.signalCode !== null) return;
      emit({ event: 'forcedStop', message: `The executor did not exit by itself within ${Math.round(grace / 1000)} s and was force-stopped` });
      old.kill();
    }, grace);
  }

  function stopped(code, signal) {
    if (reported) return;
    reported = true;
    emit({ event: 'serviceStopped' });
    service.emit('exit', code, signal);
  }
  function end(code) {
    if (ending) return;
    ending = true;
    process.exitCode = code;
    clearTimeout(rollTimer);
    clearTimeout(restartTimer); restartTimer = null;
    if (mend) { clearTimeout(mend.timer); mend = null; }

    const lost = carry ?? carrying?.rule ?? marked.at(-1);
    if (lost) {
      const kind = carrying?.kind;
      carry = null; carrying = null; marked = [];
      const text = `${label(kind)}: ${describe(lost)} was not carried over (the backend could not start the new session): the position has no stop protection now; restart the panel (it tries once more to restore it)`;
      emit({ event: 'carryFailed', from: lost.id, message: text });
      notify(`[Trading Panel] ${text}.`);
    }
    if (bridge && !bridge.killed) bridge.kill();
    try { fs.unlinkSync(statusFile); } catch {   }
    clearTimeout(reaper);
    if (alive) retire();
    else setImmediate(() => stopped(code));
  }

  function restartExecutor(code, signal, drained) {
    restarting = true; ready = false;
    pending.clear();
    clearTimeout(rollTimer); rollTimer = null;
    try { fs.unlinkSync(statusFile); } catch {   }
    const was = switching; switching = null;
    const args = was ? was.args : live;
    Promise.race([drained, new Promise(resolve => setTimeout(resolve, 2000))]).then(() => {
      if (ending) { stopped(code, signal); return; }
      const over = sessionEnd !== null && Date.now() >= sessionEnd - 2000;

      if (over && !carry) {
        carry = [...rules.values()].filter(r => !r.triggered && r.expiresAt >= sessionEnd).at(-1) ?? null;
        if (carry) {
          rules.delete(carry.id);

          try { authority.observe({ event: 'result', id: carry.id, status: 'disconnected' }); } catch {   }
        }
        marked = [];
      }

      if (carrying) {
        const c = carrying; carrying = null;
        try { authority.observe({ event: 'result', id: c.id, status: 'disconnected' }); } catch {   }
        const rule = { ...c.rule, prevId: c.id };
        if (over && c.expiresAt >= sessionEnd) carry ??= rule; else keep = rule;
      }
      const left = [...rules.values()];

      const names = [...left.filter(r => !r.triggered), ...(carry ? [carry] : []), ...(keep && !left.includes(keep) ? [keep] : [])].map(describe);
      const delays = restartPlan.delaysMs;
      if (readyAt !== null && Date.now() - readyAt >= restartPlan.stableMs) restartFails = 0;
      const delay = over && restartFails === 0 ? (options.rolloverDelayMs ?? 1000) : delays[Math.min(restartFails, delays.length - 1)];
      restartFails++;
      const why = `${lastFatal ? `: ${lastFatal}` : ''} (exit code ${code ?? signal ?? 'unknown'})`;
      const seconds = Math.round(delay / 1000);
      emit({ event: 'executorRestarting', code: code ?? null, attempt: restartFails, delayMs: delay, ...(lastFatal ? { reason: lastFatal } : {}),
        message: `The executor exited unexpectedly${why}, ${seconds} s until automatic restart (attempt ${restartFails}); the restart re-reads the actual position and open orders from the broker${names.length ? `, ${names.join(', ')} restored from the saved record` : ''}` });
      for (const r of left) {
        if (r.triggered) continue;
        const synthetic = { event: 'result', id: r.id, status: 'disconnected', synthetic: true, reason: 'The executor exited unexpectedly (added by the supervisor)' };
        try { authority.observe(synthetic); } catch {   }
        track(synthetic);
        emit(synthetic);
      }
      persistArmed();
      if (names.length && restartFails === 1) notify(`[Trading Panel] The executor exited unexpectedly${why}, ${seconds} s until automatic restart; ${names.join(', ')} will be restored from the saved record (a separate message follows if that fails).`);
      if (restartFails === restartPlan.warnAfter && !restartWarned) {
        restartWarned = true;
        notify(`[Trading Panel] The executor failed to start ${restartFails} times in a row${why}; the backend keeps retrying automatically (at most every ${Math.round(delays.at(-1) / 60000)} min). If thinkorswim is logged out or the dedicated Chrome is closed, it needs your attention.`);
      }
      lastFatal = null;
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (ending) return;
        uncertain = false;
        start(args);
      }, delay);
    });
  }
  service.requestShadowStop = () => {
    if (live.includes('--authorize-live') || uncertain || pending.size) { emit({ event: 'shadowStopRefused' }); return false; }
    if (delivering) { stopOnReceipt = true; return true; }
    end(0);
    return true;
  };

  function switchTo(command, rollover = false) {
    const id = typeof command.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(command.id) ? command.id : null;
    const refuse = reason => emit({ event: 'result', id, action: 'switch', status: 'rejected', reason });
    if (!options.switchArgs) return refuse('switch unsupported');
    if (typeof command.symbol !== 'string' || !/^[A-Z]{1,5}$/.test(command.symbol)) return refuse('invalid symbol');
    if (pinnedTo && command.symbol !== pinnedTo) return refuse(`channel pinned to ${pinnedTo}`);
    if (channel === 'trade' && pinned.includes(command.symbol)) return refuse(`${command.symbol} has its own channel`);
    if (switching || !ready) return refuse(restarting ? 'executor restarting' : 'executor busy starting');

    if (Object.hasOwn(command, 'fromSymbol') || Object.hasOwn(command, 'fromRuleId')) {
      const startingWatch = Object.values(authority.snapshot().records).some(r =>
        r.symbol === symbolNow && !r.received && !r.disconnected && watcherId(r) && pending.has(r.parentId ?? r.id));
      if (typeof command.fromSymbol !== 'string' || command.fromSymbol !== symbolNow || command.fromRuleId !== watchedRuleId || startingWatch || carry)
        return refuse('The symbol or the waiting rule has changed; refresh and confirm again');
    }
    const resume = command.resumeStop === true && parked?.symbol === command.symbol;
    switching = { id, symbol: command.symbol, args: options.switchArgs(command.symbol), at: Date.now(), rollover, resume };
    ready = false;
    uncertain = false;
    pending.clear();
    clearTimeout(rollTimer); rollTimer = null;
    if (!rollover) { rules.clear(); carry = null; marked = []; keep = null; stopMend(); }
    persistArmed();
    emit({ event: 'switchRequested', id, symbol: command.symbol, ...(rollover ? { rollover: true } : {}), ...(resume ? { resumeStop: true } : {}) });
    try { fs.unlinkSync(statusFile); } catch {   }
    retire();
  }
  function start(childArgs) {
    live = childArgs;
    watchedRuleId = null;

    const env = { ...process.env, TRADINGSYS_CHANNEL: channel, ...(switching && browser ? { TRADINGSYS_VERIFIED_BROWSER: browser } : {}) };
    const mine = child = spawn(exe, childArgs, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    alive = true;
    const lines = readline.createInterface({ input: mine.stdout });
    const drained = new Promise(resolve => lines.once('close', resolve));
    let gone = false;
    mine.once('error', () => {
      if (restartPlan && !ending && mine === child && !mine.pid) { if (gone) return; gone = true; alive = false; restartExecutor(null, null, Promise.resolve()); return; }
      end(1);
    });
    mine.once('exit', (code, signal) => {
      clearTimeout(reaper);
      if (gone) return;
      gone = true;
      if (mine === child) alive = false;

      if (switching && !ending && mine === child && code === 0 && !switching.started) {
        switching.started = true;
        start(switching.args);
        return;
      }
      if (restartPlan && !ending && mine === child) { restartExecutor(code, signal, drained); return; }
      end(code ?? 1);
      stopped(code, signal);
    });
    mine.stdin.on('error', () => { if (restartPlan && !ending) return; end(1); });
    lines.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { uncertain = true; return; }
      if (event.event === 'status') { if (!ending && ready && mine === child) { publishStatus(event); try { notifier.status(event); } catch {   } } return; }
      if (mine === child) { try { authority.observe(event); } catch(error) { emit({event:'warning',message:error.message}); } }
      if (mine === child && ['ready', 'result', 'reconciled', 'fillVerified'].includes(event.event)) changedAt = Date.now();
      if (event.event === 'result' && pending.has(event.id)) {
        const count = pending.get(event.id);
        if (count === 1) pending.delete(event.id); else pending.set(event.id, count - 1);
      }
      if (event.status === 'reconcile') uncertain = true;
      if (event.event === 'reconciled' && mine === child) uncertain = false;
      if (event.event === 'fatal' && mine === child) lastFatal = typeof event.message === 'string' ? event.message.slice(0, 200) : null;
      let rolled = false, resumed = false, restarted = false;
      if (event.event === 'ready' && mine === child) {
        ready = true;
        readyAt = Date.now();
        restarted = restarting; restarting = false;
        browser = typeof event.browser === 'string' && /^[0-9a-f-]{36}$/.test(event.browser) ? event.browser : null;
        if (options.switchArgs) event.fastSwitch = true;
        if (switching) { event.switchMs = Date.now() - switching.at; rolled = switching.rollover === true; resumed = switching.resume === true; switching = null; }
        if (restarted) event.autoRestart = true;
        symbolNow = typeof event.symbol === 'string' ? event.symbol : null;
        rememberSymbol(symbolNow);
        sessionEnd = event.mode === 'live' && Number.isSafeInteger(event.sessionEnd) ? event.sessionEnd : null;
        scheduleRoll();
      }
      const after = mine === child ? track(event) : null;
      if (mine === child) rememberQty(event);
      if (mine === child && ['received', 'merged', 'trailing', 'reference', 'signal', 'fillVerified', 'rearmed', 'result'].includes(event.event)) persistArmed();
      emit(event);
      after?.();
      if (rolled) deliverCarry(event);
      else if (restarted) {

        if (restartWarned) { restartWarned = false; notify(`[Trading Panel] The executor auto-restarted successfully (${symbolNow}); watching again.`); }
        if (carry) deliverCarry(event);
        else if (mend) scheduleMend(0);
        else restoreArmed(event);
      }
      else if (resumed) { const saved = parked; parked = null; restoreArmed(event, saved); }
      else if (event.event === 'ready' && mine === child && !everReady) restoreArmed(event);
      if (event.event === 'ready' && mine === child) everReady = true;
      if (ending || bridge || event.event !== 'ready') return;

      bridge = spawn(powershell, ['-NoProfile', '-NonInteractive', '-File', path.join(cwd, 'resident-input.ps1'), '-Action', 'serve',
        '-Channel', channel, '-SessionId', sessionId, '-WrapperPid', String(process.pid)], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      readline.createInterface({ input: bridge.stdout }).on('line', text => {
        if (ending) return;
        if (text === 'PIPE_BUSY') { delivering = true; return; }
        if (text === 'PIPE_IDLE') {
          delivering = false;
          if (exitRequested) {
            exitRequested = false;
            if (!panelIdle()) { emit({ event: 'panelExitRefused' }); return; }
            closePopup = true;
            emit({ event: 'shutdownRequested', reason: 'panel-idle' });
            end(0);
          } else if (stopOnReceipt) { stopOnReceipt = false; service.requestShadowStop(); }
          return;
        }
        let command;
        try { command = JSON.parse(text); } catch { uncertain = true; return; }
        if (command.action === 'panel-idle-exit') { exitRequested = panelIdle(); return; }
        changedAt = Date.now();

        if (command.action === 'shutdown') { emit({ event: 'shutdownRequested' }); setTimeout(() => end(0), 400); return; }
        if (command.action === 'switch') { switchTo(command); return; }
        const id = typeof command.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(command.id) ? command.id : null;

        if (!ready || switching) { emit({ event: 'result', id, status: 'rejected', reason: restarting ? 'executor restarting' : 'executor switching symbols' }); return; }
        try {
          if(command.action==='confirm-not-executed') { authority.confirm(command.originalId,command.confirmed);emit({event:'result',id,status:'confirmed-not-executed'});return; }
          const activeRule=[...rules.values()].find(r=>r.id===authority.snapshot().records[(command.symbol||symbolNow)+':stop']?.id);
          const old=authority.claim({...command,symbol:command.symbol||symbolNow},Boolean(activeRule&&!activeRule.triggered));
          if(old) { emit({event:'result',id,status:'pending-confirmation',originalId:old.id,reason:'The original command result is pending verification; check the related orders and position at the broker. It is not resent automatically until confirmed.'});return; }
        } catch(error) { emit({event:'result',id,status:'pending-blocked',reason:error.message});return; }
        pending.set(id, (pending.get(id) || 0) + 1);
        child.stdin.write(text + '\n');
      });
      readline.createInterface({ input: bridge.stderr }).on('line', text => {
        if (text === 'PIPE_READY') emit({ event: 'bridgeReady' }); else console.error(text);
      });
      bridge.once('error', () => end(1));
      bridge.once('exit', () => end(1));
    });
  }
  process.once('SIGINT', () => end(130));
  process.once('SIGTERM', () => end(143));

  if (args.includes('--authorize-live')) {
    authority.ready.then(owned => {
      if (ending) return;
      if (owned) { start(args); return; }
      ending = true;
      emit({ event: 'startupRefused', message: 'Could not obtain write access to the channel; not starting a duplicate backend' });
      if (require.main === module) process.exitCode = 1;
      stopped(1);
    });
  } else start(args);
  Object.defineProperties(service, { stdin: { get: () => child.stdin }, stdout: { get: () => child.stdout } });
  return service;
}

module.exports = { serve, eventWriter, createNotifier, idleHeartbeat };
if (require.main === module) {
  const [channel, ...args] = process.argv.slice(2);
  if (process.platform !== 'win32' || args[0] !== '--resident') throw Error('expected CHANNEL --resident TAB|auto SYMBOL [--authorize-live]');
  const live = args.includes('--authorize-live');
  const pinnedTo = require('./channels.cjs').pinnedSymbolOf(channel);
  if (pinnedTo && args[2] !== pinnedTo) throw Error(`channel ${channel} runs ${pinnedTo} only`);
  if (channel === 'trade' && require('./channels.cjs').pinnedSymbols().includes(args[2])) throw Error(`${args[2]} runs on channel ${args[2].toLowerCase()}`);
  const script = path.join(__dirname, 'page-resident.cjs');

  const child = serve(channel, process.execPath, [script, ...args], { notify: live ? discordNotify : undefined, autoRestart: live,
    lookupFill: live ? require('./schwab-fills.cjs').createFillLookup() : undefined,
    switchArgs: symbol => [script, args[0], args[1], symbol, ...args.slice(3)] });

  child.once('exit', () => setTimeout(() => process.exit(process.exitCode ?? 1), 3000).unref());
  if (process.env.TRADINGSYS_PANEL_OWNS_SHADOW === '1' && !live) {
    const control = readline.createInterface({ input: process.stdin });
    control.on('line', text => { if (text === 'STOP_SHADOW') child.requestShadowStop(); });
    process.stdin.once('end', () => child.requestShadowStop());
    child.once('exit', () => control.close());
  }
}
