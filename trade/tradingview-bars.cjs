'use strict';

const { structure, withFrames } = require('./lower-low.cjs');
const DESKTOP_ORIGIN = 'http://127.0.0.1:9223';
const CHART_URL = /^https:\/\/(?:www|cn)\.tradingview\.com\/chart\//;

function readChart(symbol, chartIndex) {
  const api = window.TradingViewApi;
  if (!api) throw Error('TradingView API unavailable');
  const pick = i => {
    let c;
    try { c = api.chart(i); } catch { return null; }
    const series = c?.chartModel?.()?.mainSeries?.();
    const info = series?.symbolInfo?.();
    const resolution = c?.resolution?.();
    return info && info.name === symbol && (resolution === '1' || resolution === '3') ? { c, series, info, resolution, index: i } : null;
  };
  let found = chartIndex === null ? null : pick(chartIndex);
  if (!found) {
    const candidates = [];
    for (let i = 0; i < 16; i++) { const hit = pick(i); if (hit) candidates.push(hit); }
    found = candidates.find(x => x.resolution === '1') || candidates[0];
  }
  if (!found) throw Error('no 1m/3m chart for symbol');
  const bars = found.series.bars();
  const observedAt = Date.now();
  const rows = [];
  const first = Math.max(bars.firstIndex(), bars.lastIndex() - 479);
  for (let i = first; i <= bars.lastIndex(); i++) {
    const row = bars.valueAt(i);
    if (!Array.isArray(row) || !Number.isSafeInteger(row[0])) continue;
    const [seconds, open, high, low, close] = row;
    rows.push({ start: seconds * 1000, open, high, low, close });
  }
  return { symbol, observedAt, rows, chartIndex: found.index, resolution: found.resolution, resolvedSymbol: found.info.full_name };
}

function connect(target, Socket = WebSocket) {
  const ws = new Socket(target.webSocketDebuggerUrl);
  let seq = 0;
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('TradingView Desktop connection timed out')), 2500);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(Error('TradingView Desktop connection failed')); }, { once: true });
  });
  const evaluate = async (expression, abort) => {
    await opened;
    if (abort?.aborted) throw abort.reason;
    if (ws.readyState !== 1) throw Error('TradingView Desktop disconnected');
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        clearTimeout(timer);
        abort?.removeEventListener('abort', stopped);
        ws.removeEventListener('message', onMessage);
        ws.removeEventListener('close', disconnected);
        ws.removeEventListener('error', disconnected);
        if (error) reject(error); else resolve(value);
      };
      const disconnected = () => finish(Error('TradingView Desktop disconnected'));
      const stopped = () => finish(abort.reason);
      const onMessage = ({ data }) => {
        let msg;
        try { msg = JSON.parse(data); } catch { finish(Error('invalid TradingView CDP response')); return; }
        if (msg.id !== id) return;
        const value = msg.result?.result?.value;
        if (!value || msg.result?.exceptionDetails || msg.error)
          finish(Error(msg.result?.exceptionDetails?.exception?.description?.split('\n')[0] || 'TradingView chart read failed'));
        else finish(null, value);
      };
      const timer = setTimeout(() => finish(Error('TradingView chart read timed out')), 1500);
      abort?.addEventListener('abort', stopped, { once: true });
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', disconnected);
      ws.addEventListener('error', disconnected);
      try { ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })); }
      catch { disconnected(); }
    });
  };
  return { evaluate, close: () => { try { ws.close(); } catch {   } } };
}

async function listCharts(request = fetch) {
  let response;
  try { response = await request(`${DESKTOP_ORIGIN}/json/list`, { signal: AbortSignal.timeout(2500), redirect: 'error' }); }
  catch (error) { throw Object.assign(error instanceof Error ? error : Error(String(error)), { code: 'TV_PORT_DOWN' }); }
  if (!response.ok) throw Object.assign(Error('TradingView Desktop CDP unavailable'), { code: 'TV_PORT_DOWN' });
  return (await response.json()).filter(x => x.type === 'page' && CHART_URL.test(x.url || '') &&
    x.webSocketDebuggerUrl === `ws://127.0.0.1:9223/devtools/page/${x.id}`);
}

function createTradingViewBars({ symbol, request = fetch, Socket = WebSocket }) {
  if (typeof symbol !== 'string' || !/^[A-Z]{1,5}$/.test(symbol)) throw Error('symbol required');
  let source = null, shut = false;
  const drop = () => { source?.channel.close(); source = null; };

  const close = () => { shut = true; drop(); };
  const expression = index => `(${readChart})(${JSON.stringify(symbol)},${JSON.stringify(index)})`;
  const find = async abort => {
    let lastError = Object.assign(Error(`TradingView has no ${symbol} 1-minute or 3-minute chart open`), { code: 'TV_NO_CHART' });
    for (const target of await listCharts(request)) {
      const channel = connect(target, Socket);
      try {
        const data = await channel.evaluate(expression(null), abort);
        if (shut) { channel.close(); throw Error('TradingView bars closed'); }
        source = { channel, id: target.id, chartIndex: data.chartIndex };
        return data;
      } catch (error) {
        channel.close();
        if (abort?.aborted || shut) throw error;
        if (!/no 1m\/3m chart/.test(error.message)) lastError = error;
      }
    }
    throw lastError;
  };
  const bars = async abort => {
    if (shut) throw Error('TradingView bars closed');
    let data;
    if (source) {
      try { data = await source.channel.evaluate(expression(source.chartIndex), abort); }
      catch (error) { drop(); if (abort?.aborted || shut) throw error; }
    }
    data ??= await find(abort);
    if (data.symbol !== symbol || !Number.isSafeInteger(data.observedAt)) { drop(); throw Error('invalid TradingView snapshot'); }
    return { ...withFrames(structure(data.rows, data.observedAt), data.rows, data.observedAt, data.resolution === '1'), symbol, resolvedSymbol: data.resolvedSymbol, resolution: data.resolution, rows: data.rows };
  };
  return Object.assign(bars, { close });
}

module.exports = { createTradingViewBars, readChart };
