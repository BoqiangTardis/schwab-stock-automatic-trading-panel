'use strict';

// Page titles, tab names, button text and order words in this file must match the English-language thinkorswim web page exactly, including upper and lower case.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const EVENTS = path.join(ROOT, 'output', 'price_alert', 'resident-events');
const STATIC = path.join(__dirname, 'mobile');
const CHANNEL = 'trade';
const { pinnedSymbols, pinnedSymbolOf, channelFor } = require('./channels.cjs');

const knownChannels = (pinned = pinnedSymbols()) => ['trade', ...pinned.map(s => s.toLowerCase())];

function otherOf(s) {
  if (!s || s.stale || !SYMBOL.test(s.symbol ?? '')) return null;
  const qty = Number.isSafeInteger(s.positionQuantity) ? s.positionQuantity : null;
  const r = s.rule && typeof s.rule === 'object' ? s.rule : null;
  if (!(qty > 0) && !r) return null;
  return { symbol: s.symbol, positionQuantity: qty, rule: r ? { action: r.action, threshold: r.threshold ?? null, minutes: r.minutes ?? null, reference: r.reference ?? null,
    triggered: r.triggered === true, ...(r.trailing ? { trailing: { percent: r.trailing.percent ?? null, level: r.trailing.level ?? null } } : {}) } : null };
}
const TAILSCALE = 'C:/Program Files/Tailscale/tailscale.exe';
const STALE_MS = 12000;

const RULE_NAMES = { 'trailing-stop':'Percent trailing stop', 'stop-one': 'Price stop', 'lower-low': '3-min low stop', 'breakout-one': 'Breakout buy', 'buy-one': 'Buy', 'close-all': 'Sell all' };
const REASONS = [
  [/logged out/, 'thinkorswim is logged out: sign in again in the thinkorswim tab of the dedicated Chrome on the computer'],
  [/less than \$2000 equity/, 'Account equity is below $2000, so orders are limited to cash in the account (too many shares, or not enough money for the reserve a market order needs)'],
  [/recently deposited|unsettled|recently sold|due to re/, 'Money in the account has not settled yet (recent sale or deposit); available funds do not cover this order'],
  [/no long position to sell/, 'No shares available to sell'],
  [/position unreadable/, 'The position is unreadable; did not buy'],
  [/short position prevents buy/, 'Currently short; did not buy'],
  [/position does not permit a buy/, 'Not currently flat; did not buy'],
  [/working orders or account history unverified/, 'This symbol still has unfilled orders at the broker (or the orders section is unreadable), so no order was placed'],
  [/wrong tab\/symbol/, 'The trading page is not on this symbol (it was switched away)'],
  [/account identity mismatch/, 'The account on the trading page was switched'],
  [/review price is outside the limit protection/, 'The broker\'s price is outside your limit protection'],
  [/send window elapsed/, 'Could not complete the order within 20 seconds'],
  [/quote unavailable/, 'No quote available'],
  [/CDP|transport unavailable/, 'Lost connection to the trading page'],
  [/expired/, 'Expired'],
  [/an order outcome is unknown/, 'One order has an unknown outcome'],
  [/executor restarting/, 'The backend is auto-restarting (the executor just exited and the supervisor is bringing it back); this was not executed; try again once it is back'],
  [/executor busy starting|executor switching symbols/, 'The backend is starting or switching symbols'],
  [/switch unsupported/, 'This backend cannot switch symbols in place'],
  [/channel pinned to|has its own channel/, 'A pinned symbol has its own backend; no need to switch'],
];
const reason = text => { for (const [re, out] of REASONS) if (re.test(String(text ?? ''))) return out; return String(text ?? ''); };
const price = n => (Number.isFinite(Number(n)) ? Number(n).toFixed(2) : '—');
const lowName = m => `${Number(m) === 5 ? 5 : 3}-min low`;

