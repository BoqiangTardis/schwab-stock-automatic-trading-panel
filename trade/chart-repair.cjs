'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const ORIGIN = 'http://127.0.0.1:9223';
const CHART_URL = /^https:\/\/(?:www|cn)\.tradingview\.com\/chart\//;
const ENSURE = process.env.TRADINGSYS_TV_ENSURE ||
  '<<TRADINGVIEW_CDP_LAUNCHER_PS1>>';
const AGENT_LAYOUT = process.env.TRADINGSYS_TV_LAYOUT || 'agent';
const RELAUNCH_EVERY_MS = 5 * 60_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function inspectCharts() {
  const api = window.TradingViewApi;
  if (!api) throw Error('TradingView API unavailable');
  let layout = null;
  try { layout = api.layoutName(); } catch {   }
  const charts = [];
  for (let i = 0; i < 16; i++) {
    let c;
    try { c = api.chart(i); } catch { break; }
    if (!c) break;
    let name = null, resolution = null;
    try { name = c.chartModel().mainSeries().symbolInfo()?.name ?? null; } catch {   }
    try { resolution = c.resolution(); } catch {   }
    charts.push({ index: i, name, resolution });
  }
  return JSON.stringify({ layout, charts });
}

function pointChart(index, symbol, resolution, layout) {
  const api = window.TradingViewApi;
  let current = null;
  try { current = api.layoutName(); } catch {   }
  if (typeof layout !== 'string' || current !== layout) return JSON.stringify({ ok: false, layout: current });
  const c = api.chart(index);
  if (symbol) c.setSymbol(symbol, {});
  if (resolution) c.setResolution(resolution, {});
  return JSON.stringify({ ok: true });
}

function refreshChart(index, symbol, layout) {
  const api = window.TradingViewApi;
  let current = null, name = null;
  try { current = api.layoutName(); } catch {   }
  if (typeof layout !== 'string' || current !== layout) return JSON.stringify({ ok: false, layout: current });
  const c = api.chart(index);
  try { name = c.chartModel().mainSeries().symbolInfo()?.name ?? null; } catch {   }
  if (name !== symbol) return JSON.stringify({ ok: false, layout: current, name });
  if (typeof c.resetData === 'function') { c.resetData(); return JSON.stringify({ ok: true, how: 'resetData' }); }
  const back = c.resolution();
  c.setResolution(back === '1' ? '3' : '1', {});
  return JSON.stringify({ ok: true, how: 'toggle', back });
}

function connect(target, Socket) {
  const ws = new Socket(target.webSocketDebuggerUrl);
  let seq = 0;
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('The TradingView connection timed out')), 2500);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(Error('The TradingView connection failed')); }, { once: true });
  });
  opened.catch(() => {});
  const evaluate = async expression => {
    await opened;
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        clearTimeout(timer);
        ws.removeEventListener('message', onMessage);
        ws.removeEventListener('close', gone);
        if (error) reject(error); else resolve(value);
      };
      const gone = () => finish(Error('The TradingView connection was lost'));
      const onMessage = ({ data }) => {
        let msg;
        try { msg = JSON.parse(data); } catch { return; }
        if (msg.id !== id) return;
        const value = msg.result?.result?.value;
        if (typeof value !== 'string' || msg.result?.exceptionDetails || msg.error)
          finish(Error(msg.result?.exceptionDetails?.exception?.description?.split('\n')[0] || 'The TradingView chart did not respond'));
        else finish(null, value);
      };
      const timer = setTimeout(() => finish(Error('The TradingView chart did not respond')), 4000);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', gone);
      try { ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })); }
      catch { gone(); }
    });
  };
  return { evaluate, close: () => { try { ws.close(); } catch {   } } };
}

const ENSURE_TASK = process.env.TRADINGSYS_TV_ENSURE_TASK || '<<TV_ENSURE_TASK>>';
const SCHTASKS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'schtasks.exe');
function createTaskTrigger({ run = execFile, task = ENSURE_TASK } = {}) {
  return () => new Promise((resolve, reject) => {
    try {
      run(SCHTASKS, ['/run', '/tn', task], { windowsHide: true, timeout: 15_000 }, error => {
        if (!error) { resolve(); return; }
        const failed = () => reject(Error(`Cannot start the scheduled task "${task}" (${error.code ?? error.message})`));

        try {
          run(SCHTASKS, ['/query', '/tn', task], { windowsHide: true, timeout: 15_000 }, missing => {
            if (missing && typeof missing.code === 'number') reject(Error(`Missing scheduled task "${task}": it is needed to reopen TradingView; create it in Task Scheduler first`)); else failed();
          });
        } catch { failed(); }
      });
    } catch (error) { reject(Error(`Cannot start the scheduled task "${task}" (${error.message})`)); }
  });
}
const launchDesktop = createTaskTrigger();
const stopReason = signal => (signal?.reason instanceof Error ? signal.reason : Error('this chart repair round was cancelled'));

