'use strict';

const BRIDGE = 'http://127.0.0.1:8766/hours';
const LAST_MINUTE = 60000;
const RETRY_MS = 60000;
const nyDate = t => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);

async function bridgeDay(date) {
  const response = await fetch(`${BRIDGE}?date=${date}`, { signal: AbortSignal.timeout(4000), redirect: 'error' });
  if (!response.ok) throw Error(`market hours unavailable (HTTP ${response.status})`);
  return response.json();
}

function createMarketHours({ fetchDay = bridgeDay, now = Date.now, maxAge = 3600000 } = {}) {
  const days = new Map();
  let failedAt = -Infinity, failedDate = null, loading = null;
  const valid = (date, r) => r !== null && typeof r === 'object' && r.date === date && typeof r.isOpen === 'boolean' &&
    (!r.isOpen || (Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) && r.end > r.start && nyDate(r.start) === date));
  async function load(date) {
    const r = await fetchDay(date);
    if (!valid(date, r)) throw Error('market hours response invalid');
    const day = { open: r.isOpen, start: r.isOpen ? r.start : null, end: r.isOpen ? r.end : null, at: now() };
    days.set(date, day);
    for (const key of days.keys()) if (key < date) days.delete(key);
    return day;
  }

  async function refresh(t = now()) {
    const date = nyDate(t), day = days.get(date);
    if (day && now() - day.at <= maxAge) return day;
    if (loading) return loading;
    if (failedDate === date && now() - failedAt < RETRY_MS) throw Error('market hours retry later');
    loading = load(date).then(found => { failedDate = null; return found; },
      error => { failedAt = now(); failedDate = date; throw error; }).finally(() => { loading = null; });
    return loading;
  }

  function isRegular(t) {
    const day = days.get(nyDate(t));
    return Boolean(day?.open && t >= day.start && t < day.end - LAST_MINUTE);
  }
  const today = (t = now()) => days.get(nyDate(t)) ?? null;
  return { refresh, isRegular, today };
}

module.exports = { createMarketHours, nyDate };