function ruleText(r) {
  const low = lowName(r.minutes);
  if (r.action === 'stop-one') return `Price stop: sell all below ${price(r.threshold)}`;
  if (r.action === 'lower-low') {
    if (r.threshold) return r.reference ? `Low stop + price stop: sell all below ${low.replace(' low', '')} low ${price(r.reference)} or ${price(r.threshold)}` : `Low stop + price stop: sell all below ${price(r.threshold)} (low still awaiting confirmation)`;
    const how = r.buffer === 'none' ? ' (at the low)' : '';
    return r.reference ? `${low} stop${how}: sell all below ${price(r.reference)}` : `${low} stop${how}: waiting for a confirmed low`;
  }
  if (r.action === 'breakout-one') return `Breakout buy: above ${price(r.threshold)}, buy ${r.quantity} shares`;
  return RULE_NAMES[r.action] ?? String(r.action ?? '');
}
function formatEvent(e) {
  const action = String(e.action ?? '');
  const low = lowName(e.minutes);
  const name = action === 'lower-low' ? `${low} stop` : RULE_NAMES[action] ?? action;
  const shares = e.quantity ? ` ${e.quantity} shares` : '';
  switch (e.event) {
    case 'serviceStopped': return 'The executor has exited';
    case 'chase': case 'unfilled': case 'pending': case 'carried': case 'carrySkipped': case 'carryFailed': case 'reconciled': case 'fillDetail': case 'maxQuantity': return e.message ? String(e.message) : null;

    case 'executorRestarting': return e.message ? String(e.message) : `The executor exited unexpectedly; the backend is auto-restarting (${Math.round(Number(e.delayMs) / 1000)} s to go, attempt ${e.attempt})`;
    case 'carryRetry': return e.message ? String(e.message) : 'The stop is not carried over yet; retrying in 1 minute';
    case 'carryMended': return e.message ? String(e.message) : 'The stop was restored';
    case 'carryRetryStopped': return e.message ? String(e.message) : 'No longer auto-retrying to restore the stop';
    case 'sessionWait': return e.message ? String(e.message) : 'The session has ended but an order is still executing: the rollover waits for it to finish';
    case 'barsReady': return e.message ? String(e.message) : 'The candles are back; the low stop is now active';
    case 'waiting': return e.message ? String(e.message) : 'Stop triggered: the whole position is sold as soon as the add-on buy finishes';
    case 'positionApi': return null;
    case 'brokerRejected': return `Broker rejected the order (${e.orderType === 'market' ? 'market order' : e.limit ? `limit ${price(e.limit)}` : 'limit order'}): ${reason(e.reason)}${e.retry ? '. Resending as a limit order' : ''}`;
    case 'received': return ['stop-one', 'trailing-stop', 'lower-low', 'breakout-one'].includes(action) ? `Now watching: ${ruleText({ action, threshold: e.threshold, quantity: e.quantity, minutes: e.minutes, buffer: e.buffer })}` : `${name}${shares}…`;
    case 'signal': return ['stop-one', 'trailing-stop', 'lower-low', 'breakout-one'].includes(action) ? `Triggered! ${e.trigger === 'trailing' ? 'Percent trailing stop' : e.trigger === 'price' ? `Price stop (below ${price(e.threshold)})` : name} → ordering${shares}` : null;
    case 'merged': return action === 'lower-low' && !e.threshold ? `Changed to ${low} stop` : action === 'lower-low' ? `Watching both stops: ${low} + below ${price(e.threshold)}` : `Stop price changed to ${price(e.threshold)}`;
    case 'dispatched': return `Sent${e.route === 'api' ? ' (Schwab API)' : ''}: ${name}${shares}${e.orderType === 'market' ? ', market order' : e.limit ? `, limit ${price(e.limit)}` : ''}`;
    case 'fillVerified': return `Filled: ${name}${shares}`;
    case 'reference': return `${low.replace(' low', '')} stop level → ${price(e.referenceLow)}`;
    case 'restore': return e.message ? String(e.message) : e.kind === 'reconnect' ? `Lost connection to the trading page; reconnect attempt ${e.attempt}${e.failed === true ? ' failed' : ' succeeded; rules keep waiting as usual'}`
      : e.kind === 'reload-verified' ? 'The trading page was checked after the reload and is back to normal' : `The trading page had moved elsewhere; it was switched back to ${e.symbol ?? ''}`;
    case 'retry': return e.attempt === 0 ? String(e.message ?? 'using a limit order instead') : `Order attempt ${e.attempt} failed; retrying (${reason(e.message)})`;
    case 'warning': return `Note: ${e.message}`;
    case 'error': return `Not executed: ${reason(e.message)}`;
    case 'fatal': return `The executor exited with an error: ${reason(e.message)}`;
    case 'orderRoute': return e.fallback ? String(e.message) : null;
    case 'result':
      switch (e.status) {
        case 'fill-verified': return e.stopKept ? 'Position added: the original stop keeps watching and sells the whole position when triggered' : null;
        case 'rejected': return e.reason ? `Not executed: ${reason(e.reason)}` : null;
        case 'cancelled': return 'Rule cancelled';
        case 'order-route': return `Order route changed to "${e.route === 'web' ? 'Web' : 'Auto (Schwab API by day, web page overnight)'}"; takes effect from the next order`;
        case 'repaired': return `Trading page OK: position ${Number(e.positionQuantity)} shares, open orders ${Number(e.working)}`;
        case 'repair-failed': return `Trading page not repaired: ${reason(e.reason)}`;
        case 'confirmed-not-executed': return 'Broker check recorded; submit again if you still need the action';
        case 'pending-confirmation': return `Not executed: ${e.reason || 'The original command result is pending verification'}`;
        case 'pending-blocked': return `Submission blocked: ${e.reason || ''}`;
        case 'nothing-to-cancel': return 'No rule is being watched';
        case 'busy': return 'Another command is running (or a stop has just triggered); this one was not executed';
        case 'expired': return `${name} did not finish in time`;
        case 'expired-position-needs-attention': return `${name} lapsed without triggering`;
        case 'reconcile': return 'Sent, but no fill confirmed within 30 seconds: the backend reconciles by itself and unlocks once this symbol has no open orders';
        case 'disconnected': return e.synthetic === true ? 'The executor exited unexpectedly and this rule is paused: the backend is auto-restarting and will restore it from the saved record' : 'Not executed: lost connection to the trading page';
        case 'simulated': case 'duplicate': case 'merged': case 'unfilled': case 'superseded': case 'bar-source': return null;
        default: return `Result: ${e.status}`;
      }
    default: return null;
  }
}

const SYMBOL = /^[A-Z]{1,5}$/;
function wholeQuantity(v) {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1 || n > 100000) throw Error('Shares must be a whole number from 1 to 100000.');
  return n;
}

function priceValue(v, what) {
  const text = String(v ?? '').trim();
  const n = Number(text);
  if (!/^[0-9]+(?:\.[0-9]+)?$/.test(text) || !Number.isFinite(n) || n <= 0 || n > 100000) throw Error(`${what}: enter a number (e.g. 43.20).`);
  return n;
}