function launchFinished(since) {
  try {
    const row = JSON.parse(fs.readFileSync(path.join(path.dirname(ENSURE), 'last-result.json'), 'utf8').replace(/^\uFEFF/, ''));
    return Date.parse(row.finished) >= since ? String(row.error || '') : null;
  } catch { return null; }
}

const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
function listProcesses(names, { run = execFile } = {}) {
  if (!names.every(name => /^[A-Za-z0-9_.-]+$/.test(name))) return Promise.reject(Error('invalid process name'));
  const filter = names.map(name => `Name='${name}'`).join(' OR ');
  const script = `$ErrorActionPreference='Stop';ConvertTo-Json -Compress @(Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; started=$_.CreationDate.ToUniversalTime().ToString('o'); cmd=[string]$_.CommandLine } })`;
  return new Promise((resolve, reject) => {
    try {
      run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15_000, encoding: 'utf8' }, (error, stdout) => {
        if (error) { reject(Error(`Cannot query the process list (${error.code ?? error.message})`)); return; }
        try {
          const text = String(stdout ?? '').trim(), rows = text ? JSON.parse(text) : [];
          resolve((Array.isArray(rows) ? rows : [rows]).map(row => ({ pid: row.pid, started: Date.parse(row.started), cmd: typeof row.cmd === 'string' ? row.cmd : '' })));
        } catch { reject(Error('Cannot query the process list (unreadable result)')); }
      });
    } catch (error) { reject(Error(`Cannot query the process list (${error.message})`)); }
  });
}

const LONG_SCRIPT_AGE_MS = 4 * 60_000;

