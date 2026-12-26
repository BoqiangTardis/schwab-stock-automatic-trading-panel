'use strict';

const { brokerFunds } = require('./max-quantity.cjs');

const URL = 'https://api.schwabapi.com/trader/v1/accounts?fields=positions';

async function borrowToken() { throw Error('<<BROKER_TOKEN_PROVIDER>>'); }

function pickPosition(accounts, tail, symbol) {
  const digits = String(tail ?? '').replace(/\D/g, '');
  if (!digits) throw Error('no bound account');
  const matches = (Array.isArray(accounts) ? accounts : []).map(a => a?.securitiesAccount).filter(a => a && String(a.accountNumber ?? '').endsWith(digits));
  if (matches.length !== 1) throw Error(matches.length ? 'account tail ambiguous' : 'account not found');

  const cb = matches[0].currentBalances ?? {};
  const money = v => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null);
  const balances = { accountValue: money(cb.liquidationValue), buyingPower: money(cb.buyingPower), cash: money(cb.cashBalance) };
  const rows = (matches[0].positions ?? []).filter(p => p?.instrument?.symbol === symbol && p.instrument.assetType !== 'OPTION');
  if (!rows.length) return { quantity: 0, averagePrice: null, balances };
  if (rows.length > 1) throw Error('several position rows');
  const [p] = rows;
  const quantity = (Number(p.longQuantity) || 0) - (Number(p.shortQuantity) || 0);
  const averagePrice = Number(quantity >= 0 ? p.averageLongPrice ?? p.averagePrice : p.averageShortPrice ?? p.averagePrice);
  if (!Number.isFinite(quantity) || (quantity !== 0 && !(averagePrice > 0))) throw Error('position without average price');
  return { quantity, averagePrice: quantity ? averagePrice : null, balances };
}

function createSchwabPosition({ symbol, tail, borrow = borrowToken, fetchJson, now = Date.now, everyMs = 20000, retryMs = 60000, maxBuyEnabled = require('./max-buy-config.json').maxBuyEnabled } = {}) {
  const get = fetchJson ?? (async (url, token) => {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (response.status === 401) { const e = Error('unauthorized'); e.status = 401; throw e; }
    if (!response.ok || (url.includes('/orders?') && response.status !== 200)) throw Error(`HTTP ${response.status}`);
    return response.json();
  });
  let token = null, last = null, lastError = null, busy = false, readAt = -Infinity, failedAt = -Infinity, closed = false;
  let funds = null;
  const refresh = async () => {
    if (busy || closed) return;
    busy = true; readAt = now();
    try {
      if (!token || now() > token.expiresAt - 60000) token = await borrow();
      let accounts;
      try { accounts = await get(URL, token.token); }
      catch (error) { if (error.status === 401) token = null; throw error; }

      try {
        let orders;
        if (maxBuyEnabled === true) {
          const ids = await get('https://api.schwabapi.com/trader/v1/accounts/accountNumbers', token.token);
          const digits = String(tail).replace(/\D/g, '');
          const matched = ids.filter(x => String(x.accountNumber).endsWith(digits));
          if (matched.length !== 1 || !matched[0].hashValue) throw Error('The account identity of the order cannot be verified');
          orders = await require('./max-order-coverage.cjs').readMaxOrders({get, hash: matched[0].hashValue, token: token.token, now});
        }
        funds = { ...brokerFunds(accounts, tail, orders, now(), maxBuyEnabled), at: readAt };
      } catch (error) { funds = { error: error.message, at: now() }; }
      last ={ ...pickPosition(accounts, tail, symbol), at: now() };
      lastError = null;
    } catch (error) { lastError = error.message; failedAt = now(); funds = {error: error.message, at: now()}; }
    finally { busy = false; }
  };
  return {

    latest() {
      if (!closed && now() - readAt >= (failedAt >= readAt ? retryMs : everyMs)) refresh();
      return last;
    },
    poke() { if (now() - readAt >= 3000) { readAt = -Infinity; refresh(); } },
    refresh,
    funds: () => funds,
    error: () => lastError,
    close() { closed = true; },
  };
}

function positionPnl(cost, pageQuantity, price) {
  if (!cost || !Number.isSafeInteger(pageQuantity) || pageQuantity === 0 || cost.quantity !== pageQuantity || !(cost.averagePrice > 0) || !(price > 0)) return null;
  const pnl = (price - cost.averagePrice) * pageQuantity;
  return { averagePrice: Math.round(cost.averagePrice * 10000) / 10000, openPnl: Math.round(pnl * 100) / 100,
    openPnlPct: Math.round((price / cost.averagePrice - 1) * (pageQuantity > 0 ? 1 : -1) * 10000) / 100 };
}

module.exports = { createSchwabPosition, pickPosition, positionPnl, borrowToken };
