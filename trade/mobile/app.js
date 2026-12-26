'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const store = {
    get: (k, d) => { try { const v = localStorage.getItem('ts.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem('ts.' + k, JSON.stringify(v)); } catch {   } },
  };
  const prefs = { qty: store.get('qty', '10'), stopBits: store.get('stopBits', 0), buffer: store.get('buffer', 'atr'), privacy: store.get('privacy', false), minutes: store.get('chartMinutes', 1) };
  const WATCHERS = ['stop-one', 'trailing-stop', 'lower-low', 'breakout-one'];
  let snap = null, sending = false, watching = null, armed = null, armTimer = null, timer = null;
  let maxOn = false;
  let maxArmed = null;
  const chart = { bars: { bars: [], opend: [], trades: [] }, symbol: null, next: 0, span: null };

  let drag = null, stopHit = null, scale = null, dropped = null, dragEndedAt = 0;

  const viewing = { channel: store.get('channel', null), want: store.get('want', null) };
  function setView(channel, want = null) {
    viewing.channel = channel; viewing.want = want; store.set('channel', channel); store.set('want', want);
    disarm(); watching = null; heardUpTo = null; maxArmed = null;
    snap = { loading: true, pinned: snap?.pinned, recent: snap?.recent }; render(); poll();
  }
  const pinnedNow = () => (Array.isArray(snap?.pinned) ? snap.pinned : []);

  let qtyFor = null;
  function fillLastQty() {
    const sym = snap?.status?.symbol ?? (viewing.channel === 'trade' ? viewing.want : viewing.channel?.toUpperCase());
    if (!sym || sym === qtyFor) return;
    qtyFor = sym;
    const n = snap?.lastQty?.[sym], box = $('qty');
    if (!Number.isSafeInteger(n) || n <= 0 || document.activeElement === box) return;
    box.value = String(n); store.set('qty', box.value);
  }

  const mask = text => (prefs.privacy ? String(text).replace(/(This trade (?:gained|lost|broke even)) [+−-]?\d[\d.,]* USD \(([^)]*)\)/gi, '$1 $2').replace(/\d[\d,]*(\s*)shares?/gi, '*$1shares').replace(/\$\d[\d,]*(?:\.\d+)?/g, '$$*').replace(/\*+\d{3,4}/g, '*') : String(text));
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  const fmt = n => (Number.isFinite(Number(n)) ? Number(n).toFixed(2) : '—');
  const clock = t => new Date(t).toLocaleTimeString('en-GB', { hour12: false });
  const lowName = m => `${Number(m) === 5 ? 5 : 3}-min low`;
  const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };

  function blindLine(symbol, lowLabel, backupPrice, chartFix) {
    const hint = chartFix && chartFix.hint ? String(chartFix.hint).replace(/\.+$/, '') : 'If it is not back within a minute, click "Repair" below';
    if (backupPrice) return `Cannot read ${symbol} candles right now; the ${lowLabel} part is not working (price stop ${backupPrice} works as usual). ${hint}.`;
    return `Cannot read ${symbol} candles right now; this stop is not working (this layer of protection is off). ${hint}.`;
  }

  const moneyActions = new Set(['buy','breakout','close','stop-price','lower-low','lower-buffer','trailing-stop']);

  async function command(body, label, { clearLimit = true, symbol = snap?.status?.symbol, onMerged = null, channel = viewing.channel } = {}) {
    if (sending) return;
    let id=newId();
    if(moneyActions.has(body.action)) {
      const delivery=snap?.status?.delivery;
      if(!delivery || delivery.error){toast(delivery?.error || 'The backend does not provide the pending-confirmation guard; update the backend first.','bad');return;}

    }
    sending=true;render();
    try {
      const r=await fetch('/api/command',{method:'POST',headers:{'Content-Type':'application/json','X-TradingSys':'1'},cache:'no-store',body:JSON.stringify({...body,id,symbol,...(channel?{channel}:{})})});
      const j=await r.json().catch(()=>({}));
      if(!r.ok) { toast(j.error || 'Delivery not confirmed; check orders and position at the broker.','bad');return; }
      const target = body.action === 'switch' ? body.to : null;
      if (target) setView('trade', target);
      if(j.restarting) { toast(`Starting the ${j.symbol} backend (usually ready in 5–20 s)`);return; }
      if(!j.id) return;
      watching={id:j.id,label,at:Date.now(),received:false,onMerged,target};
      if(clearLimit) $('limit').value='';

      toast(target ? `Switching to ${target}; waiting for the backend…` : j.delivery==='late' ? `${mask(label)}: the pipe receipt was late but the backend has it; waiting for the result…` : `${mask(label)}: sent; waiting for the result…`);
    } catch { toast('Delivery not confirmed. Check orders and position at the broker first, and do not resubmit until verified.','bad'); }
    finally { sending=false;poll(); }
  }

  function confirmTap(button, text, run, key = null) {
    const symbol = snap?.status?.symbol;
    if (armed === button && armedSymbol === symbol && armedKey === key) { clearTimeout(armTimer); disarm(); run(symbol); return; }
    clearTimeout(armTimer); disarm();
    armed = button; armedSymbol = symbol; armedKey = key; button.dataset.text = button.textContent; button.textContent = text; button.classList.add('arm');
    armTimer = setTimeout(disarm, 3000);
  }
  let armedSymbol = null, armedKey = null;
  function disarm() {
    if (!armed) return;
    armed.classList.remove('arm'); if (armed.dataset.text) armed.textContent = armed.dataset.text; armed = null; armedSymbol = null; armedKey = null; render();
  }
  let toastTimer = null;
  function toast(text, tone = '') {
    const t = $('toast'); t.textContent = mask(text); t.className = `toast show ${tone}`;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = 'toast'; }, tone === 'bad' ? 6000 : 3500);
  }

  let audio = null, heardUpTo = null;
  const unlockAudio = () => { try { audio ??= new (window.AudioContext || window.webkitAudioContext)(); if (audio.state === 'suspended') audio.resume(); } catch {   } };
  document.addEventListener('pointerdown', unlockAudio, { passive: true });
  function chime(side) {
    if (!audio) return;
    const tones = side === 'buy' ? [1046.5, 1318.5] : [1318.5, 880];
    tones.forEach((f, i) => {
      const t0 = audio.currentTime + i * 0.145, o = audio.createOscillator(), g = audio.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.32, t0 + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.12);
      o.connect(g).connect(audio.destination); o.start(t0); o.stop(t0 + 0.13);
    });
  }

  function ringNewFills(log) {
    const fills = (log ?? []).filter(e => e.kind === 'fillVerified' && e.at);
    const latest = fills.reduce((m, e) => Math.max(m, e.at), 0);
    if (heardUpTo === null) { heardUpTo = latest; return; }
    for (const e of fills) if (e.at > heardUpTo && e.side) chime(e.side);
    heardUpTo = Math.max(heardUpTo, latest);
  }

  async function poll() {
    clearTimeout(timer);
    try {
      const asked = viewing.channel;
      const r = await fetch('/api/state' + (asked ? `?ch=${encodeURIComponent(asked)}` : ''), { cache: 'no-store' });
      if (r.status === 403) { snap = { denied: true }; render(); return; }
      const got = await r.json();
      if (asked !== viewing.channel) return;
      snap = got;
      if (snap.channel && snap.channel !== viewing.channel) { viewing.channel = snap.channel; store.set('channel', snap.channel); }
      fillLastQty();
      ringNewFills(snap.log);

      const res = watching ? snap.results?.[watching.id] : null;
      if (res?.received && !watching.target) watching.received = true;
      if (watching && res && (res.error || (watching.target ? res.status === 'rejected' : res.status))) {
        const text = res.error ? `Not executed: ${res.error}` : res.text || ({ 'fill-verified': 'Filled', merged: 'Merged into the active stop', cancelled: 'Rule cancelled' }[res.status] ?? `Result: ${res.status}`);
        toast(mask(`${watching.label}: ${text}`), res.error || /rejected|reconcile|disconnected|failed|pending-confirmation|pending-blocked/.test(res.status) ? 'bad' : 'good');
        if (res.status === 'merged') watching.onMerged?.();
        if (watching.target && snap.status?.symbol) {
          viewing.want = snap.status.symbol; store.set('want', viewing.want);
        }
        watching = null;
      } else if (watching?.target) {
        const { target, at } = watching;
        if (snap.ready?.symbol === target && snap.status?.symbol === target && !snap.status.stale) {
          toast(`${target} is ready`, 'good'); watching = null;
        } else if (Date.now() - at > 15000) {
          toast(`${target} is not ready yet; check the log.`, 'bad'); watching = null;
        }
      } else if (watching?.received && !watching.toldReceived) { watching.toldReceived = true; }
      else if (watching && Date.now() - watching.at > (watching.received ? 20 * 3600000 : 60000)) watching = null;
      if (armed && armedSymbol !== snap?.status?.symbol) disarm();
      loadBars();
    } catch { snap = { offline: true }; }
    render();
    if (document.visibilityState === 'visible') timer = setTimeout(poll, 1500);
  }

  async function loadBars() {
    const sym = snap?.status?.symbol;
    if (!sym) return;
    if (sym !== chart.symbol) { chart.symbol = sym; chart.bars = { bars: [], opend: [], trades: [] }; chart.next = 0; chart.span = null; }
    if (Date.now() < chart.next) return;
    chart.next = Date.now() + 5000;
    try { const r = await fetch(`/api/bars?symbol=${sym}`, { cache: 'no-store' }); if (r.ok && sym === chart.symbol) { chart.bars = await r.json(); drawChart(); } } catch { chart.next = Date.now() + 10000; }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') poll(); });

  function view() {
    const s = snap?.status, ready = snap?.ready ?? {};
    const online = Boolean(s && !s.stale && !snap.denied && !snap.offline);
    const authorized = online && Number(s.sessionEnd) > Date.now();
    const locked = online && s.reconcile === true;
    const away = online && /wrong tab\/symbol/.test(s.page ?? '');
    const narrow = online && /narrow layout/.test(s.page ?? '');
    const viaApi = online && s.orderRoute === 'api';
    const pageOk = !online || s.page === 'ok' || away || narrow || viaApi;

    const loggedOut = online && /logged out/.test(s.page ?? '');
    const orders = online && Number.isSafeInteger(s.working) ? s.working : 0;
    const position = online && Number.isSafeInteger(s.positionQuantity) ? s.positionQuantity : null;
    const hasPosition = position === null || position > 0;
    const rule = online ? s.rule : null;
    const watcher = rule && WATCHERS.includes(rule.action) && !rule.triggered ? rule : null;
    const inflight = sending || Boolean(watching && !watching.received);
    const idle = !rule && !inflight;
    const readyNow = online && authorized && !locked && !loggedOut && !inflight;
    const adding = Boolean(watcher && ['stop-one', 'trailing-stop', 'lower-low'].includes(watcher.action)) && !inflight;
    const waitingStop = adding ? watcher : null;
    const together = Boolean(waitingStop) && ready.stopsTogether === true;
    const addLower = together && ['stop-one','trailing-stop'].includes(waitingStop.action);
    const waitMin = waitingStop?.action === 'lower-low' ? (Number(waitingStop.minutes) === 5 ? 5 : 3) : 0;
    const selfHeal = ready.pageRepair === true;
    const chartOk = !online || s.chart !== false || selfHeal;
    const fiveOk = Array.isArray(ready.lowerLowMinutes) && ready.lowerLowMinutes.includes(5);
    const bufferNew = Array.isArray(ready.lowerLowBuffer) && ready.lowerLowBuffer.includes('none');
    const waitingLow = watcher?.action === 'lower-low' ? watcher : null;
    const shownBuffer = waitingLow ? (waitingLow.buffer === 'none' ? 'none' : 'atr') : prefs.buffer;
    const blind = Boolean(waitingLow) && online && s.chart === false;
    const backup = blind && waitingLow.threshold ? waitingLow : null;
    return { s, ready, online, authorized, locked, away, narrow, viaApi, pageOk, loggedOut, orders, position, hasPosition, rule, watcher, inflight, idle, readyNow, adding, waitingStop,
      together, addLower, waitMin, chartOk, fiveOk, bufferNew, waitingLow, shownBuffer, blind, backup };
  }
  function ruleText(r) {
    const low = lowName(r.minutes);
    if (r.action === 'stop-one') return `Price stop: sell all below ${fmt(r.threshold)}`;
    if (r.action === 'lower-low') {
      if (r.threshold) return r.reference ? `Low stop + price stop: sell all below ${low.replace(' low', '')} low ${fmt(r.reference)} or ${fmt(r.threshold)}` : `Low stop + price stop: sell all below ${fmt(r.threshold)} (${low.replace(' low', '')} low still awaiting confirmation)`;
      const how = r.buffer === 'none' ? ' (at the low)' : '';
      return r.reference ? `${low} stop${how}: sell all below ${fmt(r.reference)}` : `${low} stop${how}: waiting for a confirmed low`;
    }
    if (r.action === 'breakout-one') return `Breakout buy: above ${fmt(r.threshold)}, buy ${r.quantity} shares`;
    if (r.action === 'buy-one') return `Buy ${r.quantity ?? ''} shares`;
    return r.action === 'close-all' ? 'Sell all' : String(r.action);
  }

  function otherLine(o) {
    const parts = [];
    if (Number.isSafeInteger(o?.positionQuantity) && o.positionQuantity > 0) parts.push(`${o.positionQuantity} shares`);
    const r = o?.rule;
    if (r?.action) {
      const has = x => x !== null && x !== undefined;
      const what = r.action === 'stop-one' ? `Price stop ${fmt(r.threshold)}`
        : r.action === 'lower-low' ? `${lowName(r.minutes)}${has(r.reference) ? ` ${fmt(r.reference)}` : ''}${has(r.threshold) ? ` + price stop ${fmt(r.threshold)}` : ''}`
        : r.action === 'trailing-stop' ? `Trailing stop ${r.trailing?.percent}%${has(r.trailing?.level) ? ` ${fmt(r.trailing.level)}` : ''}`
        : r.action === 'breakout-one' ? `Breakout buy ${fmt(r.threshold)}` : String(r.action);
      parts.push(what + (r.triggered ? ' (triggered)' : ''));
    }
    return parts.length ? `${o.symbol} ${parts.join(' · ')}` : '';
  }

  function pageProblem(page) {
    const p = String(page ?? '');
    const table = [[/account identity mismatch/, 'the account was switched'], [/page data frozen/, 'its data is stuck (quotes on the page are not moving); the backend is reloading it'],
      [/reload unconfirmed/, 'a reload was sent but is not confirmed complete (Schwab API orders work as usual)'], [/positions table not proven loaded/, 'the positions table has not loaded yet'],
      [/positions unavailable or filtered/, 'the positions table is not showing all positions'], [/unverified live trading mode/, 'not in live trading mode'],
      [/unverified order book|unverified zero-fill order book/, 'the order activity section is unreadable'], [/working orders/, 'open orders cannot be counted in the order book'], [/CDP|transport unavailable/, 'lost connection to the backend']];
    for (const [re, text] of table) if (re.test(p)) return text;
    return p;
  }

  function autoRestartNote(a) {
    const left = Math.ceil((Number(a.at) + Number(a.delayMs) - Date.now()) / 1000);
    const when = left > 0 ? `${left} s to go, attempt ${a.attempt}` : `attempt ${a.attempt}, starting…`;
    return `The backend is auto-restarting (${when}): the executor exited${a.reason ? ` (${String(a.reason).replace(/\.+$/, '')})` : ''}; the supervisor brings it back up, re-reads the position and open orders from the broker, and restores untriggered stops from the saved record. No orders can be placed meanwhile.`;
  }
  function restartNote(r) {
    if (r?.possible) return 'The backend is not running. The dedicated Chrome and the trading page (signed in) are up: tap "Restart backend" below to bring it up from here (usually 5–20 s).';
    if (/Chrome is not running/.test(r?.reason ?? '')) return 'The backend is not running and neither is the dedicated Chrome: tap "Start dedicated Chrome" below, sign in to thinkorswim there, then tap "Restart backend".';
    if (r?.reason) return `The backend is not running and cannot be restarted from the phone now: ${r.reason}.`;
    return 'The backend is not running: open the trading panel on the computer (or click "Restart").';
  }
  function segment(id, value, enabled = true) {
    for (const b of $(id).querySelectorAll('button')) { b.setAttribute('aria-checked', String(b.dataset.v === value)); b.disabled = !enabled; }
  }

  function render() {
    const v = view(), { s } = v;
    if (drag && (drag.channel !== viewing.channel || drag.symbol !== s?.symbol)) {
      if (drag.moved) dragEndedAt = Date.now();
      drag = null;
    }
    const tr=s?.rule?.trailing;
    $('trailInfo').className='low-info'+((snap?.status?.stopSaveError||tr?.feedError)?' bad':'');
    $('trailInfo').textContent=snap?.status?.stopSaveError || (tr?.feedError?'The stop is not working':tr ? (tr.high===null?'Waiting for the first candle to close':`Trail ${tr.percent}% · high ${fmt(tr.high)} · stop ${fmt(tr.level)} · gap ${fmt(tr.lastClose-tr.level)}`) : '');

    let word = 'Ready', tone = '', note = '';
    if (snap?.denied) { word = 'No access'; tone = 'bad'; note = 'Only the computer owner\'s Tailscale account can use this.'; }
    else if (!snap || snap.offline) { word = 'Unreachable'; tone = 'bad'; note = 'The phone cannot reach the computer: check that Tailscale and the computer are on.'; }
    else if (watching?.target) { word = 'Switching'; tone = 'warn'; note = `Switching to ${watching.target}; waiting for the backend.`; }
    else if (snap.loading) { word = 'Connecting'; tone = 'idle'; }
    else if ((!s || s.stale) && snap.autoRestart) { word = 'Auto-restarting'; tone = 'warn'; note = autoRestartNote(snap.autoRestart); }
    else if (!s || s.stale) { word = 'Not ready'; tone = 'idle'; note = restartNote(snap.restart); }
    else if (!v.authorized) { word = 'Session over'; tone = 'idle'; note = 'This session is over (20:00 US Eastern). Click "Restart" on the computer to start a new one.'; }
    else if (v.locked) { word = 'Needs review'; tone = 'bad'; note = 'Sent, but no fill confirmed: the backend reconciles by itself and unlocks once this symbol has no open orders.'; }
    else if (v.loggedOut) { word = 'Logged out'; tone = 'bad'; note = 'thinkorswim is logged out: sign in again in the thinkorswim tab of the dedicated Chrome on the computer; the backend reconnects by itself (no restart needed).'; }

    else if (!v.pageOk) { word = 'Page problem'; tone = 'warn'; note = `Trading page now: ${pageProblem(s.page)}. The backend will fix it first when an order is placed.`; }
    else if (v.orders > 0) { word = 'Open orders'; tone = 'warn'; note = `${s.symbol} still has ${v.orders} unfilled order(s) at the broker. Let them fill or cancel them on the broker page before placing a new order. (Orders on other symbols do not matter here.)`; }
    else if (v.narrow) note = 'The trading page is squeezed into a narrow view (browser sidebar open or window too narrow): it is widened automatically when an order is placed or a stop triggers (the position cannot be read here meanwhile).';
    else if (v.away) note = `The trading page is currently on another view: when an order is placed or a stop triggers it is switched back to ${s.symbol} automatically (the position cannot be read here meanwhile).`;
    if (v.blind && word === 'Ready') { word = v.backup ? 'Low stop off' : 'Stop inactive'; tone = 'bad'; }
    setText($('ticker'), s?.symbol ?? (viewing.channel && viewing.channel !== 'trade' ? viewing.channel.toUpperCase() : viewing.want) ?? '—');
    setText($('word'), word); $('word').className = `word ${tone}`;
    const banner = $('banner'); setText(banner, mask(note)); banner.hidden = !note; banner.className = `banner ${tone === 'bad' ? 'bad' : ''}`;

    const others = (snap?.others ?? []).map(otherLine).filter(Boolean);
    setText($('otherLine'), mask(others.join(' | '))); $('otherLine').hidden = !others.length;

    const rs = snap?.restart, down = Boolean(snap && !snap.denied && !snap.offline && (!s || s.stale));
    const rb = $('restartBackend');
    rb.hidden = !(down && !watching?.target && !snap.autoRestart && rs && (rs.possible || /Chrome is not running/.test(rs.reason ?? '')));
    rb.disabled = sending;
    if (armed !== rb) setText(rb, rs?.possible ? 'Restart backend' : 'Start dedicated Chrome');
    const [guardText, guardTone] = !v.online || v.position === null ? ['', ''] : v.blind && !v.backup ? ['Stop inactive', 'bad alarm'] : v.waitingStop || (v.rule && ['stop-one', 'trailing-stop', 'lower-low'].includes(v.rule.action)) ? ['Stop armed', ''] : v.position > 0 ? ['No stop set', 'bad alarm'] : ['No position', 'idle'];
    setText($('guard'), guardText); $('guard').className = `guard ${guardTone}`;

    const shown = s?.symbol ?? viewing.want ?? (viewing.channel && viewing.channel !== 'trade' ? viewing.channel.toUpperCase() : null);
    const recent = (snap?.recent ?? []).filter(x => x !== shown);
    const other = recent[0] ?? pinnedNow().find(x => x !== shown && pinnedNow().includes(shown)) ?? (shown === 'SOXL' ? 'SOXS' : shown === 'SOXS' ? 'SOXL' : '');

    const canSwitch = Boolean(snap && !snap.denied && !snap.offline) && !sending && !v.inflight;
    if (armed !== $('switch')) setText($('switch'), other || 'Switch');
    $('switch').dataset.to = other;
    $('switch').disabled = !canSwitch || !other;
    const chips = recent.filter(x => x !== other).slice(0, 3);
    const box = $('recentChips');
    if (box.dataset.list !== chips.join(',')) {
      box.dataset.list = chips.join(',');
      box.replaceChildren(...chips.map(sym => { const b = document.createElement('button'); b.type = 'button'; b.className = 'chip'; b.dataset.to = sym; b.textContent = sym; return b; }));
    }
    for (const b of box.querySelectorAll('button')) { b.disabled = !canSwitch; if (armed !== b) setText(b, b.dataset.to); }
    $('switchOther').disabled = !canSwitch;
    $('privacy').setAttribute('aria-pressed', String(prefs.privacy)); setText($('privacyText'), prefs.privacy ? 'Hidden' : 'Privacy');

    setText($('quoteLabel'), s?.symbol ? `Last price · ${s.symbol}` : 'Last price');
    if (v.online && Number.isFinite(s.price)) {
      setText($('price'), fmt(s.price));
      const age = Math.round((snap.now - s.tradeTime) / 1000);
      setText($('tradeAt'), s.tradeTime ? (age > 30 ? `Last trade ${clock(s.tradeTime)} (${age} s ago)` : `Trade ${clock(s.tradeTime)}`) : '');
    } else { setText($('price'), '—'); setText($('tradeAt'), v.online ? 'No quote right now' : ''); }
    const p = v.position;
    setText($('position'), p === null ? '' : p > 0 ? mask(`Position ${p} shares${s.positionStatus === 'api-held' ? ' (per API)' : ''}`) : p < 0 ? mask(`Short ${-p} shares`) : 'Flat');
    $('position').className = `position ${p > 0 ? '' : 'flat'}`;
    if (v.online && p && s.averagePrice !== undefined && s.averagePrice !== null && s.openPnl !== undefined && s.openPnl !== null) {
      const up = s.openPnl > 0, down = s.openPnl < 0, sign = up ? '+' : down ? '−' : '';
      const pct = `${sign}${Math.abs(s.openPnlPct).toFixed(2)}%`;
      setText($('pnl'), prefs.privacy ? `${down ? 'Loss' : 'Gain'} ${pct}` : `${down ? 'Loss' : 'Gain'} ${sign}${Math.abs(s.openPnl).toFixed(2)} (${pct})`);
      $('pnl').className = `pnl ${up ? 'up' : down ? 'down' : ''}`;
      setText($('avg'), `Avg cost ${fmt(s.averagePrice)}`);
    } else { setText($('pnl'), v.online && p && s.costPending ? (s.costPending === 'waiting for broker' ? 'Avg cost: waiting for broker' : 'Avg cost not available now') : ''); $('pnl').className = 'pnl muted'; setText($('avg'), ''); }

    const stops = [];
    if (v.watcher && ['stop-one', 'trailing-stop', 'lower-low'].includes(v.watcher.action)) { if (v.watcher.threshold) stops.push(Number(v.watcher.threshold)); if (v.watcher.action === 'lower-low' && v.watcher.reference) stops.push(Number(v.watcher.reference)); }
    const below = stops.filter(x => v.online && x < s.price).sort((a, b) => b - a);
    setText($('stopGap'), below.length ? `To stop ${(s.price - below[0]).toFixed(2)} · ${((s.price - below[0]) / s.price * 100).toFixed(1)}%` : '');

    if (v.online && v.authorized) {
      const left = Math.max(0, s.sessionEnd - Date.now());
      setText($('countdown'), `${String(Math.floor(left / 3600000)).padStart(2, '0')}:${String(Math.floor(left / 60000) % 60).padStart(2, '0')}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}`);
      setText($('sessionEnd'), `until ${new Date(s.sessionEnd).toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit' })}`);
    } else { setText($('countdown'), '--:--:--'); setText($('sessionEnd'), ''); }
    for (const b of $('chartTabs').querySelectorAll('button')) b.setAttribute('aria-checked', String(Number(b.dataset.m) === prefs.minutes));

    const lines = [];
    if (v.rule) lines.push(`${s.symbol} ${ruleText(v.rule)} · ${v.rule.triggered ? 'Triggered; placing order' : WATCHERS.includes(v.rule.action) ? 'Watching' : 'Running'}`);
    if (v.rule?.blockedReason) lines.push(v.rule.blockedReason);

    const waitBars = v.rule?.waitingBars === true && !v.blind, standby = v.rule?.flatStandby === true;
    if (waitBars) lines.push(v.rule.threshold !== undefined && v.rule.threshold !== null ? 'Low stop is waiting for candles; the price stop works as usual' : 'Low stop is waiting for candles (it resumes by itself once candles return; the low-stop part is not active right now)');
    if (standby) lines.push(v.rule.standby || 'Flat standby');
    if (v.blind) lines.push(blindLine(s.symbol, lowName(v.waitingLow.minutes), v.backup ? fmt(v.backup.threshold) : '', s.chartFix));
    setText($('activeText'), mask(lines.length ? lines.join('\n') : v.readyNow ? 'No active instructions' : '—'));
    $('activeText').className = `rule ${v.blind ? 'bad' : standby ? 'idle' : v.watcher || waitBars ? 'warn' : ''}`;
    $('cancel').hidden = !v.watcher;
    $('cancel').disabled = !(v.readyNow && v.watcher);

    const qty = $('qty'); qty.classList.toggle('secret', prefs.privacy); $('qtyMask').hidden = !prefs.privacy || document.activeElement === qty;

    const mx = maxOn ? maxBuy() : null;
    $('maxBtn').setAttribute('aria-pressed', String(maxOn)); $('qtyMax').hidden = !maxOn; $('maxNote').hidden = !maxOn;
    if (maxOn) {
      setText($('qtyMax'), mx.quantity ? (prefs.privacy ? '*' : String(mx.quantity)) : '—');
      setText($('maxNote'), mx.quantity ? mask(`Max ${mx.quantity} shares @ ${mx.price}`) : `Max cannot place an order now: ${mx.reason}`);
      $('maxNote').className = `hint ${mx.quantity ? '' : 'bad'}`;
    }
    const qText = maxOn ? (mx.quantity ? String(mx.quantity) : '') : qty.value.trim(), qOk = /^[0-9]+$/.test(qText) && Number(qText) > 0;
    $('buy').disabled = !(v.readyNow && (v.idle || v.adding) && v.orders === 0 && qOk);
    if (armed !== $('buy')) setText($('buy'), mask(`${v.adding ? 'Add' : 'Buy'}${qOk ? ` ${qText} shares` : ''}`));
    $('close').disabled = !(v.readyNow && v.hasPosition && v.orders === 0 && (v.idle || v.watcher));
    if (armed !== $('close')) setText($('close'), p > 0 ? mask(`Sell all ${p} shares`) : 'Sell all');
    setText($('stopLabel'), v.adding ? '' : 'Stop after buy');
    $('stopKind').hidden = v.adding;
    for (const b of $('stopKind').querySelectorAll('button')) { const bit = Number(b.dataset.bit); b.setAttribute('aria-pressed', String(bit === 0 ? prefs.stopBits === 0 : Boolean(prefs.stopBits & bit))); }
    $('stopPriceRow').hidden = v.adding || !(prefs.stopBits & 1);

    $('priceStop').disabled = !(v.readyNow && v.hasPosition && v.orders === 0 && (v.idle || v.together));
    setText($('priceStop'), !v.together ? 'Price stop' : v.waitingStop.threshold ? 'Change stop' : 'Add price stop');
    setText($('lower'), v.addLower ? 'Add 3-min low' : v.waitMin === 5 ? 'Switch to 3-min' : '3-min low stop');
    setText($('lower5'), v.addLower ? 'Add 5-min low' : v.waitMin === 3 ? 'Switch to 5-min' : '5-min low stop');
    $('trailSet').disabled=$('priceStop').disabled;
    $('lower').disabled = $('priceStop').disabled || !((v.idle || v.addLower || v.waitMin === 5) && v.chartOk);
    $('lower5').disabled = $('priceStop').disabled || !((v.idle || v.addLower || v.waitMin === 3) && v.chartOk && v.fiveOk);
    setText($('lowerInfo'), !v.online ? '' : s.chart === false ? `No candles. Click "Repair" below to open the ${s.symbol} chart in TradingView`
      : s.swingLow === null || s.swingLow === undefined ? 'No usable low yet'
      : Number.isFinite(s.price) && s.price < s.swingLow ? `Reference low ${fmt(s.swingLow)} · price is making new lows below it: the reference moves down after this 3-minute bar closes`
      : v.shownBuffer !== 'none' && s.swingStop !== null && s.swingStop !== undefined && s.swingStop !== s.swingLow ? `Low ${fmt(s.swingLow)} · sell below ${fmt(s.swingStop)}`
      : `Reference low ${fmt(s.swingLow)} · sells below it`);
    setText($('lowerInfo5'), !v.online ? '' : !v.fiveOk ? 'Old backend: available after "Restart"' : s.chart === false ? 'No candles'
      : s.swingLow5 === null || s.swingLow5 === undefined ? 'No 5-minute low yet (TradingView needs a 1-minute chart)'
      : Number.isFinite(s.price) && s.price < s.swingLow5 ? `Low ${fmt(s.swingLow5)} · price is below it: moves down after this 5-minute bar closes`
      : v.shownBuffer !== 'none' && s.swingStop5 !== null && s.swingStop5 !== undefined && s.swingStop5 !== s.swingLow5 ? `Low ${fmt(s.swingLow5)} · sell below ${fmt(s.swingStop5)}`
      : `Low ${fmt(s.swingLow5)} · sells below it`);
    segment('buffer', v.shownBuffer, v.online);
    $('buffer').querySelector('[data-v="none"]').disabled = !(v.bufferNew || v.shownBuffer === 'none');

    const sourceNew = Array.isArray(v.ready.barSources) && v.ready.barSources.includes('opend');
    const preferredSource = s?.barPreferred || 'auto';
    segment('source', v.online && sourceNew ? preferredSource : '', v.online && sourceNew && !v.inflight);
    const names = { auto: 'Auto', tradingview: 'TradingView', opend: 'OpenD', schwab: 'Schwab bars', trades: 'Built from Schwab trades' };
    const sourceName = src => { const parts = String(src).split('+').filter(x => x && x !== 'none'); const n = parts.map(x => names[x] ?? x); return parts.length > 1 && parts.at(-1) === 'trades' ? `${n[0]} (last minute or two filled in from trade prices)` : n.join(' + '); };
    setText($('sourceInfo'), !v.online ? '' : !sourceNew ? '' : s.chart === false ? `No source can provide candles: ${s.barProblem ?? ''}`
      : (s.barFellBack || s.barSkipped) ? `Using ${sourceName(s.barSource)}${s.barFellBack ? ` (${sourceName(preferredSource)} is unavailable right now, switched automatically)` : s.barSkipped ? ` (${s.barSkipped})` : ''}${s.barLastAt ? `, latest bar ${new Date(s.barLastAt).toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit' })}` : ''}` : '');
    $('sourceInfo').className = `hint ${v.online && (s.chart === false || s.barFellBack || s.barSkipped) ? 'warn' : ''}`;

    const routeNew = Array.isArray(v.ready.orderRoutes) && v.ready.orderRoutes.includes('auto');
    segment('route', v.online && routeNew ? s.orderRoutePreferred ?? 'auto' : '', v.online && routeNew && !v.inflight);
    setText($('routeInfo'), !v.online ? '' : !routeNew ? '' : s.orderRouteProblem ? `The Schwab API did not go through (${s.orderRouteProblem}); trying again in 3 minutes` : '');
    $('routeInfo').className = `hint ${v.online && s.orderRouteProblem ? 'warn' : ''}`;

    $('breakout').disabled = !(v.readyNow && v.idle && v.orders === 0);

    const list = $('log'), rows = (snap?.log ?? []).slice().reverse();
    const html = rows.map(row => {
      const cls = /Filled|Position added/.test(row.text) ? 'fill' : /rejected the order|Not executed|not executed|with an error|raised an error|no longer active|not carried over|not repaired|[Dd]isconnected|[Ll]ost connection|do(?:es)? not match|[Nn]eeds review|no fill confirmed|did not succeed|could not place the order/.test(row.text) ? 'bad' : /[Tt]rigger|Note:|[Oo]rder cancelled|order was cancelled|re-plac|unfilled|not filled|without a fill|rollover|switched back|switching back|[Ww]iden|[Rr]eload|fast switch|[Rr]estarting|[Cc]hecking|[Rr]epairing|[Rr]econnecting|[Ss]witching|[Rr]eopening|[Ss]tarting|re-reading|[Rr]etrying|using the web page instead|goes through the web page instead/.test(row.text) ? 'warn' : '';
      const esc = mask(row.text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      return `<li><time>${row.at ? clock(row.at) : ''}</time><span class="${cls}">${esc}</span></li>`;
    }).join('') || '<li><span class="empty">No records yet</span></li>';
    if (list.dataset.html !== html) { list.innerHTML = html; list.dataset.html = html; }
    $('repair').disabled = !v.online || v.inflight;
    const end = v.online && v.authorized ? new Date(s.sessionEnd).toLocaleString('en-GB', { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const money = n => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const funds = v.online && Number.isFinite(s.accountValue) ? `Equity ${money(s.accountValue)} · available ${money(s.buyingPower)} · ` : '';
    setText($('account'), v.online && v.authorized ? mask(`${s.account ? `Account ${s.account} · ` : ''}${funds}rules watched until ${end}`) : '');
    drawChart();
  }

  function points() {
    const b = chart.bars, s = snap?.status;
    let bars, last;

    if (b.chart?.rows?.length && Date.now() - b.chart.at < 180000) bars = [...b.chart.rows];
    else {
      bars = [...(b.bars ?? [])];
      last = bars.length ? bars.at(-1)[0] : 0;
      if (!String(s?.barSource ?? '').startsWith('trades')) bars = bars.concat((b.opend ?? []).filter(r => r[0] > last));
      last = bars.length ? bars.at(-1)[0] : 0;
      bars = bars.concat((b.trades ?? []).filter(r => r[0] > last));
    }
    last = bars.length ? bars.at(-1)[0] + 59999 : 0;
    const all = bars.concat((snap?.prices ?? []).filter(p => p[0] > last));
    for (let i = all.length - 1; i >= 1; i--) if (all[i][0] - all[i - 1][0] >= 7200000) { if (all.length - i >= 5) return all.slice(i); break; }
    return all;
  }
  function candles(pts, minutes) {
    const size = minutes * 60000, out = [];
    let cur = null;
    for (const p of pts) {
      const start = Math.floor(p[0] / size) * size, c = p[1], o = p.length >= 5 ? p[2] : c, hi = p.length >= 5 ? p[3] : c, lo = p.length >= 5 ? p[4] : c;
      if (!cur || cur.t !== start) { cur = { t: start, o, h: hi, l: lo, c }; out.push(cur); }
      else { cur.h = Math.max(cur.h, hi); cur.l = Math.min(cur.l, lo); cur.c = c; }
    }
    return out;
  }
  const defaultSpan = () => prefs.minutes * 60 * 60000;
  function windowed(pts) {
    const span = chart.span ?? defaultSpan();
    if (!Number.isFinite(span) || pts.length < 2) return pts;
    const from = pts.at(-1)[0] - span;
    if (pts[0][0] >= from) return pts;
    let i = 0; while (pts[i + 1][0] <= from) i++;
    const a = pts[i], b = pts[i + 1], edge = b[0] > a[0] ? a[1] + (b[1] - a[1]) * (from - a[0]) / (b[0] - a[0]) : b[1];
    return [[from, edge], ...pts.slice(i + 1)];
  }
  function zoom(factor) {
    const pts = points();
    if (pts.length < 2) return;
    const full = pts.at(-1)[0] - pts[0][0];
    if (full <= 0) return;
    let span = Math.min(chart.span ?? defaultSpan(), full) * factor;
    span = Math.max(Math.max(300000, prefs.minutes * 600000), span);
    chart.span = span >= full ? Infinity : span;
    drawChart();
  }

  const STOP_RED = '#E0463A', STOP_FAINT = '#7B2F2A';
  const sentStop = () => (dropped && (sending || (watching && !watching.received && watching.label === dropped.label)) ? dropped.price : null);
  function armedStop(v) {
    const sent = sentStop();
    if (sent !== null) return sent;
    return v.watcher && ['stop-one', 'lower-low'].includes(v.watcher.action) && v.watcher.threshold ? Number(v.watcher.threshold) : null;
  }
  function stopLine(v) {
    if (!v.online || !(v.position > 0) || !Number.isFinite(v.s.price)) return null;
    const armed = armedStop(v);
    return { price: armed ?? Math.round(v.s.price * 99) / 100, armed: armed !== null };
  }
  function levels(v) {
    const s = v.s, out = [];
    if (!v.online) return out;
    if (v.watcher?.action === 'trailing-stop' && v.watcher.threshold) out.push({ price: Number(v.watcher.threshold), from: null });
    const armed = armedStop(v), line = stopLine(v);
    if (armed !== null) out.push({ price: armed, from: null, stop: true, color: STOP_RED });
    else if (line) out.push({ price: line.price, from: null, stop: true, handle: true, color: STOP_FAINT });
    if (s.chart === false) return out;
    const armedMinutes = v.waitingLow ? (Number(v.waitingLow.minutes) === 5 ? 5 : 3) : 0;
    for (const m of [3, 5]) {
      const suffix = m === 5 ? '5' : '';
      let stopAt = s[`swingStop${suffix}`];
      if (stopAt === null || stopAt === undefined || v.shownBuffer === 'none') stopAt = s[`swingLow${suffix}`];
      let from = s[`swingStart${suffix}`];
      if (armedMinutes === m && v.waitingLow.reference) { stopAt = v.waitingLow.reference; if (snap.ruleReferenceStart) from = snap.ruleReferenceStart; }
      if (stopAt !== null && stopAt !== undefined && from) out.push({ price: Number(stopAt), from: Number(from), minutes: m, color: m === 5 ? '#B07CFF' : '#4C9BFF', armed: armedMinutes === m });
    }

    if (v.position > 0 && s.averagePrice !== null && s.averagePrice !== undefined) out.push({ price: Number(s.averagePrice), from: null, cost: true, color: '#F26B1D' });
    return out;
  }

  function levelTip(l) {
    if (l.cost) return `Entry cost ${fmt(l.price)}: average cost of the current position`;
    if (l.from === null) return `Price stop ${fmt(l.price)}: sells all if the price falls below`;
    return `${l.minutes}-min low stop ${fmt(l.price)}${l.armed ? ': watching; sells all if the price falls below' : ': not being watched, shown for reference only'}`;
  }
  let hits = [];
  const hit = (x0, y0, x1, y1, l) => hits.push({ x0, y0, x1, y1, y: (y0 + y1) / 2, text: levelTip(l) });
  function drawChart() {
    const c = $('chart'), dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    hits = []; stopHit = null;
    g.font = '12px "DIN Condensed", "Bahnschrift", sans-serif'; g.textBaseline = 'middle';
    const pts = points();
    if (pts.length < 2) { g.fillStyle = '#6C7075'; g.textAlign = 'center'; g.fillText(snap?.status ? 'Minute chart not loaded yet' : '', w / 2, h / 2); g.textAlign = 'left'; return; }

    const v = view(), lv = levels(v).map(l => (l.stop && drag ? { ...l, price: drag.price, handle: false, color: STOP_RED } : l));
    const bars = candles(windowed(pts), prefs.minutes), n = bars.length;
    if (!n) return;
    const left = 2, right = w - 44, top = 8, bottom = h - 18;
    let low = Math.min(...bars.map(b => b.l)), high = Math.max(...bars.map(b => b.h));
    for (const l of lv) {
      const range = high - low;
      if (l.price > low - range * 0.6 && l.price < low) low = l.price;
      if (l.stop && l.price < low) low = l.price;
      if (l.cost && l.price > high && l.price < high + range * 0.6) high = l.price;
    }
    if (high - low < 0.02) { high += 0.01; low -= 0.01; }
    const pad = (high - low) * 0.08; high += pad; low -= pad;
    if (drag) { low = drag.low; high = drag.high; }
    scale = { low, high, top, bottom, left, right };
    const slot = (right - left) / Math.max(n, 1), cx = i => left + slot * (i + 0.5), y = p => top + (bottom - top) * (high - p) / (high - low);

    const stopL = lv.find(l => l.stop && (drag || (l.price >= low && l.price <= high)));
    const stopY = stopL ? y(Math.min(high, Math.max(low, stopL.price))) : null;

    const marks = lv.filter(l => (l.from !== null || l.cost || (l.stop && !drag)) && l.price >= low && l.price <= high);

    const ys = marks.map(m => y(m.price)), order = ys.map((_, i) => i).sort((a, b) => ys[a] - ys[b]), tag = [...ys];
    for (let k = 1; k < order.length; k++) if (tag[order[k]] - tag[order[k - 1]] < 14) tag[order[k]] = tag[order[k - 1]] + 14;
    const si = marks.findIndex(m => m.stop), stopTagY = si >= 0 ? tag[si] : stopY;
    g.strokeStyle = '#2A2D30'; g.lineWidth = 1;
    for (let i = 0; i < 3; i++) {
      const p = low + (high - low) * (0.15 + 0.35 * i), yy = Math.round(y(p)) + 0.5;
      g.beginPath(); g.moveTo(left, yy); g.lineTo(right, yy); g.stroke();
      if (!tag.some(t => Math.abs(t - yy) < 14) && !(stopTagY !== null && Math.abs(stopTagY - yy) < 14)) { g.fillStyle = '#6C7075'; g.fillText(fmt(p), right + 6, yy); }
    }
    marks.forEach((m, i) => {
      if (m.stop || (drag && stopY !== null && Math.abs(tag[i] - stopY) < 14)) return;
      g.fillStyle = m.color; g.fillText(fmt(m.price), right + 6, tag[i]); hit(right + 2, tag[i] - 9, w, tag[i] + 9, m);
    });

    g.fillStyle = '#6C7075'; g.textBaseline = 'alphabetic';
    for (const k of [...new Set([0, Math.floor((n - 1) / 2), n - 1])]) {
      const label = new Date(bars[k].t).toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit' });
      g.textAlign = k === 0 ? 'left' : k === n - 1 ? 'right' : 'center';
      g.fillText(label, k === 0 ? left : k === n - 1 ? right : cx(k), h - 3);
    }
    g.textAlign = 'left'; g.textBaseline = 'middle';

    const size = prefs.minutes * 60000;
    g.setLineDash([2, 3]); g.strokeStyle = '#2A2D30';
    for (let i = 1; i < n; i++) if (bars[i].t - bars[i - 1].t > Math.max(900000, 2 * size)) { const gx = cx(i) - slot / 2; g.beginPath(); g.moveTo(gx, top); g.lineTo(gx, bottom); g.stroke(); }
    g.setLineDash([]);

    const body = Math.max(1, slot * 0.62);
    for (let i = 0; i < n; i++) {
      const b = bars[i], x = cx(i), color = b.c >= b.o ? '#3DBE7A' : '#E0463A';
      let yh = y(b.h), yl = y(b.l); if (yl - yh < 1) yl = yh + 1;
      g.strokeStyle = color; g.beginPath(); g.moveTo(x, yh); g.lineTo(x, yl); g.stroke();
      if (body >= 2) { const yo = y(Math.max(b.o, b.c)), yc = y(Math.min(b.o, b.c)); g.fillStyle = color; g.fillRect(x - body / 2, yo, body, Math.max(1, yc - yo)); }
    }

    for (const l of lv) {
      if (!(l.stop && stopY !== null) && (l.price < low || l.price > high)) continue;
      const sy = l.stop && stopY !== null ? stopY : y(l.price);

      if (l.handle) { g.strokeStyle = l.color; g.lineWidth = 1; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(left, sy); g.lineTo(right, sy); g.stroke(); g.setLineDash([]); continue; }
      if (l.cost) { g.strokeStyle = l.color; g.lineWidth = 1.2; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(left, sy); g.lineTo(right + 4, sy); g.stroke(); g.setLineDash([]); hit(left, sy - 6, right + 4, sy + 6, l); continue; }
      if (l.from === null) { g.strokeStyle = '#E0463A'; g.lineWidth = 1.4; g.setLineDash([6, 4]); g.beginPath(); g.moveTo(left, sy); g.lineTo(right, sy); g.stroke(); g.setLineDash([]); hit(left, sy - 6, right, sy + 6, l); continue; }
      let k = -1; for (let i = 0; i < n; i++) { if (bars[i].t <= l.from) k = i; else break; }
      let x0 = k >= 0 ? cx(k) - slot / 2 : left, x1 = x0 + Math.max(14, slot * Math.max(1, l.minutes / prefs.minutes));
      if (x1 > right) { x0 -= x1 - right; x1 = right; }
      g.strokeStyle = l.color; g.lineWidth = l.armed ? 3.5 : 2.5; g.beginPath(); g.moveTo(Math.max(left, x0), sy); g.lineTo(x1, sy); g.stroke();
      g.lineWidth = l.armed ? 1.4 : 1; g.beginPath(); g.moveTo(x1, sy); g.lineTo(right + 4, sy); g.stroke();
      hit(Math.max(left, x0), sy - 6, right + 4, sy + 6, l);
    }
    g.lineWidth = 1;
    const lastBar = bars[n - 1];
    g.fillStyle = '#F26B1D'; g.beginPath(); g.arc(cx(n - 1), y(lastBar.c), 3, 0, Math.PI * 2); g.fill();

    if (stopL) {
      const tx = right + 2, th = 18, t = { x0: tx, y0: stopTagY - th / 2, x1: w, y1: stopTagY + th / 2 };
      if (!stopL.handle) { g.fillStyle = STOP_RED; g.fillRect(t.x0, t.y0, t.x1 - t.x0, th); hit(t.x0, t.y0, t.x1, t.y1, stopL); }
      g.fillStyle = stopL.handle ? STOP_FAINT : '#EDEDE8'; g.textAlign = 'center'; g.fillText(fmt(stopL.price), (t.x0 + t.x1) / 2, stopTagY); g.textAlign = 'left';
      stopHit = { y: stopY, price: stopL.price, left, right, tag: t };
    }
  }

  const canvas = $('chart');
  let pinch = null, lastTap = 0;
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

  function onStop(clientX, clientY) {
    if (!stopHit || !scale || !stopLine(view()) || $('priceStop').disabled) return false;
    const r = canvas.getBoundingClientRect(), x = clientX - r.left, yy = clientY - r.top, t = stopHit.tag;
    return x >= t.x0 - 8 && x <= t.x1 && yy >= t.y0 - 12 && yy <= t.y1 + 12;
  }
  function grab(clientX, clientY) {
    if (!onStop(clientX, clientY)) return false;
    drag = { y0: clientY, start: stopHit.price, price: stopHit.price, moved: false, armed: stopLine(view()).armed,
      low: scale.low, high: scale.high, top: scale.top, bottom: scale.bottom, channel: viewing.channel, symbol: snap?.status?.symbol };
    tipBox.hidden = true;
    return true;
  }
  function dragTo(clientY) {
    if (!drag || (!drag.moved && Math.abs(clientY - drag.y0) < 4)) return;
    drag.moved = true;
    const p = drag.start - (clientY - drag.y0) * (drag.high - drag.low) / (drag.bottom - drag.top);
    drag.price = Math.max(0.01, Math.round(p * 100) / 100);
    drawChart();
  }
  function drop() {
    const d = drag; drag = null;
    if (!d) return;
    drawChart();
    if (!d.moved) return;
    dragEndedAt = Date.now();
    if (d.channel !== viewing.channel || d.symbol !== snap?.status?.symbol) return;
    const last = snap?.status?.price;
    if (!Number.isFinite(last) || d.price >= last) return;
    if ((d.armed && d.price === d.start) || $('priceStop').disabled) return;
    const t = d.price.toFixed(2);
    $('threshold').value = t;
    dropped = { price: d.price, label: `Price stop ${t}` };
    sendPriceStop();
  }
  const cancelDrag = () => { if (drag) { drag = null; drawChart(); } };
  canvas.addEventListener('touchstart', e => {
    if (e.touches.length === 2) { cancelDrag(); pinch = { d: dist(e.touches), span: chart.span }; e.preventDefault(); }
    else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTap < 300) { chart.span = null; drawChart(); e.preventDefault(); }
      else if (grab(e.touches[0].clientX, e.touches[0].clientY)) e.preventDefault();
      lastTap = now;
    }
  }, { passive: false });
  canvas.addEventListener('touchmove', e => {
    if (drag && e.touches.length === 1) { e.preventDefault(); dragTo(e.touches[0].clientY); return; }
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const d = dist(e.touches); if (d < 10) return;
    const saved = chart.span; chart.span = pinch.span; zoom(pinch.d / d); if (!Number.isFinite(chart.span) && !Number.isFinite(saved)) {   }
  }, { passive: false });
  canvas.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; if (drag && e.touches.length === 0) drop(); });
  canvas.addEventListener('touchcancel', cancelDrag);
  canvas.addEventListener('wheel', e => { e.preventDefault(); zoom(Math.pow(0.8, -e.deltaY / 120)); }, { passive: false });
  canvas.addEventListener('dblclick', () => { chart.span = null; drawChart(); });

  const tipBox = $('chartTip');
  let tipTimer = 0;
  function tipAt(clientX, clientY, sticky) {
    const r = canvas.getBoundingClientRect(), x = clientX - r.left, y = clientY - r.top;
    let best = null;
    for (const t of hits) if (x >= t.x0 && x <= t.x1 && y >= t.y0 && y <= t.y1 && (!best || Math.abs(t.y - y) < Math.abs(best.y - y))) best = t;
    clearTimeout(tipTimer);
    if (!best) { tipBox.hidden = true; return; }
    tipBox.textContent = mask(best.text); tipBox.hidden = false;
    const bw = tipBox.offsetWidth, top = canvas.offsetTop + y + 14;
    tipBox.style.left = `${Math.max(0, Math.min(canvas.offsetLeft + x - bw / 2, canvas.offsetLeft + r.width - bw))}px`;
    tipBox.style.top = `${top}px`;
    if (sticky) tipTimer = setTimeout(() => { tipBox.hidden = true; }, 3000);
  }

  canvas.addEventListener('pointerdown', e => { if (e.pointerType === 'mouse' && e.button === 0 && grab(e.clientX, e.clientY)) { canvas.setPointerCapture?.(e.pointerId); e.preventDefault(); } });
  canvas.addEventListener('pointermove', e => {
    if (e.pointerType !== 'mouse') return;
    if (drag) { dragTo(e.clientY); return; }
    canvas.style.cursor = onStop(e.clientX, e.clientY) ? 'ns-resize' : '';
    tipAt(e.clientX, e.clientY, false);
  });
  canvas.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') tipBox.hidden = true; });

  canvas.addEventListener('pointerup', e => {
    if (e.pointerType === 'mouse') { if (drag) drop(); return; }
    if (!pinch && !drag?.moved && Date.now() - dragEndedAt > 400) tipAt(e.clientX, e.clientY, true);
  });
  canvas.addEventListener('pointercancel', e => { if (e.pointerType === 'mouse') cancelDrag(); });
  $('chartTabs').addEventListener('click', e => { const m = Number(e.target.closest('button')?.dataset.m); if ([1, 3, 5].includes(m) && m !== prefs.minutes) { prefs.minutes = m; store.set('chartMinutes', m); chart.span = null; render(); } });

  const qty = $('qty');
  qty.value = prefs.qty;
  qty.addEventListener('input', () => { qty.value = qty.value.replace(/\D/g, '').slice(0, 6); store.set('qty', qty.value); render(); });
  $('qtyMask').addEventListener('click', () => { $('qtyMask').hidden = true; qty.focus(); });
  qty.addEventListener('focus', () => { $('qtyMask').hidden = true; if (maxOn) { maxOn = false; render(); } });
  qty.addEventListener('blur', () => render());
  $('presets').addEventListener('click', e => { const q = e.target.closest('button')?.dataset.q; if (q) { maxOn = false; qty.value = q; store.set('qty', q); render(); } });

  $('maxBtn').addEventListener('click', () => {
    maxOn = !maxOn;
    if (armed === $('buy')) { clearTimeout(armTimer); disarm(); }
    if (maxOn && $('moreBody').hidden) { $('moreBody').hidden = false; $('moreToggle').setAttribute('aria-expanded', 'true'); setText($('moreToggle'), 'Less'); }
    render();
  });

  $('limit').addEventListener('input', () => { if (!maxOn) return; if (armed === $('buy')) { clearTimeout(armTimer); disarm(); } render(); });
  $('qtyMax').addEventListener('click', () => { maxOn = false; render(); qty.focus(); });

  $('stopKind').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    const bit = Number(b.dataset.bit);
    let next = bit === 0 ? 0 : prefs.stopBits ^ bit;
    if (bit === 2 && (next & 2)) next &= ~4;
    if (bit === 4 && (next & 4)) next &= ~2;
    prefs.stopBits = next; store.set('stopBits', next); render();
  });
  const stopKind = adding => {
    if (adding) return 'none';
    const sel = prefs.stopBits, lowPart = sel & 2 ? 'lower' : sel & 4 ? 'lower5' : '';
    return sel & 1 ? (lowPart ? lowPart.replace('lower', 'both') : 'price') : lowPart || 'none';
  };
  const common = () => ({ limit: $('limit').value, watch: $('watch').value });

  function maxBuy() {
    const m = snap?.status?.maxBuy;
    if (snap?.ready?.maxBuy !== true || snap?.ready?.maxBuyFixedLimit !== true) return { reason: 'The running backend is an old version without fixed-price Max (when flat, click "Restart" on the computer)' };
    const limitText = $('limit').value.trim();
    if (!limitText) return { reason: 'Max needs a limit price under "More" first (the order price; the order rests at this price)' };
    const price = Number(limitText), places = limitText.includes('.') ? limitText.length - limitText.indexOf('.') - 1 : 0;
    if (!/^[0-9]+(?:\.[0-9]+)?$/.test(limitText) || !(price > 0) || price > 100000) return { reason: 'Invalid limit price (enter a number, e.g. 43.20)' };
    if (places > (price >= 1 ? 2 : 4)) return { reason: `Limit ${limitText} has the wrong number of decimals: at most 2 from 1 USD up, at most 4 below 1 USD` };
    if (!m) return { reason: 'The backend has not reported available funds yet; wait a few seconds' };
    if (snap?.status?.orderRoute !== 'api') return { reason: 'Now on the web channel (overnight session, or API temporarily unavailable); fixed-price Max only uses the Schwab API' };
    if (!Number.isFinite(m.funds)) return { reason: m.reason || 'The backend did not report available funds' };

    const n = Math.floor(Math.floor(m.funds * 100 + 1e-6) * 100 / Math.round(price * 10000));
    if (!Number.isSafeInteger(n) || n < 1) return { reason: 'Not enough available cash to buy 1 share at this limit price' };
    return { quantity: n, price: limitText, limitText };
  }
  $('buy').addEventListener('click', e => {
    const v = view(), mx = maxOn ? maxBuy() : null, q = mx ? String(mx.quantity ?? '') : qty.value.trim(), kind = stopKind(v.adding);
    if (mx && !mx.quantity) { toast(`Max order not placed: ${mx.reason}`, 'bad'); return; }
    if (/price|both/.test(kind) && !(Number($('stopPrice').value) > 0)) { toast('"Price" is selected; enter a stop price first', 'bad'); return; }

    if (armed === e.currentTarget && (mx || maxArmed) && (!mx || !maxArmed || maxArmed.quantity !== mx.quantity || maxArmed.limitText !== mx.limitText)) {
      clearTimeout(armTimer); disarm(); maxArmed = null;
      toast('The Max limit price or share count changed, so this confirmation is void; check the new share count and tap again', 'bad');
      return;
    }
    if (armed !== e.currentTarget) maxArmed = mx ? { quantity: mx.quantity, limitText: mx.limitText } : null;
    confirmTap(e.currentTarget, mask(`Tap again: ${v.adding ? 'Add' : 'Buy'} ${q} shares${mx ? ` (limit ${mx.price})` : ''}`), sym => {
      maxArmed = null;
      command({ action: 'buy', quantity: q, ...(mx ? { max: true } : {}), stop: kind, stopPrice: $('stopPrice').value, buffer: prefs.buffer, ...common(), ...(mx ? { limit: mx.limitText } : {}) }, `Buy ${q} shares`, { symbol: sym });
    });
  });
  $('close').addEventListener('click', e => confirmTap(e.currentTarget, 'Tap again: sell all', sym => command({ action: 'close', ...common() }, 'Sell all', { symbol: sym })));
  $('breakout').addEventListener('click', e => {
    if (maxOn) { toast('Breakout buy cannot use Max: tap Max to turn it off, then enter the share count by hand', 'bad'); return; }
    const v = view(), q = qty.value.trim(), kind = stopKind(false), t = $('breakoutThreshold').value;
    if (/price|both/.test(kind) && !(Number($('stopPrice').value) > 0)) { toast('"Price" is selected; enter a stop price first', 'bad'); return; }
    confirmTap(e.currentTarget, 'Tap again: breakout buy', sym => command({ action: 'breakout', threshold: t, quantity: q, stop: kind, stopPrice: $('stopPrice').value, buffer: prefs.buffer, ...common() }, `Breakout buy (above ${t})`, { symbol: sym }));
  });
  $('cancel').addEventListener('click', e => confirmTap(e.currentTarget, 'Tap again: cancel rule', sym => command({ action: 'cancel' }, 'Cancel rule', { symbol: sym })));

  const switchTo = (button, to) => {
    if (!/^[A-Z]{1,5}$/.test(to ?? '') || to === snap?.status?.symbol) return;
    if (pinnedNow().includes(to)) { setView(to.toLowerCase()); return; }
    const source = snap?.tradeSwitch;
    if (source === undefined) { toast('The trade channel status has not loaded yet; refresh and tap again.', 'bad'); return; }
    const { fromSymbol, fromRuleId } = source ?? { fromSymbol: null, fromRuleId: null };
    const run = () => command({ action: 'switch', to, fromSymbol, fromRuleId }, `Switch to ${to}`, { clearLimit: false, channel: 'trade' });
    if (fromRuleId && fromSymbol !== to) {
      confirmTap(button, `Switch to ${to}? This cancels the ${fromSymbol} rule; tap again to confirm`, run, `${to}:${fromSymbol}:${fromRuleId}`);
    } else { clearTimeout(armTimer); disarm(); run(); }
  };
  $('switch').addEventListener('click', e => switchTo(e.currentTarget, e.currentTarget.dataset.to));
  $('recentChips').addEventListener('click', e => { const b = e.target.closest('button'); if (b) switchTo(b, b.dataset.to); });

  $('switchOther').addEventListener('click', e => {
    const button = e.currentTarget;
    const to = armed === button ? button.dataset.to : String(window.prompt('Switch to which symbol? Enter a ticker, e.g. SNXX') ?? '').trim().toUpperCase();
    if (!to) return;
    if (!/^[A-Z]{1,5}$/.test(to)) { toast('The ticker must be 1–5 letters', 'bad'); return; }
    if (to === snap?.status?.symbol) { toast(`Already on ${to}`); return; }
    button.dataset.to = to;
    switchTo(button, to);
  });
  $('threshold').addEventListener('input', render);

  const sendPriceStop = () => { const t = $('threshold').value; command({ action: 'stop-price', threshold: t, ...common() }, `Price stop ${t}`); };
  $('priceStop').addEventListener('click', sendPriceStop);

  const lowBuffer = () => { const v = view(); return v.waitingLow ? v.shownBuffer : prefs.buffer; };
  $('lower').addEventListener('click', () => command({ action: 'lower-low', minutes: 3, buffer: lowBuffer(), ...common() }, '3-min low stop'));
  $('trailSet').addEventListener('click',()=>command({action:'trailing-stop',percent:$('trailPercent').value,...common()},'Percent trailing stop'));
  $('lower5').addEventListener('click', () => command({ action: 'lower-low', minutes: 5, buffer: lowBuffer(), ...common() }, '5-min low stop'));

  $('buffer').addEventListener('click', e => {
    const want = e.target.closest('button')?.dataset.v; if (!want) return;
    const v = view();
    if (v.waitingLow) {
      if (v.shownBuffer === want) return;
      if ($('priceStop').disabled) { toast('The low-stop level cannot be changed right now', 'bad'); return; }

      command({ action: 'lower-buffer', minutes: Number(v.waitingLow.minutes) === 5 ? 5 : 3, buffer: want }, want === 'none' ? 'Low-stop level set to the low itself' : 'Low-stop level set to the ATR buffer',
        { clearLimit: false, onMerged: () => { prefs.buffer = want; store.set('buffer', want); render(); } });
      return;
    }
    prefs.buffer = want; store.set('buffer', want); render();
  });
  $('source').addEventListener('click', e => { const v = e.target.closest('button')?.dataset.v; if (v && v !== snap?.status?.barPreferred) command({ action: 'bar-source', source: v }, 'Source of candles', { clearLimit: false }); });
  $('route').addEventListener('click', e => { const v = e.target.closest('button')?.dataset.v; if (v && v !== snap?.status?.orderRoutePreferred) command({ action: 'order-route', route: v }, v === 'web' ? 'Order route set to web' : 'Order route set to auto', { clearLimit: false }); });
  $('repair').addEventListener('click', () => command({ action: 'repair' }, 'Repair', { clearLimit: false }));

  $('restartBackend').addEventListener('click', e => confirmTap(e.currentTarget, snap?.restart?.possible ? 'Tap again: restart backend' : 'Tap again: start dedicated Chrome', () => command({ action: 'restart-backend' }, 'Restart backend', { clearLimit: false, symbol: (viewing.channel === 'trade' && viewing.want) || snap?.status?.symbol })));
  $('privacy').addEventListener('click', () => { prefs.privacy = !prefs.privacy; store.set('privacy', prefs.privacy); render(); });
  $('moreToggle').addEventListener('click', () => { const open = $('moreBody').hidden; $('moreBody').hidden = !open; $('moreToggle').setAttribute('aria-expanded', String(open)); setText($('moreToggle'), open ? 'Less' : 'More'); });
  setInterval(() => { if (snap?.status) render(); }, 1000);
  window.addEventListener('resize', () => drawChart());
  poll();
})();