const PS_VALUED = ['executionpolicy', 'windowstyle', 'version', 'psconsolefile', 'inputformat', 'outputformat', 'configurationname', 'workingdirectory', 'custompipename', 'settingsfile', 'encodedarguments'];
function scriptRun(cmd) {
  const tokens = [...String(cmd ?? '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => ({ text: m[1] ?? m[2] ?? m[3], bare: m[3] !== undefined }));
  const exe = tokens.findIndex(token => /(^|[\\/])(powershell|pwsh)(\.exe)?$/i.test(token.text));
  if (exe < 0) return null;
  for (let i = exe + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.bare || !/^[-/]\w/.test(token.text)) return null;
    const name = token.text.slice(1).toLowerCase().replace(/:.*$/, '');
    if ('file'.startsWith(name)) return i + 1 < tokens.length ? { file: tokens[i + 1].text, args: tokens.slice(i + 2).filter(item => item.bare).map(item => item.text) } : null;
    if ('command'.startsWith(name) || 'encodedcommand'.startsWith(name) || name === 'ec') return null;
    if (name === 'ep' || name === 'ex' || name === 'wd' || name === 'ea' || PS_VALUED.some(full => full.startsWith(name))) i++;
  }
  return null;
}
function findEnsureProcs(rows, { now = Date.now, script = ENSURE } = {}) {

  const flat = text => text.trim().toLowerCase().replaceAll('/', '\\').replace(/^\\\\\?\\/, ''), wanted = flat(script), t = now();
  return (Array.isArray(rows) ? rows : []).filter(row => Number.isSafeInteger(row?.pid) && row.pid > 0 && Number.isFinite(row.started) && typeof row.cmd === 'string')
    .map(row => ({ row, run: scriptRun(row.cmd) })).filter(({ run }) => run && flat(run.file) === wanted)
    .map(({ row, run }) => ({ pid: row.pid, startedAt: row.started, other: run.args.some(arg => /^-(notify|checkchart)(:.*)?$/i.test(arg)) }))
    .filter(item => item.other || t - item.startedAt >= LONG_SCRIPT_AGE_MS).sort((a, b) => a.startedAt - b.startedAt);
}
const clockText = t => { const d = new Date(t), two = n => String(n).padStart(2, '0'); return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };

const RECOVERY_DOC = 'RESIDENT.md, "What to do when the startup script does not exit"';
function ensureProcsText(list) {
  const name = item => `PID ${item.pid} (${clockText(item.startedAt)} start)`;
  const ours = list.filter(item => !item.other), others = list.filter(item => item.other);
  return [ours.length ? `The startup script seems to have been running for a long time and may hold the lock: ${ours.map(name).join(', ')}` : '',
    others.length ? `Another task (the startup check with -Notify / -CheckChart) is running the same startup script: ${others.map(name).join(', ')}` : ''].filter(Boolean).join('; ');
}
const ensureProcsAdvice = list => (list.some(item => !item.other)
  ? `Check the time in the startup script's last-result.json and the TradingView port first, then decide whether to end it (steps in ${RECOVERY_DOC})`
  : 'Anything started here exits immediately until it finishes; wait for it to finish');

function backendRunning(rows) {
  if (!Array.isArray(rows)) return null;
  let blind = false;
  for (const row of rows) {
    if (typeof row?.cmd !== 'string' || !row.cmd.trim()) { blind = true; continue; }
    if (/(resident-local|page-resident)\.cjs/.test(row.cmd)) return true;
  }
  return blind ? null : false;
}
function launchProblem() {
  try { return JSON.parse(fs.readFileSync(path.join(path.dirname(ENSURE), 'last-result.json'), 'utf8').replace(/^\uFEFF/, '')).error || ''; }
  catch { return ''; }
}

const ROUND_LIMIT_MS = 5 * 60_000, TASK_LIMIT_MS = 180_000, PANEL_SPARE_MS = 20_000;
const RELAUNCH_WAIT_MS = TASK_LIMIT_MS + 10_000, RELAUNCH_POLL_MS = 1500;
const REPAIR_BUDGET = { roundMs: ROUND_LIMIT_MS, taskMs: TASK_LIMIT_MS, portWaitMs: RELAUNCH_WAIT_MS, chartMs: ROUND_LIMIT_MS - RELAUNCH_WAIT_MS, panelWaitMs: ROUND_LIMIT_MS + PANEL_SPARE_MS };
if (REPAIR_BUDGET.chartMs < 60_000) throw Error('repair budget: the port wait leaves no time for the charts');

function createChartRepair({ symbol, request = fetch, Socket = WebSocket, launch = launchDesktop, now = Date.now, pause = sleep, problem = launchProblem,
  finished = launch === launchDesktop ? launchFinished : () => null,
  processes = launch === launchDesktop ? () => listProcesses(['powershell.exe', 'pwsh.exe']) : async () => [], held = () => heldSymbols(symbol) }) {
  if (typeof symbol !== 'string' || !/^[A-Z]{1,5}$/.test(symbol)) throw Error('symbol required');
  let inFlight = null, launchedAt = -Infinity;
  const pages = async signal => {
    const response = await request(`${ORIGIN}/json/list`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(2500)]) : AbortSignal.timeout(2500), redirect: 'error' });
    if (!response.ok) throw Error('TradingView Desktop CDP unavailable');
    return (await response.json()).filter(x => x.type === 'page' && CHART_URL.test(x.url || '') &&
      x.webSocketDebuggerUrl === `ws://127.0.0.1:9223/devtools/page/${x.id}`);
  };
  const usable = chart => chart.name === symbol && (chart.resolution === '1' || chart.resolution === '3');

  const survey = async (list, signal) => {
    const views = [];
    for (const target of list) {
      if (signal?.aborted) break;
      const session = connect(target, Socket);
      try { views.push({ target, ...JSON.parse(await session.evaluate(`(${inspectCharts})()`)) }); }
      catch {   }
      finally { session.close(); }
    }
    return views;
  };

  const run = async (options = {}) => {
    const done = [], signal = options.signal;
    const check = () => { if (signal?.aborted) throw stopReason(signal); };
    const aborted = signal ? new Promise((_, reject) => { if (signal.aborted) reject(stopReason(signal)); else signal.addEventListener('abort', () => reject(stopReason(signal)), { once: true }); }) : null;
    aborted?.catch(() => {});

    const until = async step => {
      check();
      const work = Promise.resolve(step());
      if (!aborted) return work;
      try { return await Promise.race([work, aborted]); }
      catch (error) { if (signal.aborted) { await work.catch(() => {}); throw stopReason(signal); } throw error; }
    };
    let list, launched = false;
    try { list = await until(() => pages(signal)); }
    catch {
      check();
      if (options.relaunch === false) throw Error('The TradingView debug port is unreachable');
      if (now() - launchedAt < RELAUNCH_EVERY_MS) throw Error('The TradingView debug port is unreachable (already reopened once within 5 minutes; not reopening repeatedly)');
      const since = launchedAt = now();
      await until(() => launch(signal));
      launched = true;

      const fail = async () => {
        let seen = [];
        try { seen = findEnsureProcs(await processes(), { now }); } catch {   }
        const said = problem();
        if (!seen.length) return Error(`Reopening TradingView with the debug port failed${said ? `: ${said}` : ''}`);
        return Object.assign(Error(`Reopening TradingView with the debug port failed: ${ensureProcsText(seen)}. ${ensureProcsAdvice(seen)}`), { ensureProcs: seen });
      };
      for (let tries = Math.ceil(RELAUNCH_WAIT_MS / RELAUNCH_POLL_MS); ; tries--) {
        try { list = await until(() => pages(signal)); break; } catch { check(); }
        if (tries <= 1 || now() - since >= RELAUNCH_WAIT_MS || finished(since)) { const error = await until(fail); throw error; }
        await until(() => pause(RELAUNCH_POLL_MS, signal));
      }
      done.push('The TradingView debug port was unreachable; TradingView was reopened with the port');
    }

    let views = [];
    for (let tries = launched ? 40 : 4; tries > 0; tries--) {
      if (list.length) views = await until(() => survey(list, signal));
      if (list.length && views.length === list.length) break;
      if (tries > 1) { await until(() => pause(1500, signal)); list = await until(() => pages(signal).catch(() => list)); }
    }
    check();
    if (!views.length) throw Error(list.length ? 'The TradingView chart page did not respond' : 'No chart page is open in TradingView');

    if (options.reswitch) {
      const view = views.find(item => item.layout === AGENT_LAYOUT);
      if (!view) throw Error(`TradingView ${symbol} candles have stopped updating, but the dedicated layout is not open: only charts in the dedicated layout are re-switched; other layouts are left alone`);
      const chart = view.charts.find(usable);
      if (!chart) throw Error(`TradingView ${symbol} candles have stopped updating, but the dedicated layout has no ${symbol} 1 / 3-minute chart (the stalled chart is in another layout): other layouts are left alone`);
      const session = connect(view.target, Socket);
      try {
        const moved = layout => Error(`This TradingView tab is no longer the dedicated layout (it is now "${layout ?? 'name unreadable'}"); nothing was re-switched, other layouts are left alone`);
        const first = JSON.parse(await until(() => session.evaluate(`(${refreshChart})(${chart.index},${JSON.stringify(symbol)},${JSON.stringify(AGENT_LAYOUT)})`)));
        if (first.ok !== true) throw first.layout !== AGENT_LAYOUT ? moved(first.layout) : Error(`The chart in the dedicated layout is no longer ${symbol}; nothing was re-switched`);
        if (first.how === 'toggle') {
          await until(() => pause(1500, signal));
          const wrote = JSON.parse(await until(() => session.evaluate(`(${pointChart})(${chart.index},null,${JSON.stringify(first.back)},${JSON.stringify(AGENT_LAYOUT)})`)));
          if (wrote.ok !== true) throw moved(wrote.layout);
        }
      } finally { session.close(); }
      done.push(`TradingView ${symbol} candles had stopped updating; the chart was re-switched once in layout "${view.layout}"`);
      return { ok: true, done };
    }
    if (views.some(view => view.charts.some(usable))) return { ok: true, done };
    const view = views.find(item => item.layout === AGENT_LAYOUT);
    if (!view) throw Error(`The dedicated layout is not open in TradingView: chart repair only touches the dedicated layout and leaves others alone. Open the dedicated layout in TradingView (or open your own ${symbol} 1-minute chart)`);
    const resolution = '1';

    let taken = new Set();
    try { taken = new Set(held()); } catch {   }
    const chart = view.charts.find(c => c.name === symbol) ?? view.charts.find(c => !taken.has(c.name));
    if (!chart && view.charts.length) throw Error(`All charts in the dedicated layout are in use by other symbols (${[...taken].join(', ')}); nothing was switched: open one more chart in the dedicated layout for ${symbol}`);
    if (!chart) throw Error('The TradingView chart page has no chart');
    const session = connect(view.target, Socket);
    try {

      const moved = layout => Error(`This TradingView tab is no longer the dedicated layout (it is now "${layout ?? 'name unreadable'}"); the chart was not switched, other layouts are left alone`);
      const call = async (sym, res) => {
        const wrote = JSON.parse(await until(() => session.evaluate(`(${pointChart})(${chart.index},${JSON.stringify(sym)},${JSON.stringify(res)},${JSON.stringify(AGENT_LAYOUT)})`)));
        if (wrote.ok !== true) throw moved(wrote.layout);
      };
      let askedSymbol = false, askedResolution = false, ready = false;
      for (let tries = 30; tries > 0 && !ready; tries--) {
        const seen = JSON.parse(await until(() => session.evaluate(`(${inspectCharts})()`)));
        if (seen.layout !== AGENT_LAYOUT) throw moved(seen.layout);
        const current = seen.charts[chart.index];
        if (!current) throw Error('The TradingView chart has disappeared');
        if (usable(current)) { ready = true; break; }
        if (current.name !== symbol) { if (!askedSymbol) { askedSymbol = true; await call(symbol, null); } }
        else if (!askedResolution) { askedResolution = true; await call(null, resolution); }
        await until(() => pause(500, signal));
      }
      if (!ready) throw Error(`TradingView could not switch to the ${symbol}  ${resolution}-minute chart`);
    } finally { session.close(); }
    done.push(`Opened in TradingView layout "${view.layout}": ${symbol}  ${resolution}-minute chart`);
    return { ok: true, done };
  };

  return (options = {}) => {
    if (inFlight && !inFlight.signal?.aborted) return inFlight.promise;
    const mine = { signal: options.signal ?? null, promise: null };
    mine.promise = run(options).finally(() => { if (inFlight === mine) inFlight = null; });
    inFlight = mine;
    return mine.promise;
  };
}