function buildIntent(cmd, ctx) {
  const now = ctx.now ?? Date.now();
  if (!ctx.sessionId || !/^[A-Za-z0-9_-]{1,64}$/.test(ctx.sessionId) || !SYMBOL.test(ctx.symbol ?? '') || !Number.isSafeInteger(ctx.sessionEnd) || ctx.sessionEnd <= now)
    throw Error('The backend is not ready yet; wait a moment.');
  const ready = ctx.ready ?? {};

  if (cmd.symbol !== ctx.symbol) throw Error(`The backend is now on ${ctx.symbol}and this page has not refreshed yet: check carefully, then tap again.`);

  const id = typeof cmd.id === 'string' && /^[0-9a-f]{32}$/.test(cmd.id) ? cmd.id : null;
  if (!id) throw Error('Invalid command ID; refresh the page and tap again.');
  const bufferOk = Array.isArray(ready.lowerLowBuffer) && ready.lowerLowBuffer.includes('none');
  const fiveOk = Array.isArray(ready.lowerLowMinutes) && ready.lowerLowMinutes.includes(5);
  const togetherOk = ready.stopsTogether === true;
  const buffer = cmd.buffer === 'none' ? 'none' : 'atr';

  const needsBuffer = ['lower-low', 'lower-buffer'].includes(cmd.action) || (['buy', 'breakout'].includes(cmd.action) && /lower|both/.test(String(cmd.stop ?? '')));
  if (buffer === 'none' && !bufferOk && needsBuffer) throw Error('The running backend is an old version; its low stop can only keep a buffer.');
  const intent = { id, sessionId: ctx.sessionId, symbol: ctx.symbol, mode: 'live', action: '' };
  switch (cmd.action) {
    case 'buy':
      intent.action = 'buy-one'; intent.quantity = wholeQuantity(cmd.quantity);

      if (cmd.max === true) {
        if (ready.maxBuy !== true || ready.maxBuyFixedLimit !== true) throw Error('The running backend is an old version without fixed-price Max.');
        const p = String(cmd.limit ?? '').trim();
        if (!p) throw Error('Max needs a limit price first (the order price; the order rests at this price).');
        const n = Number(p), places = p.includes('.') ? p.length - p.indexOf('.') - 1 : 0;
        if (/^[0-9]+(?:\.[0-9]+)?$/.test(p) && n > 0 && places > (n >= 1 ? 2 : 4)) throw Error(`Limit ${p} has the wrong number of decimals: at most 2 from 1 USD up, at most 4 below 1 USD.`);
        intent.max = true;
      }
      break;
    case 'breakout':
      if (cmd.max === true) throw Error('Max only works with a plain buy; enter the share count by hand for this action.');
      intent.action = 'breakout-one'; intent.threshold = priceValue(cmd.threshold, 'Breakout price'); intent.quantity = wholeQuantity(cmd.quantity); break;
    case 'close': intent.action = 'close-all'; break;
    case 'trailing-stop': if(!['string','number'].includes(typeof cmd.percent) || !/^[0-9]+(?:\.[0-9]+)?$/.test(String(cmd.percent).trim())) throw Error('The trailing percentage must be greater than 0 and less than 100'); intent.action='trailing-stop'; intent.percent=Number(cmd.percent); require('./trailing-close.cjs').validatePercent(intent.percent); break;
    case 'stop-price': intent.action = 'stop-one'; intent.threshold = priceValue(cmd.threshold, 'Stop price'); break;
    case 'lower-low': case 'lower-buffer':

      intent.action = 'lower-low';
      if (Number(cmd.minutes) === 5) { if (!fiveOk) throw Error('The running backend is an old version without the 5-min low stop.'); intent.minutes = 5; }
      if (bufferOk) intent.buffer = buffer;
      break;
    case 'confirm-not-executed':
      if(cmd.confirmed!==true || typeof cmd.originalId!=='string' || !/^[A-Za-z0-9_-]{1,64}$/.test(cmd.originalId)) throw Error('The confirmation details are incomplete');
      intent.action=cmd.action;intent.originalId=cmd.originalId;intent.confirmed=true;break;
    case 'cancel': intent.action = 'cancel'; break;
    case 'repair': intent.action = 'repair'; break;
    case 'order-route':
      if (!Array.isArray(ready.orderRoutes) || !ready.orderRoutes.includes('auto')) throw Error('The running backend is an old version and cannot change the order route.');
      if (!['auto', 'web'].includes(cmd.route)) throw Error('Unknown order route.');
      intent.action = 'order-route'; intent.route = cmd.route; break;
    case 'bar-source':
      if (!Array.isArray(ready.barSources) || !ready.barSources.includes('opend')) throw Error('The running backend is an old version and cannot change the source of candles.');
      if (!ready.barSources.includes(cmd.source)) throw Error('Unknown source of candles.');
      intent.action = 'bar-source'; intent.source = cmd.source; break;
    case 'switch':

      if (typeof cmd.to !== 'string' || !SYMBOL.test(cmd.to) || cmd.to === ctx.symbol) throw Error('Invalid ticker.');
      if (!ready.fastSwitch) throw Error('This backend cannot switch symbols in place; click "Switch" on the computer.');
      if (typeof cmd.fromSymbol !== 'string' || !SYMBOL.test(cmd.fromSymbol) ||
          (cmd.fromRuleId !== null && (typeof cmd.fromRuleId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(cmd.fromRuleId))))
        throw Error('The switch origin is unclear; refresh the page and tap again.');
      return { action: 'switch', id: intent.id, symbol: cmd.to, sessionId: ctx.sessionId, fromSymbol: cmd.fromSymbol, fromRuleId: cmd.fromRuleId };
    default: throw Error('Unknown action.');
  }

  let ruleExpiry = ctx.sessionEnd;
  const watch = String(cmd.watch ?? '').trim();
  if (watch) {
    if (!/^[0-9]+$/.test(watch) || Number(watch) < 1) throw Error('"Watch for how many minutes" must be a positive whole number, or left blank.');
    ruleExpiry = Math.min(now + 60000 * Number(watch), ctx.sessionEnd);
  }
  intent.expiresAt = ['stop-one', 'trailing-stop', 'lower-low', 'breakout-one'].includes(intent.action) ? ruleExpiry : Math.min(now + 30000, ctx.sessionEnd);

  const limit = String(cmd.limit ?? '').trim();
  if (limit && !['cancel', 'repair', 'bar-source', 'order-route'].includes(intent.action) && cmd.action !== 'lower-buffer') {
    intent.limit = priceValue(limit, 'Limit protection');
    if (intent.action === 'breakout-one' && intent.limit < intent.threshold) throw Error('The highest buy price cannot be below the breakout price.');
  }
  if (['buy-one', 'breakout-one'].includes(intent.action) && cmd.stop && cmd.stop !== 'none') {
    const stop = { id: randomUUID().replace(/-/g, ''), expiresAt: ruleExpiry };
    let kind = cmd.stop;
    const five = kind === 'lower5' || kind === 'both5';
    if (five) { if (!fiveOk) throw Error('The running backend is an old version without the 5-min low stop.'); kind = kind.slice(0, -1); }
    if (kind === 'price') {
      stop.action = 'stop-one'; stop.threshold = priceValue(cmd.stopPrice, 'Stop price after buying');
      if (intent.action === 'breakout-one' && stop.threshold >= intent.threshold) throw Error('The stop price must be below the breakout price.');
    } else if (kind === 'lower') stop.action = 'lower-low';
    else if (kind === 'both') {
      if (!togetherOk) throw Error('The running backend is an old version and cannot set both stops together.');
      stop.action = 'lower-low'; stop.threshold = priceValue(cmd.stopPrice, 'Stop price after buying');
      if (intent.action === 'breakout-one' && stop.threshold >= intent.threshold) throw Error('The stop price must be below the breakout price.');
    } else throw Error('Unknown stop type.');
    if (five) stop.minutes = 5;
    if (stop.action === 'lower-low' && bufferOk) stop.buffer = buffer;
    intent.stopAfter = stop;
  }
  return intent;
}

