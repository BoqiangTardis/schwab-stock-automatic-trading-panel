'use strict';

const FEE_PER_ORDER = 0;
const FUNDS_VIEW_MAX_AGE = 90000;
const FUNDS_WAIT_MS = 8000;
const stop = (message, code) => Object.assign(Error(message), { code });

function fixedPrice(value) {
  if (value === undefined || value === null || value === '') throw stop('Max requires a limit price (the order price; the order rests at this price)', 'LIMIT_MISSING');
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100000) throw stop('The limit price is not a valid price', 'LIMIT_INVALID');
  const places = value >= 1 ? 2 : 4, scale = 10 ** places, units = Math.round(value * scale);
  if (Math.abs(value * scale - units) > 1e-6 || units < 1) throw stop(`Limit ${value} has the wrong number of decimals: at most 2 from 1 USD up, at most 4 below 1 USD`, 'LIMIT_TICK');
  return units / scale;
}

const samePrice = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.round(a * 10000) === Math.round(b * 10000);

function sharesFor(budget, price) {
  const cents = Math.floor(budget * 100 + 1e-6), micro = Math.round(price * 10000);
  if (!(cents > 0) || !(micro > 0)) return 0;
  return Math.floor((cents * 100) / micro);
}

function brokerFunds(accounts, tail, orders, now = Date.now(), enabled = require('./max-buy-config.json').maxBuyEnabled) {
  if (enabled !== true) throw stop('Max has not passed its go-live review; the switch is off', 'MAX_DISABLED');
  const digits = String(tail ?? '').replace(/\D/g, '');
  if (!digits) throw stop('The bound account is unknown', 'NO_ACCOUNT');
  const matches = (Array.isArray(accounts) ? accounts : []).map(a => a?.securitiesAccount).filter(a => a && String(a.accountNumber ?? '').endsWith(digits));
  if (matches.length !== 1) throw stop(matches.length ? 'The account tail number matches several accounts' : 'The bound account was not found through the Schwab account API', 'NO_ACCOUNT');
  const balances = matches[0].currentBalances;
  if (!balances || !Number.isFinite(balances.cashBalance) || !Number.isFinite(balances.marginBalance)) throw stop('The cash or margin balance field is missing', 'FUNDS_MISSING');
  if (balances.marginBalance > 0 || balances.cashBalance <= 0) throw stop('There is a margin loan or no positive cash balance', 'FUNDS_UNAVAILABLE');
  if (!orders || !Array.isArray(orders.rows) || !Number.isFinite(orders.at) || now - orders.at < 0 || now - orders.at > 15000 || orders.rows.length >= 3000) throw stop('The order list is missing, out of date or may be truncated', 'ORDERS_UNAVAILABLE');
  if (orders.coverageVerified !== true) throw stop('It is not yet proven that the order query covers all open orders; Max is disabled', 'ORDERS_COVERAGE');
  let reserved = 0;
  const visit = o => {
    if (!o || typeof o.status !== 'string') throw stop('The order status is missing', 'ORDERS_INVALID');
    for (const child of o.childOrderStrategies ?? []) visit(child);
    if (['FILLED','CANCELED','REJECTED','EXPIRED','REPLACED'].includes(o.status)) return;
    const legs = o.orderLegCollection;
    if (!Array.isArray(legs) || !legs.length) throw stop('An open order has no trade direction', 'ORDERS_INVALID');
    if (legs.every(l => l.instruction === 'SELL')) return;
    if (legs.length !== 1 || legs[0].instruction !== 'BUY' || legs[0].instrument?.assetType !== 'EQUITY' || o.orderType !== 'LIMIT') throw stop('There is an open buy order that is a market order, has no protective price or is unsupported', 'ORDERS_INVALID');
    const remaining = o.remainingQuantity;
    if (!Number.isFinite(remaining) || remaining < 0 || !Number.isFinite(o.price) || o.price <= 0) throw stop('An open order is missing its remaining shares or limit price', 'ORDERS_INVALID');
    reserved += o.price * remaining;
  };
  orders.rows.forEach(visit);
  const cash = balances.cashBalance - reserved;

  const amount = Math.floor((cash - Math.max(1, cash * 0.01)) * 100) / 100;
  if (!(amount > 0)) throw stop('No available cash after deducting open orders and the reserve', 'FUNDS_UNAVAILABLE');
  return {amount, field: 'currentBalances.cashBalance-minus-orders-reserve'};
}

function checkedBudget(funds, now, maxAge) {
  if (!funds || funds.error) throw stop(`Cannot read the account's available funds${funds?.error ? ` (${funds.error})` : ''}`, 'FUNDS_UNAVAILABLE');
  if (!Number.isFinite(funds.amount) || !Number.isFinite(funds.at)) throw stop('The available-funds data is incomplete', 'FUNDS_INVALID');
  const age = now - funds.at;
  if (!(age >= -5000 && age <= maxAge)) throw stop('The available-funds data is too old', 'FUNDS_STALE');
  return Math.floor((funds.amount - FEE_PER_ORDER) * 100) / 100;
}

function maxQuantity({ funds, limit, now, fundsMaxAge = FUNDS_VIEW_MAX_AGE }) {
  const price = fixedPrice(limit);
  const budget = checkedBudget(funds, now, fundsMaxAge);
  const quantity = sharesFor(budget, price);
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw stop('Not enough available cash to buy 1 share at this limit price', 'BELOW_ONE');
  return { quantity, price, basis: 'fixed-limit', budget, at: funds.at, field: funds.field };
}

function maxBuyView({ funds, now }) {
  try {
    const budget = checkedBudget(funds, now, FUNDS_VIEW_MAX_AGE);
    if (!(budget > 0)) return { reason: 'No available cash after deducting open orders and the reserve' };
    return { funds: budget, at: funds.at, basis: 'fixed-limit' };
  } catch (error) { return { reason: error.message }; }
}

const realBounded = (promise, ms) => { let timer; return Promise.race([promise, new Promise(r => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer)); };
function createMaxBuy({ position, now = Date.now, pause = ms => new Promise(r => setTimeout(r, ms)), waitMs = FUNDS_WAIT_MS, bounded = realBounded }) {
  return async function resolveMaxBuy({ limit, since }) {
    fixedPrice(limit);
    const source = position?.();
    if (!source) throw stop('The backend has no account funds connected (only available live, once the account is recognized)', 'FUNDS_UNAVAILABLE');
    if (!Number.isFinite(since)) throw stop('It is unknown since when funds count as fresh', 'FUNDS_INVALID');
    const end = now() + waitMs;
    let funds;
    for (;;) {
      const left = Math.max(0, end - now());
      await bounded(Promise.resolve().then(() => source.refresh()).catch(() => {}), left);
      funds = source.funds();
      if (funds && !funds.error && funds.at >= since) break;
      if (funds?.error && funds.at >= since) throw stop(`Cannot read the account's available funds (${funds.error})`, 'FUNDS_UNAVAILABLE');
      if (now() >= end) throw stop(`Cannot read the latest available funds${source.error?.() ? ` (${source.error()})` : ''}`, 'FUNDS_UNAVAILABLE');
      await pause(Math.min(250, Math.max(1, end - now())));
    }
    return maxQuantity({ funds, limit, now: now(), fundsMaxAge: waitMs + 5000 });
  };
}

module.exports = { brokerFunds, fixedPrice, samePrice, sharesFor, maxQuantity, maxBuyView, createMaxBuy, FEE_PER_ORDER, FUNDS_VIEW_MAX_AGE };