const KEEP_OPEN_EVERY_MS = 2 * 60_000, KEEP_DOWN_FOR_MS = 10_000, KEEP_RELAUNCH_EVERY_MS = 5 * 60_000, KEEP_RELAUNCH_SLOW_MS = 15 * 60_000, KEEP_SLOW_AFTER = 2;
const KEEP_LIMITS = { open: 60_000, relaunch: ROUND_LIMIT_MS, manual: ROUND_LIMIT_MS, reswitch: 60_000 }, KEEP_STOP_GRACE_MS = 30_000;

const KEEP_ABANDON_MS = 120_000;

const KEEP_STALE_MS = 3 * 60_000, KEEP_RESWITCH_EVERY_MS = 10 * 60_000;
const ROUND_NAMES = { open: 'chart switch', relaunch: 'reopen', manual: '"Repair"', reswitch: 'stalled-chart re-switch' };

function tvStaleFor(seen, t) {
  const source = String(seen?.source ?? '');
  if (source === 'tradingview+trades' && Number.isSafeInteger(seen.tradeBarsFrom) && Array.isArray(seen.rows)) {
    const own = seen.rows.filter(row => row.start < seen.tradeBarsFrom).at(-1)?.start;
    if (!Number.isFinite(own)) return null;
    return Math.max(0, t - (own + (seen.resolution === '3' ? 3 : 1) * 60_000));
  }
  if (!source.startsWith('tradingview') && Array.isArray(seen?.skipped) && seen.skipped.some(text => /^tradingview last candle has not updated for over \d+ minutes/.test(String(text)))) return 4 * 60_000;
  return null;
}