const POWERSHELL = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
function psSend(line, { run = execFile, channel = CHANNEL } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof line !== 'string' || !line || /[\r\n]/.test(line) || Buffer.byteLength(line) > 4094) { reject(Error('invalid intent')); return; }
    const status = line === 'STATUS';
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'resident-input.ps1'), '-Action', status ? 'status' : 'send', '-Channel', channel];
    const child = run(POWERSHELL, args, { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const out = String(stdout ?? '').trim(), err = String(stderr ?? '');
      if (!error) {
        if (status) { resolve(out.split(/\r?\n/).filter(Boolean).at(-1) ?? ''); return; }
        if (/^FORWARDED/m.test(out)) { resolve('FORWARDED'); return; }
      }

      const notReceived = /NOT_RECEIVED/.test(err + (error?.message ?? ''));
      const notSent = notReceived || /NOT_CONNECTED|pipe owner mismatch|invalid intent/i.test(err + (error?.message ?? ''));

      reject(Object.assign(Error(notReceived ? 'The backend did not receive this command and it was not executed; you can send it again.' : notSent ? 'The backend did not respond (pipe unreachable)' : 'Delivery status unknown'), { unknown: !status && !notSent, notConnected: /NOT_CONNECTED/i.test(err + (error?.message ?? '')) }));
    });
    if (!status) child.stdin.end(line + '\n'); else child.stdin.end();
  });
}

function createReader({ dir = EVENTS, channel = CHANNEL, now = Date.now, recentFile = path.join(dir, '..', 'recent-symbols.json'),
  alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } } } = {}) {
  const file = path.join(dir, `${channel}.jsonl`), statusFile = path.join(dir, `${channel}.status.json`);
  let offset = 0, carry = '', size = -1;
  const events = [];
  const readyBySession = new Map();
  const prices = [];
  let lastPriceAt = 0;
  function pull() {
    let stat;
    try { stat = fs.statSync(file); } catch { return; }
    if (stat.size < size || stat.size < offset) { offset = 0; carry = ''; events.length = 0; }
    size = stat.size;
    if (offset === 0 && stat.size > 1024 * 1024) offset = stat.size - 1024 * 1024;
    if (stat.size === offset) return;
    const fd = fs.openSync(file, 'r');
    try {
      const length = stat.size - offset, buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, offset);
      offset = stat.size;
      const text = carry + buf.toString('utf8');
      const lines = text.split('\n');
      carry = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.event === 'ready' && e.sessionId) readyBySession.set(e.sessionId, e);
        events.push(e);
      }
      if (events.length > 600) events.splice(0, events.length - 600);
    } finally { fs.closeSync(fd); }
  }
  function status() {
    let s = null;
    try { s = JSON.parse(fs.readFileSync(statusFile, 'utf8')); } catch { return null; }
    if (!s || typeof s !== 'object') return null;
    s.stale = !(now() - Number(s.at) < STALE_MS);
    if (!s.stale && Number.isFinite(s.price) && s.at !== lastPriceAt) {
      lastPriceAt = s.at;
      prices.push([s.at, s.price, s.symbol]);
      while (prices.length && (prices.length > 7200 || prices[0][2] !== s.symbol)) prices.shift();
    }
    return s;
  }
  const notes = [];
  return {
    note(text) { notes.push({ at: now(), text: String(text), kind: 'note' }); if (notes.length > 50) notes.shift(); },

    sample() { return status(); },
    snapshot() {
      pull();
      const s = status();

      let autoRestart = null, lastSession = null;
      if (!s || s.stale) {
        const tail = events.at(-1);
        lastSession = tail?.sessionId ?? null;
        for (let i = events.length - 1; i >= 0; i--) {
          const e = events[i];
          if (e.sessionId !== lastSession) continue;
          if (e.event === 'ready' || e.event === 'serviceStopped') break;
          if (e.event === 'executorRestarting') {
            if (Number.isSafeInteger(e.pid) && alive(e.pid)) autoRestart = { attempt: Number(e.attempt) || 1, delayMs: Number(e.delayMs) || 0, at: Date.parse(e.loggedAt ?? '') || now(), ...(e.reason ? { reason: reason(e.reason) } : {}) };
            break;
          }
        }
      }
      const sessionId = s?.sessionId ?? (autoRestart ? lastSession : null);
      const ready = sessionId ? readyBySession.get(sessionId) ?? null : null;

      const mine = events.filter(e => e.sessionId === sessionId);
      const lastReady = mine.map(e => e.event).lastIndexOf('ready');
      const log = [], results = {};
      for (const e of mine.slice(Math.max(0, lastReady))) {
        if (e.event === 'received' && e.id) (results[e.id] ??= {}).received = true;
        if (e.event === 'result' && e.id) results[e.id] = { ...results[e.id], status: e.status, originalId:e.originalId, text: e.reason || formatEvent(e) };
        if (e.event === 'error' && e.id) (results[e.id] ??= {}).error = reason(e.message);
        const text = formatEvent(e);
        if (text) log.push({ at: Date.parse(e.loggedAt ?? e.at ?? '') || null, text, kind: e.event, ...(e.event === 'fillVerified' && ['buy', 'sell'].includes(e.side) ? { side: e.side } : {}) });
      }

      let ruleReferenceStart = null;
      if (s?.rule?.id) for (const e of mine) if (e.event === 'reference' && e.id === s.rule.id && Number.isSafeInteger(e.referenceStart)) ruleReferenceStart = e.referenceStart;
      const since = mine.find(e => e.event === 'ready')?.loggedAt;
      const merged = log.concat(notes.filter(n => !since || n.at >= Date.parse(since))).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));

      let recent = [];
      try { recent = (JSON.parse(fs.readFileSync(recentFile, 'utf8')).symbols ?? []).filter(x => typeof x === 'string' && SYMBOL.test(x)).slice(0, 6); } catch {   }
      return { status: s, ready, log: merged.slice(-300), results, ruleReferenceStart, recent, prices: prices.filter(p => p[2] === s?.symbol).map(p => [p[0], p[1]]), ...(autoRestart ? { autoRestart } : {}) };
    },
  };
}