function createChartKeeper({ fix, now = Date.now, stopped = () => false, onStuck = () => {}, onAbandon = () => {}, foreign = () => null }) {
  if (typeof fix !== 'function') throw Error('fix required');
  const outside = () => { try { return foreign() ? { state: 'repairing', kind: 'cli', limitMs: ROUND_LIMIT_MS } : null; } catch { return null; } };
  let openedAt = -Infinity, relaunchedAt = -Infinity, downSince = null, failures = 0, last = null, reswitched = false, reswitchedAt = -Infinity;
  let running = null;

  let blocked = null;
  const start = (kind, options, done) => {
    const controller = new AbortController();
    const round = { job: null, kind, startedAt: now(), controller, stopAskedAt: null, stuckTold: false };
    round.job = Promise.resolve().then(() => fix({ ...options, signal: controller.signal })).then(result => {
      if (kind !== 'open' && kind !== 'reswitch' && !round.void) blocked = result !== true && Array.isArray(result?.ensureProcs) && result.ensureProcs.length ? result.ensureProcs : null;
      return result === true;
    }, () => false);
    running = round;
    round.job.then(ok => { if (round.void) return; done?.(ok, round.stopAskedAt !== null); if (running === round) running = null; });
    round.done = done;
    return round.job;
  };

  const abandon = t => {
    const round = running;
    round.void = true;
    running = null;
    if (round.kind === 'open') openedAt = t;
    else if (round.kind === 'relaunch') { failures += 1; relaunchedAt = t; }
    else if (round.kind === 'manual') openedAt = relaunchedAt = t;
    else if (round.kind === 'reswitch') reswitchedAt = t;
    try { onAbandon(round.kind); } catch {   }
  };

  const watch = t => {
    if (!running) return;
    const limit = KEEP_LIMITS[running.kind];
    if (running.stopAskedAt === null) {
      if (t - running.startedAt < limit) return;
      running.stopAskedAt = t;
      running.controller.abort(Error(`This ${ROUND_NAMES[running.kind]} exceeded ${limitText(limit)} without finishing and was stopped`));
    } else {
      if (!running.stuckTold && t - running.stopAskedAt >= KEEP_STOP_GRACE_MS) {
        running.stuckTold = true;
        try { onStuck(running.kind); } catch {   }
      }
      if (t - running.stopAskedAt >= KEEP_ABANDON_MS) abandon(t);
    }
  };
  const every = () => (failures >= KEEP_SLOW_AFTER ? KEEP_RELAUNCH_SLOW_MS : KEEP_RELAUNCH_EVERY_MS);
  const keep = seen => {
    if (!seen) return null;
    const t = now();
    watch(t);
    const used = String(seen.source ?? '').startsWith('tradingview'), auto = ['auto', 'tradingview'].includes(seen.preferred);
    last = { used, auto, preferred: seen.preferred ?? null, tvProblem: seen.tvProblem ?? null };
    if (stopped()) return null;
    if (used) { downSince = null; failures = 0; blocked = null; }
    if (!auto) { downSince = null; return null; }

    if (seen.source === 'tradingview') reswitched = false;
    const stale = tvStaleFor(seen, t);
    if (stale !== null && stale >= KEEP_STALE_MS && !reswitched && !running && t - reswitchedAt >= KEEP_RESWITCH_EVERY_MS && !outside()) {
      reswitched = true; reswitchedAt = t;
      start('reswitch', { agentOnly: true, relaunch: false, reswitch: true }, (ok, cut) => { if (cut) reswitchedAt = now(); });
      return 'reswitch';
    }
    if (used) return null;
    if (seen.tvProblem === 'TV_PORT_DOWN') downSince ??= t; else downSince = null;
    if (running) return null;
    if ((seen.tvProblem === 'TV_NO_CHART' || seen.tvProblem === 'TV_PORT_DOWN') && outside()) return null;
    if (seen.tvProblem === 'TV_NO_CHART') {
      if (t - openedAt <= KEEP_OPEN_EVERY_MS) return null;
      openedAt = t;
      start('open', { agentOnly: true, relaunch: false }, (ok, cut) => { if (cut) openedAt = now(); });
      return 'open';
    }
    if (seen.tvProblem === 'TV_PORT_DOWN') {
      if (t - downSince < KEEP_DOWN_FOR_MS || t - relaunchedAt < every()) return null;
      relaunchedAt = t;

      start('relaunch', { agentOnly: true }, ok => { failures = ok ? 0 : failures + 1; relaunchedAt = now(); });
      return 'relaunch';
    }
    return null;
  };

  const round = t => ({ state: 'repairing', kind: running.kind, limitMs: KEEP_LIMITS[running.kind], ...(running.stopAskedAt !== null && t - running.stopAskedAt >= KEEP_STOP_GRACE_MS ? { stuck: true, abandonInMs: Math.max(0, running.stopAskedAt + KEEP_ABANDON_MS - t) } : {}) });

  const manual = () => {
    const t = now();
    watch(t);
    if (stopped()) return { started: false, busy: null };
    if (running) return { started: false, busy: round(t) };
    const other = outside();
    if (other) return { started: false, busy: other };
    start('manual', { manual: true }, ok => { openedAt = relaunchedAt = now(); if (ok) failures = 0; });
    return { started: true, busy: null };
  };
  const status = () => {
    if (!last) return { state: 'unknown' };
    if (last.used) return { state: 'ok' };
    if (!last.auto) return { state: 'manual', preferred: last.preferred };
    const t = now();
    if (running) return round(t);
    if (last.tvProblem === 'TV_NO_CHART' || last.tvProblem === 'TV_PORT_DOWN') { const other = outside(); if (other) return other; }
    if (last.tvProblem === 'TV_NO_CHART') {
      const retryInMs = Math.max(0, openedAt + KEEP_OPEN_EVERY_MS - t);
      return { state: 'waiting', problem: last.tvProblem, phase: retryInMs > 0 ? 'backoff' : 'due', retryInMs, failures: 0 };
    }
    if (last.tvProblem === 'TV_PORT_DOWN') {
      const confirm = Math.max(0, (downSince ?? t) + KEEP_DOWN_FOR_MS - t), backoff = Math.max(0, relaunchedAt + every() - t);
      return { state: 'waiting', problem: last.tvProblem, phase: backoff > 0 ? 'backoff' : confirm > 0 ? 'confirming' : 'due', retryInMs: Math.max(confirm, backoff), failures, ...(blocked ? { ensureProcs: blocked } : {}) };
    }
    return { state: 'none' };
  };
  return Object.assign(keep, { pending: () => running?.job ?? null, status, manual });
}
const limitText = ms => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

const SOURCE_NAMES = { opend: 'OpenD', schwab: 'Schwab bars', trades: 'trade prices' };
function chartHint(status, { armed = false } = {}) {
  const wait = ms => (ms < 60_000 ? `about ${Math.max(1, Math.ceil(ms / 1000))} s` : `about ${Math.ceil(ms / 60_000)} min`);
  const back = 'the stop recovers by itself once candles return', manual = 'if you cannot wait, click "Repair"';
  switch (status?.state) {
    case 'manual': return `The source of candles is manually set to "${SOURCE_NAMES[status.preferred] ?? status.preferred}", so the backend does not repair TradingView automatically: pick another source or click "Repair"`;
    case 'repairing': {
      if (status.kind === 'cli') return `The panel's own "Repair" is checking TradingView (up to ${limitText(status.limitMs ?? ROUND_LIMIT_MS)}); the backend repairs after it finishes; ${armed ? back : 'click again once it is done'}`;
      const what = { open: 'chart switch', relaunch: 'TradingView reopen', manual: '"Repair"', reswitch: 'stalled-chart re-switch' }[status.kind] ?? 'chart repair';

      if (status.stuck) return `The backend's current ${what} timed out and cannot be stopped; ${wait(status.abandonInMs ?? 0)} until this round is abandoned and repairs continue as usual (clicking "Repair" meanwhile starts nothing extra; do not click repeatedly)`;

      const doing = { open: 'switching the chart in TradingView', relaunch: 'reopening TradingView', manual: 'checking TradingView for "Repair"', reswitch: 're-switching the stalled chart in TradingView' }[status.kind] ?? 'repairing TradingView';
      return `The backend is ${doing} (up to ${limitText(status.limitMs ?? KEEP_LIMITS[status.kind] ?? KEEP_LIMITS.open)}); ${armed ? back : 'click again once it is done'}`;
    }
    case 'waiting': {
      const relaunch = status.problem === 'TV_PORT_DOWN';

      if (relaunch && status.ensureProcs?.length) return `Reopening TradingView failed. ${ensureProcsText(status.ensureProcs)}. ${ensureProcsAdvice(status.ensureProcs)}; clicking "Repair" does not help now. The backend tries again by itself (${status.retryInMs > 0 ? `${wait(status.retryInMs)} left` : 'right away'})`;

      if (status.phase === 'confirming') return `The TradingView debug port just became unreachable; the backend is confirming whether it is really down (${wait(status.retryInMs)} left) and reopens it automatically if so${armed ? `, ${back}` : '; click again once it has reopened'}`;
      if (status.phase !== 'backoff' || status.retryInMs <= 0) return `The backend is about to ${relaunch ? 'reopen TradingView' : 'switch the chart in TradingView'}, ${armed ? back : 'click again in a moment'}`;
      if (!relaunch) return `The backend just switched the chart in TradingView; ${wait(status.retryInMs)} until it can switch again; ${manual}`;
      if (status.failures >= 1) return `The backend just failed to reopen TradingView${status.failures >= 2 ? ` (failures in a row: ${status.failures})` : ''}, ${wait(status.retryInMs)} until the next try; ${manual}`;
      return `The backend reopened TradingView recently and it is unreachable again; ${wait(status.retryInMs)} until it can reopen again; ${manual}`;
    }
    default: return 'The backend does not repair this case automatically; look at TradingView or click "Repair"';
  }
}