function tailscaleOwner(run = (cb) => execFile(TAILSCALE, ['status', '--json'], { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, cb)) {
  return new Promise((resolve, reject) => run((error, stdout) => {
    if (error) return reject(Error('Cannot read the Tailscale status'));
    try {
      const j = JSON.parse(stdout);
      const login = j?.User?.[String(j?.Self?.UserID)]?.LoginName;
      if (typeof login !== 'string' || !login.includes('@')) throw Error();
      resolve({ login, host: String(j.Self.DNSName ?? '').replace(/\.$/, '') });
    } catch { reject(Error('The Tailscale status has no account for this computer')); }
  }));
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" };

function createBars({ fetchImpl = (...a) => fetch(...a), dir = path.join(ROOT, 'output', 'price_alert', 'tick-bars'), now = Date.now } = {}) {
  const cache = new Map();
  const row = (t, c, o, h, l) => { c = Number(c); o = Number(o) || c; h = Math.max(Number(h) || Math.max(o, c), o, c); l = Math.min(Number(l) || Math.min(o, c), o, c); return [Number(t), c, o, h, l]; };
  const file = name => { try { return (JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).rows ?? []).filter(r => r.start && r.close).map(r => row(r.start, r.close, r.open, r.high, r.low)); } catch { return []; } };

  const main = symbol => { try { const j = JSON.parse(fs.readFileSync(path.join(dir, `${symbol}.chart.json`), 'utf8')); return j.symbol === symbol ? { at: Number(j.at) || 0, source: String(j.source ?? ''), rows: (j.rows ?? []).filter(r => r.start && r.close).map(r => row(r.start, r.close, r.open, r.high, r.low)) } : null; } catch { return null; } };
  return async symbol => {
    if (!SYMBOL.test(symbol ?? '')) throw Error('Invalid ticker.');
    const hit = cache.get(symbol);
    if (hit && now() - hit.at < 20000) return { ...hit.value, chart: main(symbol) };
    let bars = [];
    try {
      const r = await fetchImpl(`http://127.0.0.1:8766/bars?symbol=${symbol}&timeframe=1&session=extended&limit=240`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (r.ok) bars = ((await r.json()).bars ?? []).filter(b => b.time && b.close).map(b => row(b.time, b.close, b.open, b.high, b.low));
    } catch {   }
    const value = { bars, opend: file(`${symbol}.opend.json`), trades: file(`${symbol}.json`) };
    cache.set(symbol, { at: now(), value });
    return { ...value, chart: main(symbol) };
  };
}

function createRepair({ note, run = execFile, symbol = () => null }) {
  const port = p => new Promise(resolve => { const sock = require('node:net').connect(p, '127.0.0.1'); const done = ok => { sock.destroy(); resolve(ok); }; sock.setTimeout(400, () => done(false)); sock.on('connect', () => done(true)); sock.on('error', () => done(false)); });
  const task = name => run('schtasks.exe', ['/run', '/tn', name], { windowsHide: true, timeout: 15000 }, () => {});
  return {
    async before(say = note) {
      if (!(await port(9222))) { task('<<CHROME_SCHEDULED_TASK_NAME>>'); say('The dedicated Chrome was not running and has been started. Sign in to thinkorswim there, then click "Restart" on the computer.'); }
      if (!(await port(8766))) { task('<<MARKET_BRIDGE_TASK_NAME>>'); say('The Schwab market-data bridge was not running and has been started.'); }
    },
  };
}

const EXECUTOR_SYMBOL = /^[A-Z]{1,5}$/;
function backendCommand(symbol, pipe = CHANNEL) {
  if (!EXECUTOR_SYMBOL.test(symbol ?? '')) throw Error('Invalid ticker; nothing was restarted.');
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(pipe)) throw Error('Invalid channel name; nothing was restarted.');
  const log = `..\\output\\price_alert\\resident-events\\launch-${pipe}`;
  return { file: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
    args: [`/d /c node resident-local.cjs ${pipe} --resident auto ${symbol} 1>${log}-out.log 2>${log}-err.log`],
    options: { cwd: __dirname, windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore', detached: false } };
}

function createLauncher({ run = execFile, spawnImpl = require('node:child_process').spawn, fetchImpl = (...a) => fetch(...a), root = ROOT,
  port = p => new Promise(resolve => { const sock = require('node:net').connect(p, '127.0.0.1'); const done = v => { sock.destroy(); resolve(v); }; sock.setTimeout(400, () => done(false)); sock.on('connect', () => done(true)); sock.on('error', () => done(false)); }),
  alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } } } = {}) {
  const panelDir = path.join(root, 'output', 'price_alert', 'panel');
  return {
    async probe() {
      if (!(await port(9222))) return { chrome: false, loggedIn: false, symbol: null };
      let list = [];
      try { const r = await fetchImpl('http://127.0.0.1:9222/json/list', { signal: AbortSignal.timeout(2000), redirect: 'error' }); list = r.ok ? await r.json() : []; } catch { list = []; }
      const trade = (Array.isArray(list) ? list : []).filter(p => p?.type === 'page' && /^https:\/\/trade\.thinkorswim\.com\//.test(String(p.url ?? '')));
      const loggedOut = title => /log ?in|sign ?in/i.test(title) && !/ \| thinkorswim Web$/.test(title);
      const inside = trade.filter(p => !loggedOut(String(p.title ?? '')));
      const symbol = inside.map(p => /^\S+ ([A-Z]{1,5}) \| thinkorswim/.exec(String(p.title ?? ''))?.[1]).find(Boolean) ?? null;
      return { chrome: true, loggedIn: inside.length > 0, symbol };
    },

    panelLaunching(channel = CHANNEL) {
      try {
        for (const name of fs.readdirSync(panelDir)) {
          if (!/^status-\d+\.json$/.test(name)) continue;
          try { const p = JSON.parse(fs.readFileSync(path.join(panelDir, name), 'utf8')); if (p.status === 'checking' && Number.isSafeInteger(p.panelPid) && alive(p.panelPid) && (!p.channel || p.channel === channel)) return true; } catch {   }
        }
      } catch {   }
      return false;
    },

    wanted() { try { const s = JSON.parse(fs.readFileSync(path.join(panelDir, 'settings.json'), 'utf8')).symbol; return EXECUTOR_SYMBOL.test(s ?? '') ? s : null; } catch { return null; } },
    start(symbol, channel = channelFor(symbol)) {
      const cmd = backendCommand(symbol, channel);
      fs.mkdirSync(path.join(root, 'output', 'price_alert', 'resident-events'), { recursive: true });
      const child = spawnImpl(cmd.file, cmd.args, cmd.options);
      child.on?.('error', () => {});
      child.unref?.();
    },
    startChrome() { run('schtasks.exe', ['/run', '/tn', '<<CHROME_SCHEDULED_TASK_NAME>>'], { windowsHide: true, timeout: 15000 }, () => {}); },
  };
}

function createApp({ owner, host, reader, readerFor = null, send, now = Date.now, staticDir = STATIC, log = () => {}, bars = createBars(), repair = null,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), deliveryWaitMs = 30000, deliveryPollMs = 1000, launcher = createLauncher(),
  pinned = () => pinnedSymbols(), defaultChannel = () => CHANNEL, lastQtyFile = path.join(ROOT, 'output', 'price_alert', 'last-buy-qty.json') }) {
  const busy = new Set();

  const lastQty = () => {
    try { const all = JSON.parse(fs.readFileSync(lastQtyFile, 'utf8')).symbols ?? {}; return Object.fromEntries(Object.entries(all).filter(([s, n]) => SYMBOL.test(s) && Number.isSafeInteger(n) && n > 0)); }
    catch { return {}; }
  };
  const readerOf = ch => (readerFor ? readerFor(ch) : reader);

  const pick = raw => (knownChannels(pinned()).includes(raw) ? raw : defaultChannel());
  repair ??= createRepair({ note: text => reader?.note?.(text), symbol: () => reader?.snapshot().status?.symbol });

  async function lookupDelivery(id, sessionId, r) {
    for (let waited = 0; ; waited += deliveryPollMs) {
      const snap = r.snapshot(), s = snap.status;
      if (snap.results?.[id]) return 'received';
      const records = s?.delivery?.records && typeof s.delivery.records === 'object' ? Object.values(s.delivery.records) : [];
      if (records.some(x => x?.id === id || (Array.isArray(x?.editIds) && x.editIds.includes(id)))) return 'received';
      if (!s || s.stale || s.sessionId !== sessionId) return 'gone';
      if (waited >= deliveryWaitMs) return 'none';
      await sleep(deliveryPollMs);
    }
  }

  const restartView = new Map(), restartAt = new Map(), lastRestart = new Map();
  let restartBusy = false;
  const restartReason = p => !p.chrome ? 'The dedicated Chrome is not running' : !p.loggedIn ? 'The thinkorswim trading page in the dedicated Chrome is not signed in (or not open)' : '';
  async function refreshRestart(ch) {
    if (restartBusy) return; restartBusy = true;
    try { const p = await launcher.probe(); const why = restartReason(p) || (launcher.panelLaunching(ch) ? 'The panel on the computer is starting the backend' : ''); restartView.set(ch, { possible: !why, ...(why ? { reason: why } : {}) }); }
    catch { restartView.set(ch, { possible: false, reason: 'The dedicated Chrome could not be checked' }); }
    finally { restartAt.set(ch, Date.now()); restartBusy = false; }
  }

  const startSymbol = (ch, cmd, snap) => {
    const fixed = pinnedSymbolOf(ch, pinned());
    if (fixed) return fixed;
    const free = s => (SYMBOL.test(s ?? '') && !pinned().includes(s) ? s : null);
    return free(cmd?.symbol) ?? free(snap.ready?.symbol) ?? free(snap.status?.symbol) ?? free(launcher.wanted()) ?? null;
  };
  async function restartBackend(reply, ch, cmd) {
    const r = readerOf(ch), snap = r.snapshot(), s = snap.status;
    if (s && !s.stale) return reply(409, { error: 'The backend is running; no restart needed.' });
    if (snap.autoRestart) return reply(409, { error: 'The backend is auto-restarting (the supervisor is bringing the executor back); no need to restart it from the phone.' });
    if (Date.now() - (lastRestart.get(ch) ?? -Infinity) < 90000) return reply(409, { error: 'A restart was just sent; the backend is usually ready in 5–20 s. Check again shortly.' });
    if (launcher.panelLaunching(ch)) return reply(409, { error: 'The panel on the computer is starting the backend; wait a moment.' });
    try { await send('STATUS', ch); return reply(409, { error: 'The backend is still running (the pipe answered); nothing was restarted.' }); }
    catch (error) { if (!error.notConnected) return reply(409, { error: `Cannot tell whether the backend is running (${error.message}); nothing was restarted.` }); }
    const p = await launcher.probe();
    if (!p.chrome) { launcher.startChrome(); r.note?.('The dedicated Chrome was not running and has been started.'); return reply(409, { error: 'The dedicated Chrome was not running and has been started. Once Chrome is up and thinkorswim is signed in, tap "Restart backend" again.' }); }
    if (!p.loggedIn) return reply(409, { error: 'The thinkorswim trading page in the dedicated Chrome is not signed in (or not open); nothing was restarted. Sign in, then tap "Restart backend" again.' });
    const symbol = startSymbol(ch, cmd, snap);
    if (!symbol) return reply(409, { error: 'It is unclear which symbol to start: tap the symbol you want to trade first.' });
    launcher.start(symbol, ch);
    lastRestart.set(ch, Date.now()); restartView.delete(ch); restartAt.set(ch, 0);
    r.note?.(`Backend restart tapped on the phone: starting ${symbol} (usually ready in 5–20 s).`);
    log({ event: 'mobileRestart', symbol, channel: ch });
    return reply(200, { restarting: true, symbol, channel: ch });
  }

  const othersFor = ch => knownChannels(pinned()).filter(c => c !== 'trade' && c !== ch).map(c => { try { return otherOf(readerOf(c).sample?.() ?? null); } catch { return null; } }).filter(Boolean);

  async function switchTrade(reply, cmd) {
    if (typeof cmd.to !== 'string' || !SYMBOL.test(cmd.to)) return reply(400, { error: 'Invalid ticker.' });
    if (pinned().includes(cmd.to)) return reply(400, { error: `${cmd.to} has its own backend; just tap it.` });
    const r = readerOf('trade'), snap = r.snapshot(), s = snap.status;
    if (!s || s.stale) return restartBackend(reply, 'trade', { symbol: cmd.to });
    if (s.symbol === cmd.to) return reply(200, { view: 'trade', symbol: cmd.to });
    const ping = JSON.parse(await send('STATUS', 'trade'));
    if (ping.sessionId !== s.sessionId) return reply(409, { error: 'The backend has just changed; wait two seconds and tap again.' });
    const intent = buildIntent({ ...cmd, action: 'switch', symbol: s.symbol }, { sessionId: ping.sessionId, symbol: s.symbol, sessionEnd: Number(s.sessionEnd), ready: snap.ready, now: now() });
    const answer = await send(JSON.stringify(intent), 'trade');
    if (answer !== 'FORWARDED') return reply(502, { error: 'Delivery status unknown; do not tap again: check the log first.' });
    log({ event: 'mobileCommand', action: intent.action, id: intent.id, channel: 'trade' });
    return reply(200, { id: intent.id, action: intent.action, view: 'trade', symbol: cmd.to });
  }
  return async (req, res) => {
    const reply = (code, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(code, { ...SECURITY, 'Content-Type': type });
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };

    const who = req.headers['tailscale-user-login'];
    const hostOk = Boolean(host()) && String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase() === host().toLowerCase();
    if (!owner() || who !== owner() || !hostOk) return reply(403, '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="background:#0E0F10;color:#EDEDE8;font:16px -apple-system;padding:24px">Only the computer owner\'s Tailscale account can open this page.</body>', 'text/html; charset=utf-8');
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const ch = pick(url.searchParams.get('ch'));
      const snap = readerOf(ch).snapshot();

      const trade = ch === 'trade' || !readerFor ? snap.status : readerOf('trade').sample?.();
      const rule = trade?.rule;
      const tradeSwitch = trade && !trade.stale ? { fromSymbol: trade.symbol,
        fromRuleId: rule && !rule.triggered && ['stop-one', 'trailing-stop', 'lower-low', 'breakout-one'].includes(rule.action) ? rule.id : null } : null;
      const extra = { channel: ch, pinned: pinned(), others: othersFor(ch), lastQty: lastQty(), now: now(), tradeSwitch };

      if (snap.autoRestart) return reply(200, { ...snap, ...extra });
      if (!snap.status || snap.status.stale) {
        if (Date.now() - (restartAt.get(ch) ?? 0) > 10000) await refreshRestart(ch);
        return reply(200, { ...snap, restart: restartView.get(ch) ?? null, ...extra });
      }
      return reply(200, { ...snap, ...extra });
    }
    if (req.method === 'GET' && url.pathname === '/api/bars') {
      try { return reply(200, await bars(url.searchParams.get('symbol'))); }
      catch (error) { return reply(400, { error: error.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/command') {

      const origin = req.headers.origin;
      let sameSite = !origin;
      try { sameSite ||= Boolean(host()) && new URL(origin).protocol === 'https:' && new URL(origin).hostname === host(); } catch { sameSite = false; }
      if (req.headers['x-tradingsys'] !== '1' || !sameSite) return reply(403, { error: 'Invalid request origin.' });
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 4096) return reply(413, { error: 'The command is too long.' }); }
      let cmd; try { cmd = JSON.parse(body); } catch { return reply(400, { error: 'Invalid command format.' }); }
      const ch = pick(cmd?.channel), r = readerOf(ch);
      if (busy.has(ch)) return reply(409, { error: 'The previous command is still being sent; wait a moment.' });
      busy.add(ch);
      let intent = null;
      try {
        if (cmd?.action === 'restart-backend') return await restartBackend(reply, ch, cmd);

        if (cmd?.action === 'switch' && readerFor) return await switchTrade(reply, cmd);
        const snap = r.snapshot();
        const s = snap.status;
        if (!s || s.stale) return reply(503, { error: 'The backend is not running: open the trading panel on the computer, or tap "Restart backend" here.' });
        if (cmd?.action === 'repair') { r.note?.('Repair: check started (no orders are placed; if a stop is waiting, the trading page is only read, not touched)'); await repair.before(text => r.note?.(text)); }
        const ping = JSON.parse(await send('STATUS', ch));
        if (ping.sessionId !== s.sessionId) return reply(409, { error: 'The backend has just changed; wait two seconds and tap again.' });
        intent = buildIntent(cmd, { sessionId: ping.sessionId, symbol: s.symbol, sessionEnd: Number(s.sessionEnd), ready: snap.ready, now: now() });
        const answer = await send(JSON.stringify(intent), ch);
        if (answer !== 'FORWARDED') return reply(502, { error: 'Delivery status unknown; do not tap again: check the log first.' });
        log({ event: 'mobileCommand', action: intent.action, id: intent.id, channel: ch });

        if (cmd.action === 'repair' && snap.ready?.chartRepair !== true) r.note?.('The backend is an old version, so the TradingView chart was not checked this time (the phone does not repair it separately while the backend runs). It is available after the backend restarts.');
        return reply(200, { id: intent.id, action: intent.action });
      } catch (error) {
        if (!error.unknown) return reply(400, { error: error.message });

        if (intent && intent.action !== 'switch') {
          const found = await lookupDelivery(intent.id, intent.sessionId, r);
          log({ event: 'mobileDeliveryLookup', id: intent.id, action: intent.action, found, channel: ch });
          if (found === 'received') return reply(200, { id: intent.id, action: intent.action, delivery: 'late' });
          if (found === 'none') return reply(409, { error: 'This command did not reach the backend (no record of it arrived within 30 s) and was not executed; you can tap again.', notDelivered: true });
          return reply(502, { error: 'Delivery status unknown: the backend exited (or changed session) while waiting for the receipt. Check the log and the broker\'s open orders and position before deciding whether to order again.' });
        }
        return reply(502, { error: 'Delivery status unknown; do not tap again: check the log first.' });
      } finally { busy.delete(ch); }
    }
    if (req.method === 'GET') {
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!/^[a-z0-9-]+\.(html|js|css|webmanifest|png|svg)$/.test(name)) return reply(404, { error: 'not found' });
      try { return reply(200, fs.readFileSync(path.join(staticDir, name)), TYPES[path.extname(name)]); }
      catch { return reply(404, { error: 'not found' }); }
    }
    return reply(405, { error: 'method not allowed' });
  };
}