function chartFixNote(keep) {
  const status = keep.status();
  return { ...status, hint: chartHint(status, { armed: true }) };
}

function createChartCare({ symbol, log = () => {}, stopped = () => false, now = Date.now, repair = createChartRepair({ symbol, now }), foreign = () => cliRepairRunning({ now }) }) {

  const fixChart = async ({ manual = false, ...options } = {}) => {
    try {
      const { done } = await repair({ ...options, agentOnly: true });
      for (const message of done) log({ event: 'restore', kind: 'chart', symbol, message });
      if (manual && !done.length) log({ event: 'restore', kind: 'chart', symbol, message: 'TradingView chart is OK' });
      return true;
    } catch (error) {
      log({ event: 'restore', kind: 'chart', symbol, failed: true, message: `TradingView chart not repaired: ${error.message}`, ...(error.ensureProcs ? { ensureProcs: error.ensureProcs } : {}) });
      return error.ensureProcs ? { ok: false, ensureProcs: error.ensureProcs } : false;
    }
  };
  const keepChart = createChartKeeper({ fix: fixChart, stopped, now, foreign,
    onStuck: kind => log({ event: 'restore', kind: 'chart', symbol, failed: true, message: `The TradingView chart repair is stuck: this ${ROUND_NAMES[kind] ?? 'chart repair'} hit its time limit and has not stopped after being cancelled; automatic repair is paused. If it still has not stopped 2 minutes after the cancel, this round is abandoned and repairs continue as usual` }),
    onAbandon: kind => log({ event: 'restore', kind: 'chart', symbol, failed: true, abandoned: true, message: `TradingView chart repair: this ${ROUND_NAMES[kind] ?? 'chart repair'} was stuck for over 2 minutes and has been abandoned (void): its result is no longer awaited or counted; if it arrives late it switches a chart in the dedicated layout at most once more (other layouts and orders are not touched). Automatic repair continues as usual` }) });

  const repairNow = () => {
    const asked = keepChart.manual();
    if (asked.busy) log({ event: 'restore', kind: 'chart', symbol, busy: true, message: `Repair: ${busyNote(asked.busy)}` });
    return asked;
  };
  return { keepChart, repairBars: async () => (await keepChart.pending()) === true, repairHint: () => chartHint(keepChart.status()), repairNow };
}

function busyNote(status) {
  if (status.kind === 'cli') return `The panel's own "Repair" is still checking the TradingView chart (up to ${limitText(status.limitMs)}); the backend did not start another repair, do not click repeatedly`;
  const what = { open: 'chart switch', relaunch: 'TradingView reopen', manual: 'previous "Repair"', reswitch: 'stalled-chart re-switch' }[status.kind] ?? 'chart repair';
  if (status.stuck) return `The backend's current ${what} timed out and cannot be stopped; the TradingView chart was not repaired this time, do not click repeatedly. If it still has not stopped 2 minutes after the cancel, the backend abandons that round and repairs continue as usual`;
  return status.kind === 'manual' ? `The previous "Repair" is still checking the TradingView chart (up to ${limitText(status.limitMs)}); it was not repaired a second time, do not click repeatedly`
    : `The backend is ${status.kind === 'relaunch' ? 'reopening TradingView' : status.kind === 'reswitch' ? 're-switching the stalled chart in TradingView' : 'switching the chart in TradingView'} (up to ${limitText(status.limitMs)}); no separate repair was started, do not click repeatedly`;
}

function heldSymbols(symbol, dir = path.join(__dirname, '../output/price_alert'), alive = pidAlive) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const m = /^([a-z]{1,5})-resident\.lock$/.exec(name);
    if (!m || m[1].toUpperCase() === symbol) continue;
    try { if (alive(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).pid)) out.push(m[1].toUpperCase()); } catch {   }
  }
  return out;
}

const CLI_MARK = process.env.TRADINGSYS_CHART_CLI_MARK || path.join(__dirname, 'chart-repair.cli.json');
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
function cliRepairRunning({ file = CLI_MARK, now = Date.now, alive = pidAlive } = {}) {
  try {
    const row = JSON.parse(fs.readFileSync(file, 'utf8')), age = now() - row.startedAt;
    if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || !(age >= 0 && age <= ROUND_LIMIT_MS + 20_000)) return null;
    return alive(row.pid) ? { pid: row.pid, startedAt: row.startedAt } : null;
  } catch { return null; }
}

async function runCli({ symbol, repair, file = CLI_MARK, now = Date.now, pid = process.pid, limitMs = ROUND_LIMIT_MS, timer = setTimeout,
  processes = () => listProcesses(['node.exe']), alive = pidAlive }) {
  const refuse = error => ({ ok: false, done: [], error });
  let backend = null;
  try { backend = backendRunning(await processes()); } catch { backend = null; }
  if (backend === true) return refuse('The backend is running, so the command line does not repair the TradingView chart directly (the two would conflict): click "Repair" on the panel or phone and let the backend do it');
  if (backend !== false) return refuse('Cannot tell whether the backend is running, so the TradingView chart was not repaired (the command line must not repair it while the backend runs). Try again in a while, or click "Repair" on the panel');
  const other = cliRepairRunning({ file, now, alive });
  if (other && other.pid !== pid) return refuse(`Another command-line repair (PID ${other.pid}) is still running; nothing was repaired a second time`);
  try { fs.writeFileSync(file, JSON.stringify({ pid, startedAt: now(), symbol })); }
  catch (error) { return refuse(`Cannot write the repair marker (${error.code ?? error.message}); the TradingView chart was not repaired: without the marker a starting backend would not know to wait`); }
  const limit = new AbortController();
  const clock = timer(() => limit.abort(Error(`This repair exceeded ${limitText(limitMs)} without finishing and was stopped`)), limitMs);
  const mine = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).pid === pid; } catch { return false; } };
  const clear = () => { try { if (mine()) fs.unlinkSync(file); } catch {   } };
  try { return await (repair ?? createChartRepair({ symbol }))({ signal: limit.signal }); }
  catch (error) { return { ok: false, done: [], error: error.message }; }
  finally { clearTimeout(clock); clear(); }
}

module.exports = { createChartRepair, createChartKeeper, heldSymbols, createChartCare, createTaskTrigger, launchFinished, chartHint, chartFixNote, busyNote, cliRepairRunning, runCli,
  listProcesses, findEnsureProcs, backendRunning,
  KEEP_LIMITS, KEEP_ABANDON_MS, KEEP_STALE_MS, REPAIR_BUDGET, ENSURE_TASK, inspectCharts, pointChart, refreshChart, tvStaleFor };
if (require.main === module) {

  const symbol = String(process.argv[2] || '').toUpperCase();
  Promise.resolve().then(() => runCli({ symbol }))
    .catch(error => ({ ok: false, done: [], error: error.message }))
    .then(result => { console.log(JSON.stringify(result)); if (!result.ok) process.exitCode = 1; });
}