async function main() {
  const port = Number(process.env.TRADINGSYS_MOBILE_PORT || 8771);
  const logFile = path.join(ROOT, 'output', 'mobile', 'mobile-server.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const log = data => { try { fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...data }) + '\n'); } catch {   } };
  let ownerLogin = null, hostName = null;
  const refreshOwner = async () => {
    try { const o = await tailscaleOwner(); ownerLogin = o.login; hostName = o.host; }
    catch (error) { log({ event: 'owner', error: error.message }); }
  };
  await refreshOwner();
  setInterval(refreshOwner, 10 * 60000).unref();

  const readers = new Map();
  const readerFor = ch => { if (!readers.has(ch)) readers.set(ch, createReader({ channel: ch })); return readers.get(ch); };
  setInterval(() => { for (const ch of knownChannels()) readerFor(ch).sample(); }, 2000).unref();
  const launcher = createLauncher();

  const defaultChannel = () => { const s = launcher.wanted(); return s ? channelFor(s) : CHANNEL; };
  const app = createApp({ owner: () => ownerLogin, host: () => hostName, reader: readerFor(CHANNEL), readerFor, launcher, defaultChannel, send: (line, ch) => psSend(line, { channel: ch ?? CHANNEL }), log });
  const server = http.createServer((req, res) => { app(req, res).catch(error => { log({ event: 'error', message: error.message }); try { res.writeHead(500); res.end(); } catch {   } }); });
  server.listen(port, '127.0.0.1', () => log({ event: 'listening', port, owner: Boolean(ownerLogin) }));
  server.on('error', error => { log({ event: 'fatal', message: error.message }); process.exit(1); });
}

module.exports = { buildIntent, formatEvent, ruleText, createReader, createApp, psSend, tailscaleOwner, createBars, createRepair, createLauncher, backendCommand, otherOf, knownChannels };
if (require.main === module) main().catch(error => { console.error(error.message); process.exit(1); });
