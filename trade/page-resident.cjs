'use strict';

// Page titles, tab names, button text and order words in this file must match the English-language thinkorswim web page exactly, including upper and lower case.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createResident } = require('./order-resident.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const tradeOrigin = 'https://trade.thinkorswim.com';
const cdpOrigin = 'http://127.0.0.1:9222';
const output = path.join(__dirname, '../output/price_alert');
const print = o => console.log(JSON.stringify({ at: new Date().toISOString(), ...o }));
const validSymbol = s => typeof s === 'string' && /^[A-Z]{1,5}$/.test(s);

async function ticket(op, side, symbol, pin, binding, controls = {}) {
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(e => e.getClientRects().length);
  const visible = e => e.checkVisibility({opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true});
  const enabled = node => !node.disabled && node.getAttribute('aria-disabled') !== 'true' && node.getAttribute('aria-busy') !== 'true';
  const orderTab = (kind, count, responsive = false) => {
    const current = `button[role="tab"][data-testid="${kind.toUpperCase()}-tab-button"]`;
    const legacy = `button[role="tab"][data-testid="${kind.toLowerCase()}-orders-filter"]`;
    const tabs = responsive ? all(current) : all(`${legacy},${current}`).filter(visible);
    const [tab] = tabs;
    return tabs.length === 1 && (!responsive || !visible(tab)) && enabled(tab) &&
      (count === null ? new RegExp(`^Display \\d+ ${kind} Orders$`).test(tab.getAttribute('aria-label') || '')
        : tab.getAttribute('aria-label') === `Display ${count} ${kind} Orders`) ? tab : null;
  };
  const activitySection = tab => {
    const section = tab?.closest('section');
    return section && section.getAttribute('aria-busy') !== 'true' &&
      all('h2', section).filter(h => h.innerText.trim() === 'Activity').length === 1 ? section : null;
  };
  const orderTable = section => {
    const tables = all('[data-testid="order-book"] > [data-testid="order-book-table-container"] > table', section).filter(visible);
    const [table] = tables;
    return tables.length === 1 && table.tBodies.length > 0 &&
      [table, table.parentElement, table.parentElement.parentElement].every(e => e.getAttribute('aria-busy') !== 'true') ? table : null;
  };
  const orderFilters = (working, fills, responsive) => {
    const wt = orderTab('Working', working, responsive), ft = orderTab('Filled', fills, responsive);
    const section = activitySection(wt), list = wt?.closest('[role="tablist"]');
    if (!section || section !== activitySection(ft) || !list || list !== ft.closest('[role="tablist"]') ||
        list.getAttribute('aria-busy') === 'true') return null;
    const selected = all('button[role="tab"][aria-selected="true"]', list).filter(tab => responsive || visible(tab));
    if (selected.length !== 1 || (selected[0] !== wt && selected[0] !== ft)) return null;
    const table = orderTable(section);
    if (!table) return null;
    let dropdown = null;
    if (responsive) {
      const book = table.parentElement.parentElement;
      if (list.closest('[data-testid="order-book"]') !== book) return null;
      const buttons = all('[data-testid="order-book-filter-container"] > [data-testid="order-book-filter-dropdown"] > button[data-testid="order-book-filter-dropdown-value"][aria-haspopup="listbox"]', book).filter(visible);
      [dropdown] = buttons;
      if (buttons.length !== 1 || !enabled(dropdown)) return null;
    }
    return { table, dropdown, filled: selected[0] === ft };
  };
  const liveMode = (real, paper) => {
    const [left] = real, [right] = paper;
    if (real.length !== 1 || paper.length !== 1 || !visible(left) || !visible(right) ||
        left.innerText.trim() !== 'Live Trading' || right.innerText.trim() !== 'paperMoney®') return false;
    const pills = left.closest('div.pills');
    if (!pills || pills !== right.closest('div.pills')) return false;
    const l = left.control, r = right.control;
    return l?.type === 'checkbox' && r?.type === 'checkbox' && l !== r && !l.disabled && !r.disabled &&
      !l.indeterminate && !r.indeterminate && l.checked === true && r.checked === false;
  };
  const by = name => {
    const found = all('[aria-label]').filter(e => e.getAttribute('aria-label') === name);
    return found.length === 1 ? found[0] : null;
  };

  const accountLabel = (selector, root) => {
    const found = all(selector, root);
    if (found.length === 1) return (found[0].getAttribute('aria-label') || found[0].innerText).trim();
    if (found.length) return '';
    const title = all('[data-testid="portfolio-header"] [data-testid="primary-header-title"]', root);
    const text = title.length === 1 ? title[0].innerText.trim() : '';
    return /\*+\d{3,4} Positions$/.test(text) ? text.replace(/ Positions$/, '') : '';
  };
  const accountTail = text => String(text ?? '').match(/\*+\d{3,4}$/)?.[0] ?? null;
  const account = (selector, text, root) => {
    const now = accountTail(accountLabel(selector, root));
    if (!now || now !== accountTail(text)) throw Error('account identity mismatch');
  };

  const check = () => {
    if (location.origin !== 'https://trade.thinkorswim.com' || !document.title.startsWith(`Trade ${symbol} |`))
      throw Error((/log ?in|sign ?in/i.test(document.title) && !/ \| thinkorswim Web$/.test(document.title) ? 'thinkorswim is logged out; sign in again in the dedicated Chrome' : 'wrong tab/symbol'));
    if (controls.deadline !== undefined && Date.now() >= controls.deadline) throw Error('intent or signal expired in ticket');
    if (binding) account(binding.selected, binding.accountText);
  };

  const cell = (row, name) => all(`td[data-testid="order-book__cell-${name}"]`, row).map(e => e.innerText.trim()).join('|');

  const boxOf = row => {
    const found = [...row.querySelectorAll('[aria-label]')].filter(e => /^(?:un)?selected Working order /.test(e.getAttribute('aria-label')));
    return found.length === 1 ? found[0] : null;
  };

  const workingRows = (total, fills) => {
    let table = null, shown = false;
    const tab = orderTab('Working', total);
    if (tab) {
      const section = tab.getAttribute('aria-selected') === 'true' ? activitySection(tab) : null;
      shown = Boolean(section);
      table = section ? orderTable(section) : null;
    } else {
      const filters = orderFilters(total, fills, true);
      if (filters && !filters.filled && filters.dropdown.getAttribute('aria-expanded') === 'false') { shown = true; table = filters.table; }
    }
    if (!shown) return null;
    const rows = table ? all('tbody tr[data-testid="order-book__row"]', table).filter(visible) : [];
    const sound = row => boxOf(row) && all('td[data-testid="order-book__cell-Symbol"]', row).length === 1 && cell(row, 'Symbol') !== '';
    return rows.length === total && rows.every(sound) ? rows : false;
  };

  let others = Number.isSafeInteger(controls.otherWorking) && controls.otherWorking >= 0 ? controls.otherWorking : null;

  const state = (peek = false) => {
    check();
    let root = document;
    if (binding) {
      const tables = all('table[aria-label="Positions Table"]');

      if (!tables.length && innerWidth < 1560) throw Error('narrow layout');
      if (tables.length !== 1 || tables[0].getAttribute('aria-busy') === 'true' || !tables[0].tBodies.length) throw Error('positions unavailable or filtered');

      if (['#filter-working-button', '#filter-lot-details-button'].some(sel => all(sel).some(b => b.getAttribute('aria-checked') === 'true')))
        throw Error('positions unavailable or filtered');
      root = tables[0];
    }
    const rows = all(binding ? ':scope > tbody > tr' : 'tr,[role=row]', root);
    if (binding && !rows.some(row => visible(row) && row.innerText.trim())) throw Error('positions table not proven loaded');
    const integer = '[+-](?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)';
    const legacy = new RegExp(`^(${integer}) ${symbol}(?: |$)`);
    let matches = [];

    const legacyRows = list => list.map(row => row.innerText.replace(/\s+/g, ' ').trim())
      .filter(text => new RegExp('^[+-]\\d[\\d,.]* ' + symbol + '(?: |$)').test(text)).map(text => text.match(legacy)?.[1]);
    if (binding) {

      const sizes = [...root.querySelectorAll(`span[data-testid="symbolinfo-quantity-${symbol}"]`)];
      const shown = sizes.filter(visible);
      if (sizes.length && !shown.length) throw Error('ambiguous position row identity');
      const values = [...new Set(shown.map(s => s.innerText.trim().match(new RegExp(`^(${integer})$`))?.[1] ?? '?'))];
      if (values.includes('?')) throw Error('ambiguous or non-whole position');
      if (values.length > 1) throw Error('ambiguous position row identity');
      if (values.length) matches = values;
      else {

        const shownRows = rows.filter(visible);
        matches = legacyRows(shownRows);
        if (!matches.length && shownRows.some(row => row.innerText.replace(/\s+/g, ' ').trim().split(' ').includes(symbol)))
          throw Error('ambiguous position row identity');
      }
    } else matches = legacyRows(rows);
    const positionQuantity = matches.length === 0 ? null : matches.length === 1 && matches[0] ? Number(matches[0].replaceAll(',', '')) : null;
    if (matches.length > 0 && !Number.isSafeInteger(positionQuantity)) throw Error('ambiguous or non-whole position');
    const labels = all('button').map(e => e.getAttribute('aria-label') || '');
    const count = (re, optional = false) => {
      const found = [...new Set(labels.map(s => s.match(re)?.[1]).filter(Boolean))];
      const n = Number(found[0]);
      if (found.length !== 1 || !Number.isSafeInteger(n)) { if (optional) return null; throw Error('unverified order book'); }
      return n;
    };

    const fills = count(/^Display (\d+) Filled Orders$/, true), total = count(/^Display (\d+) Working Orders$/);
    const real = document.querySelectorAll('label[data-testid="pill-toggle-left"]');
    const paper = document.querySelectorAll('label[data-testid="pill-toggle-right"]');

    if ((real.length || paper.length) ? !liveMode(real, paper) : (!(fills > 0) && !binding)) throw Error('unverified live trading mode');

    let working = total, unreadable = false;
    if (binding && total > 0) {
      const rows = workingRows(total, fills);
      if (rows) { working = rows.filter(row => cell(row, 'Symbol') === symbol).length; others = total - working; }
      else if (others !== null && others <= total) working = total - others;
      else if (peek) { working = null; unreadable = rows === false; }
      else throw Error('working orders hidden');
    }

    return { verificationStatus: positionQuantity > 0 ? 'page-held' : 'unknown', source: 'web', observedAt: Date.now(), flat: false, one: positionQuantity === 1, positionQuantity, working, otherWorking: working === null ? null : total - working, total, fills, ...(unreadable ? { unreadable } : {}) };
  };

  const showWorking = async () => {
    const seen = state(true);
    if (seen.working !== null) return seen;
    const poll = async (find, message, ms = 2500) => {
      const end = performance.now() + Math.min(ms, Math.max(0, (controls.deadline ?? Infinity) - Date.now()));
      for (let next = 0; ;) {
        const t = performance.now();
        if (t >= next) {
          let result = null;
          try { result = find(); } catch {   }
          if (result) return result;
          next = t + 20;
        }
        if (t >= end) throw Error(message);
        await tick();
      }
    };
    const tab = orderTab('Working', seen.total);
    if (tab) {
      if (!activitySection(tab)) throw Error('working orders tab unavailable');
      if (tab.getAttribute('aria-selected') !== 'true') tab.click();
    } else {
      const filters = orderFilters(seen.total, seen.fills, true);
      if (!filters) throw Error('working orders tab unavailable');
      if (filters.filled) {
        const dropdown = filters.dropdown;
        const menus = () => all('ul[role="listbox"][data-testid="selector-dropdown-listbox"]').filter(visible);
        if (dropdown.getAttribute('aria-expanded') !== 'false' || menus().length) throw Error('order filter menu already open');
        dropdown.click();
        let option;
        try {
          option = await poll(() => {
            const listboxes = menus();
            if (listboxes.length !== 1 || dropdown.getAttribute('aria-expanded') !== 'true') return null;
            const options = all('[role="option"]', listboxes[0]).filter(visible);
            const matches = (kind, selected) => options.filter(e => e.getAttribute('data-testid') === `order-book-filter-dropdown:${kind}` &&
              e.getAttribute('aria-selected') === selected);

            const found = matches('WORKING', 'false');
            return found.length === 1 && enabled(found[0]) ? found[0] : null;
          }, 'working order filter unavailable');
        } catch (error) {

          if (dropdown.getAttribute('aria-expanded') === 'true') dropdown.click();
          throw error;
        }
    option.click();
      }
    }

    return poll(() => { const now = state(true); return now.working !== null ? now : null; }, 'working orders unreadable');
  };
  const noChanges = (forOrder = false) => {
    const s = state();
    if (side === 'buy' && s.positionQuantity === null && Number.isFinite(controls.unknownBuyAt) && Date.now() >= controls.unknownBuyAt && Date.now()-controls.unknownBuyAt <= 5000) s.positionQuantity = 0;
    if (side === 'buy' && s.positionQuantity === null && Number.isFinite(controls.verifiedFlatAt) && Date.now() >= controls.verifiedFlatAt && Date.now() - controls.verifiedFlatAt <= 5000) s.positionQuantity = 0;

    if (forOrder && (s.working || s.positionQuantity !== (side === 'buy' ? (controls.basePosition ?? 0) : (controls.apiHeld === true ? null : (controls.pagePosition ?? quantity))))) throw Error('position/working orders changed');
    return s;
  };

  const ticketLook = () => all('[aria-label]').map(e => [e.getAttribute('aria-label'), e])
    .filter(([label]) => /^(Order Type|Time in Force|Quantity Input|Review Draft Trade|Send Draft Trade|Delete Draft Trade)$|^Buy Sell Toggle|from Draft Trade$/.test(label))
    .map(([label, e]) => `${label}=${(e.value ?? e.innerText ?? '').trim().replace(/\s+/g, ' ').slice(0, 16)}`).join('; ').slice(0, 300) +
    (all('[role=option]').length ? ` | menu options: ${all('[role=option]').map(e => e.innerText.trim().slice(0, 20)).join(' / ').slice(0, 160)}` : '') || 'no draft';

  const rejections = () => {
    const cards = new Map();
    for (const e of document.querySelectorAll('[data-testid="notification-card-content"]')) {
      const m = (e.getAttribute('aria-labelledby') || '').match(/^notification-(\d+)(BUY|SELL)REJECTED(\d+)-(\d+)$/);
      if (!m) continue;
      const key = `${m[1]}${m[2]}REJECTED${m[3]}`;
      const card = cards.get(key) ?? { key, order: m[1], side: m[2], at: Number(m[3]), parts: [] };
      card.parts[Number(m[4])] = String(e.textContent ?? '').replace(/\s+/g, ' ').trim();
      cards.set(key, card);
    }
    return [...cards.values()];
  };

  const tick = () => new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(0);
  });
  const wait = async (find, message) => {
    const end = performance.now() + (controls.patience ?? 4000);
    for (let next = 0; ;) {
      const t = performance.now();
      if (t >= next) {
        check();
        const result = find();
        if (result) return result;
        next = t + 20;
      }
      if (t >= end) throw Error(`${message} (on the page: ${ticketLook()})`);
      await tick();
    }
  };
  if (op === 'pulse') {

    if (location.origin !== 'https://trade.thinkorswim.com' || !document.title.startsWith(`Trade ${symbol} |`)) throw Error((/log ?in|sign ?in/i.test(document.title) && !/ \| thinkorswim Web$/.test(document.title) ? 'thinkorswim is logged out; sign in again in the dedicated Chrome' : 'wrong tab/symbol'));
    const text = by(`Sell ${symbol.split('').join(' ')}`)?.parentElement?.parentElement?.innerText;
    if (typeof text !== 'string' || !/[0-9]/.test(text)) throw Error('quote box unavailable');
    return text.split(String.fromCharCode(10)).join(' ').split(String.fromCharCode(9)).join(' ').split(' ').filter(Boolean).join(' ').trim().slice(0, 80);
  }
  if (op === 'account') {

    if (location.origin !== 'https://trade.thinkorswim.com' || !document.title.startsWith(`Trade ${symbol} |`))
      throw Error((/log ?in|sign ?in/i.test(document.title) && !/ \| thinkorswim Web$/.test(document.title) ? 'thinkorswim is logged out; sign in again in the dedicated Chrome' : 'wrong tab/symbol'));
    const text = accountLabel(binding.selected);
    if (!text) throw Error('Current account not found on the page (the account dropdown at the top of the right sidebar, or the "Individual *xxx" positions title)');
    return text;
  }
  if (op === 'state') return state(controls.peek === true);
  if (op === 'showWorking') return showWorking();
  if (binding?.live !== true) throw Error('live ticket not authorized');
  const quantity = controls.quantity ?? 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw Error('invalid quantity');
  const sideSign = side === 'buy' ? '+' : '-';
  const qty = String(quantity);
  const displayQty = qty.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const qtyPattern = qty === displayQty ? qty : `(?:${qty}|${displayQty})`;
  if (op === 'rejected') {

    const before = new Set(Array.isArray(controls.before) ? controls.before : []);
    const want = side === 'buy' ? 'BUY' : 'SELL';
    const head = new RegExp(`(?:^| )${side === 'buy' ? 'BUY \\+' : 'SELL -'}${qtyPattern} ${symbol} `);
    const since = Number.isSafeInteger(controls.since) ? controls.since - 60000 : -Infinity;
    const hit = rejections().find(c => !before.has(c.key) && c.side === want && c.at >= since && head.test(c.parts[0] ?? ''));
    if (!hit) return null;
    return { order: hit.order, summary: (hit.parts[0] ?? '').replace(/\s*has been submitted to[\s\S]*$/, '').slice(0, 160),
      reason: hit.parts.slice(1).filter(Boolean).join(' ').replace(/\*+\d+\s+account\b|\baccount[\s:#]+\**\d\S*/gi, 'account').slice(0, 300) || 'The broker gave no reason' };
  }
  if (op === 'filledRows') {
    const { fills, working, total } = noChanges();
    if (fills === 0) {

      if (working === 0) return [];
      if (controls.readOnly) return null;
      throw Error('working orders do not permit an empty fill baseline');
    }
    const findTab = () => {
      const tab = orderTab('Filled', fills);
      return tab && (tab.getAttribute('data-testid') === 'FILLED-tab-button' || tab.innerText.includes('Filled')) ? tab : null;
    };
    const tab = findTab();
    const dropdownFilters = () => orderFilters(total, fills, true);
    const filters = !tab && dropdownFilters();
    if (!tab && !filters) {
      if (controls.readOnly) return null;
      throw Error('filled orders tab unavailable');
    }
    const historyRows = () => {
      let table;
      if (tab) {
        const current = findTab(), section = activitySection(current);
        if (current?.getAttribute('aria-selected') !== 'true' || !section) return null;
        if (current.getAttribute('data-testid') === 'FILLED-tab-button') {
          table = orderTable(section);
        } else {
          const tables = all('table:not([aria-label])', section).filter(visible);
          if (tables.length !== 1 || tables[0].getAttribute('aria-busy') === 'true') return null;
          [table] = tables;
        }
      } else {
        const current = dropdownFilters();
        if (!current?.filled || current.dropdown.getAttribute('aria-expanded') !== 'false') return null;
        table = current.table;
      }
      if (!table) return null;
      const rows = all('tbody tr', table).filter(visible);
      return rows.some(e => e.innerText.includes('FILLED')) ? rows : null;
    };
    if (!controls.readOnly) {
      if (tab && tab.getAttribute('aria-selected') !== 'true') tab.click();
      if (filters && !filters.filled) {
        const dropdown = filters.dropdown;
        const menus = () => all('ul[role="listbox"][data-testid="selector-dropdown-listbox"]').filter(visible);
        if (dropdown.getAttribute('aria-expanded') !== 'false' || menus().length) throw Error('order filter menu already open');
        dropdown.click();
        const filledOption = () => {
          const listboxes = menus();
          if (listboxes.length !== 1 || dropdownFilters()?.dropdown !== dropdown || dropdown.getAttribute('aria-expanded') !== 'true') return null;
          const options = all('[role="option"]', listboxes[0]).filter(visible);
          const matches = (kind, selected) => options.filter(e => e.getAttribute('data-testid') === `order-book-filter-dropdown:${kind}` &&
            e.getAttribute('aria-selected') === selected);
          const found = matches('FILLED', 'false');
          return found.length === 1 && enabled(found[0]) ? found[0] : null;
        };
        const option = await wait(filledOption, 'filled order filter unavailable');
        noChanges();
        if (filledOption() !== option) throw Error('filled order filter changed');
    option.click();
      }
      await wait(historyRows, 'filled history unavailable');
    }
    noChanges();
    const rows = historyRows();
    if (!rows) {
      if (controls.readOnly) return null;
      throw Error('filled history unavailable');
    }
    const prefix = symbol + (side === 'buy' ? ' BUY ' : ' SELL ');
    const leg = new RegExp(` \\${sideSign}${qtyPattern} ${symbol} `);
    return rows.map(e => e.innerText.replace(/\s+/g, ' ').trim())
      .filter(s => s.startsWith(prefix) && leg.test(s) && s.endsWith('FILLED'))
      .map(s => s.split(leg)[0]);
  }
  if (op === 'cancel') {

    const first = await showWorking();
    if (first.working === 0) return { cancelled: false, ...first };
    if (first.working !== 1) throw Error('more than one working order; nothing cancelled');
    const word = side === 'buy' ? 'BUY' : 'SELL';
    const look = () => {
      const book = document.querySelector('[data-testid="order-book"]');
      const parts = [...(book ? all('tr[data-testid="order-book__row"]', book) : []), ...all('[data-testid="alert-section"],[data-testid="trade-action-buttons"],[role="dialog"]')];
      return parts.map(e => e.outerHTML.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/\s+/g, ' ')).join(' ¦ ').slice(0, 1800) || 'no rows in the order book';
    };
    const fail = message => { throw Error(`${message} (on the page: ${look()})`); };
    const until = async (find, message, ms = 4000) => {
      const end = performance.now() + Math.min(ms, Math.max(0, (controls.deadline ?? Infinity) - Date.now()));
      for (let next = 0; ;) {
        const t = performance.now();
        if (t >= next) {
          let result = null;
          try { result = find(); } catch {   }
          if (result) return result;
          next = t + 20;
        }
        if (t >= end) fail(message);
        await tick();
      }
    };

    const listed = () => { const seen = state(true); return seen.working === null ? null : seen.total ? (workingRows(seen.total, seen.fills) || null) : []; };
    const ours = () => {
      const mine = (listed() ?? []).filter(r => cell(r, 'Symbol') === symbol);
      return mine.length === 1 ? mine[0] : null;
    };
    const matches = row => cell(row, 'Symbol') === symbol && cell(row, 'Side') === word && [`${sideSign}${qty}`, `${sideSign}${displayQty}`].includes(cell(row, 'Qty'));
    const row = await until(ours, 'working order row unavailable');
    if (!matches(row)) fail('the working order is not the one just sent');
    const ticked = r => boxOf(r)?.getAttribute('aria-label').startsWith('selected Working order ') === true;

    const maybeTicked = r => { const b = boxOf(r); return !b || ticked(r) || b.getAttribute('aria-checked') === 'true' || b.checked === true; };
    const box = () => boxOf(ours() ?? row);
    const picked = () => ticked(ours() ?? row);

    const strays = () => { const rows = listed(); return rows ? rows.filter(r => cell(r, 'Symbol') !== symbol && maybeTicked(r)) : null; };
    if (!box()) fail('working order checkbox unavailable');
    if (!picked()) {
      box().click();
      await until(picked, 'working order could not be selected', 2500);
    }
    for (const stray of strays() ?? []) {
      if (!boxOf(stray)) fail('another working order has no checkbox; nothing cancelled');
      boxOf(stray).click();
    }
    await until(() => strays()?.length === 0, 'another working order stays selected; nothing cancelled', 2500);

    const button = () => {
      const found = all('button[data-testid="cancel-order-btn"]').filter(b => visible(b) && b.getAttribute('aria-label') === 'Cancel Working Trades');
      const inBook = found.filter(b => b.closest('[data-testid="alert-section"]'));
      const pick = inBook.length === 1 ? inBook[0] : found.length === 1 ? found[0] : null;
      return pick && enabled(pick) ? pick : null;
    };
    const cancel = await until(button, 'cancel button unavailable', 2500);

    const before = state();
    if (before.working === 0) return { cancelled: false, ...before };
    const current = ours();
    if (before.working !== 1 || !current || !matches(current) || !ticked(current) || strays()?.length !== 0) fail('working orders changed before cancel');
    const seen = look();
    cancel.click();
    const after = await until(() => { const now = state(); return now.working === 0 ? now : null; }, 'cancel was not confirmed by the order book', controls.patience ?? 5000);
    return { cancelled: true, look: seen, ...after };
  }
  const checkOrder = () => noChanges(true);
  checkOrder();
  const word = side === 'buy' ? 'Buy' : 'Sell';
  const leg = () => by(`Delete ${sideSign}${qty} ${symbol} from Draft Trade`) || by(`Delete ${sideSign}${displayQty} ${symbol} from Draft Trade`);

  const market = controls.market === true;
  const ticketChoices = market ? [['Order Type', 'MARKET', 'MARKET'], ['Time in Force', 'Day', 'Day']]
    : [['Order Type', 'LIMIT', 'LIMIT'], ['Time in Force', 'GTC (EXTO 24h)', 'GTC (24h)']];
  const draftMatches = () => {
    const legs = all('button').filter(e => e.getAttribute('aria-label')?.endsWith(' from Draft Trade'));
    const value = by('Quantity Input')?.value;
    return legs.length === 1 && leg() && by(`Buy Sell Toggle: ${word} is selected`) && (value === qty || value === displayQty) &&
      ticketChoices.every(([name, , display]) => by(name)?.innerText.trim() === display);
  };
  if (op === 'prepare') {

    const draftParts = () => all('[aria-label]').filter(e => ['Quantity Input', 'Review Draft Trade', 'Send Draft Trade', 'Delete Draft Trade'].includes(e.getAttribute('aria-label')) || e.getAttribute('aria-label').endsWith(' from Draft Trade'));
    if (draftParts().length) {
      const trash = all('button[aria-label="Delete Draft Trade"]').filter(visible);
      if (trash.length !== 1 || !enabled(trash[0])) throw Error('existing draft cannot be deleted');
      trash[0].click();
      await wait(() => !draftParts().length, 'existing draft was not removed');
      checkOrder();
    }
    const b = by(`${side === 'buy' ? 'Buy' : 'Sell'} ${symbol.split('').join(' ')}`);
    if (!b || b.disabled) throw Error('side unavailable');
    b.click();
    const q = await wait(() => by('Quantity Input'), 'quantity');
    checkOrder();
    if (!by(`Buy Sell Toggle: ${word} is selected`)) throw Error('direction');
    const type = input => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, qty);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.blur();
    };
    type(q);
    await wait(leg, 'quantity readback');
    for (const [name, option, display] of ticketChoices) {
      checkOrder();

      const select = await wait(() => { const found = by(name); return found && enabled(found) && found.innerText.trim() ? found : null; }, name);
      if (select.innerText.trim() === display) continue;
      select.click();
      const menuItem = await wait(() => {
        const options = all('[role=option]').filter(e => e.innerText.trim() === option);
        return options.length === 1 && options[0];
      }, option);
      checkOrder();
      menuItem.click();
      await wait(() => by(name)?.innerText.trim() === display, name);
    }
    if (!market) { await wait(draftMatches, 'draft mismatch'); return true; }

    let since = null, refills = 0;
    await wait(() => {
      if (draftMatches()) { since ??= performance.now(); return performance.now() - since >= 500; }
      since = null;
      const input = by('Quantity Input');
      if (input && input.value !== qty && input.value !== displayQty && refills < 3) { refills++; type(input); }
      return false;
    }, 'draft mismatch');
    return true;
  }
  const sendButton = () => {
    const button = by('Send Draft Trade');
    return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.innerText.trim() === 'Send' && button;
  };
  const reviewLimit = button => {
    const review = button.parentElement.parentElement;
    const lines = review.innerText.split('\n').map(l => l.trim());
    const summaries = lines.filter(l => /^(BUY|SELL)\b/.test(l));
    const head = `^${side === 'buy' ? 'BUY \\+' : 'SELL -'}${qtyPattern} ${symbol} `;
    const seen = ` (the review page shows: ${summaries.join(' / ').slice(0, 160) || 'no order summary'}; shares on the ticket: ${by('Quantity Input')?.value ?? 'none'})`;
    if (market) {

      if (!lines.includes('1 Selected') || summaries.length !== 1 || !new RegExp(`${head}@?MKT(?: DAY)?$`).test(summaries[0])) throw Error(`final review mismatch${seen}`);
      return null;
    }
    const regex = new RegExp(`${head}@([0-9]+(?:\\.[0-9]+)?) LMT GTC\\+EXTENDED OVERNIGHT$`);
    const price = Number(summaries[0]?.match(regex)?.[1]);
    if (!lines.includes('1 Selected') || summaries.length !== 1 || !(Number.isFinite(price) && price > 0)) throw Error(`final review mismatch${seen}`);

    if (controls.limit !== undefined && controls.limit !== null &&
        (!(controls.limit > 0) || (side === 'buy' ? price > controls.limit : price < controls.limit))) throw Error('review price is outside the limit protection');
    return price;
  };
  if (op === 'review') {
    if (!draftMatches() || by('Send Draft Trade')) throw Error('armed draft changed');
    const button = by('Review Draft Trade');
    if (!button || button.disabled) throw Error('review unavailable');
    button.click();
    const send = await wait(sendButton, 'review failed');
    checkOrder();
    return reviewLimit(send);
  }
  if (op !== 'send' || !Number.isSafeInteger(controls.deadline)) throw Error('invalid ticket action');
  const send = sendButton();
  if (!send) throw Error('review disappeared');
  const limit = reviewLimit(send);
  const { fills } = checkOrder();

  let rejectedBefore;
  try { rejectedBefore = rejections().map(c => c.key); } catch { rejectedBefore = undefined; }
  const sendButtonCalledAt = Date.now();
  if (sendButtonCalledAt >= controls.deadline) throw Error('intent or signal expired immediately before send');
  if (controls.trailingValidUntil !== undefined && Date.now() >= controls.trailingValidUntil) throw Error('TRAILING_WINDOW_EXPIRED_NOT_SENT');
  send.click();
  return { limit, fills, sendButtonCalledAt, ...(rejectedBefore ? { rejectedBefore } : {}) };
}

async function openTicket(tabId, symbol, binding, fetchPage = fetch, Socket = WebSocket) {
  if (!/^[A-F0-9]{32}$/.test(tabId || '') || !validSymbol(symbol)) throw Error('explicit dedicated tab ID and ticker required');
  const listing = await fetchPage(`${cdpOrigin}/json/list`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
  if (!listing.ok) throw Error('designated CDP unavailable');
  const targets = (await listing.json()).filter(t => t.id === tabId && t.type === 'page');
  if (targets.length !== 1) throw Error('designated tab unavailable');
  const target = targets[0], page = new URL(target.url), endpoint = new URL(target.webSocketDebuggerUrl);
  if (page.origin !== tradeOrigin || endpoint.href !== `ws://127.0.0.1:9222/devtools/page/${tabId}`)
    throw Error('designated tab or socket identity mismatch');
  const ws = new Socket(endpoint.href);
  let seq = 0, pending, dead = false, widened = false, lastUse = Date.now(), relax;
  const extras = new Map();
  const die = message => {
    if (dead) return;
    dead = true;
    clearInterval(relax);
    pending?.finish(Error(message));
    for (const finish of extras.values()) finish({ error: { message } });
    ws.close();
  };
  const raw = (method, params = {}) => new Promise((resolve, reject) => {
    if (dead || ws.readyState !== 1) { reject(Error('CDP unavailable')); return; }
    const id = ++seq;
    const timer = setTimeout(() => { extras.delete(id); reject(Error('CDP timeout')); }, 3000);
    extras.set(id, r => {
      clearTimeout(timer);
      extras.delete(id);
      if (r.error || r.result?.exceptionDetails) reject(Error(r.error?.message || 'CDP command failed')); else resolve(r.result);
    });
    try { ws.send(JSON.stringify({ id, method, params })); } catch { extras.get(id)?.({ error: { message: 'CDP write failed' } }); }
  });

  const narrow = async () => { widened = false; await raw('Emulation.clearDeviceMetricsOverride'); };

  const visibility = async () => (await raw('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true })).result.value;
  const wake = async () => {
    if (await visibility() !== 'hidden') return false;
    try {
      const win = await raw('Browser.getWindowForTarget');
      if (win.bounds?.windowState === 'minimized') await raw('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } });
    } catch {   }
    await raw('Page.bringToFront');
    for (let i = 0; i < 20 && await visibility() !== 'visible'; i++) await sleep(100);
    await sleep(150);
    return true;
  };
  const widen = async () => {
    lastUse = Date.now();
    await wake().catch(() => false);
    const [w, h, ratio] = JSON.parse((await raw('Runtime.evaluate', { expression: 'JSON.stringify([innerWidth, innerHeight, devicePixelRatio])', returnByValue: true })).result.value);
    if (!(w > 0 && h > 0)) throw Error('Cannot read the trading page size');
    if (w >= 1560) return false;
    const width = Math.round(1600 * Math.max(1, ratio)), scale = w / width;
    await raw('Emulation.setDeviceMetricsOverride', { width, height: Math.round(h / scale), deviceScaleFactor: 0, mobile: false, scale });
    widened = true;
    relax ??= setInterval(() => { if (widened && !pending && Date.now() - lastUse > 20000) narrow().catch(() => {}); }, 2000);
    relax.unref?.();
    return true;
  };

  const peek = async () => JSON.parse((await raw('Runtime.evaluate', { expression: 'JSON.stringify([window.__tradingSysReload ?? null, document.readyState])', returnByValue: true })).result.value);
  const reload = async (deadline, given) => {
    const until = Math.min(Number.isFinite(deadline) ? deadline : Infinity, Date.now() + 20000), mark = typeof given === 'string' && given ? given : `r${Date.now()}`;
    const unsure = message => Object.assign(Error(message), { uncertain: true });
    const began = lastUse = Date.now();
    await raw('Runtime.evaluate', { expression: `window.__tradingSysReload = ${JSON.stringify(mark)}; true`, returnByValue: true });
    try { await raw('Page.reload'); }
    catch (error) {
      if (/^CDP (unavailable|write failed)$/.test(error.message)) throw error;
      throw unsure(`Page.reload was sent but got no reply (${error.message})`);
    }
    for (;;) {
      try {
        const [seen, ready] = await peek();
        if (seen !== mark && ready === 'complete') return true;
      } catch { if (dead) throw unsure('The page connection dropped after Page.reload was sent');   }
      if (Date.now() >= until) throw unsure(`Page.reload was sent, but no newly loaded page was seen within ${Math.round((until - began) / 1000)} s`);
      await sleep(250);
    }
  };

  const reloaded = async mark => { const [seen, ready] = await peek(); return typeof mark === 'string' && mark !== '' && seen !== mark && ready === 'complete'; };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(Error('dedicated CDP connect timeout')), 4000);
    const done = error => {
      clearTimeout(timer);
      if (error) { die(error.message); reject(error); } else resolve();
    };
    ws.addEventListener('open', () => done(), { once: true });
    ws.addEventListener('error', () => done(Error('dedicated CDP connect failed')), { once: true });
    ws.addEventListener('close', () => done(Error('dedicated CDP connection closed')), { once: true });
  });
  ws.addEventListener('close', () => die('CDP disconnected; never resend'));
  ws.addEventListener('error', () => die('CDP failed; never resend'));
  ws.addEventListener('message', ({ data }) => {
    let r;
    try { r = JSON.parse(data); } catch { die('invalid CDP response'); return; }
    const extra = extras.get(r.id);
    if (extra) { extra(r); return; }
    if (r.id !== pending?.id || !pending) return;
    if (r.error || r.result?.exceptionDetails || !r.result?.result || !Object.hasOwn(r.result.result, 'value')) {

      const reason = r.result?.exceptionDetails?.exception?.description?.split('\n')[0]?.replace(/^Error: /, '').slice(0, 480);
      pending.finish(Error(reason || 'ticket guard or CDP evaluation failed'));
    } else pending.finish(null, r.result.result.value);
  });
  return {
    close: () => die('CDP connection closed'),
    connected: () => !dead && ws.readyState === 1,
    call: async (op, side, controls) => {
      if (op === 'widen') return widen();
      if (op === 'reload') return reload(controls?.deadline, controls?.mark);
      if (op === 'reloaded') return reloaded(controls?.mark);
      if (op === 'tidy') await wake().catch(() => false);
      if (op === 'send' && controls?.beforeSend) controls.trailingValidUntil = await controls.beforeSend();
      return evaluate(op, side, controls);
    },
  };
  function evaluate(op, side, controls) {
    return new Promise((resolve, reject) => {
      if (dead || ws.readyState !== 1 || pending) { reject(Error('CDP unavailable or busy')); return; }
      lastUse = Date.now();
      const id = ++seq;

      const slow = ['prepare', 'review', 'filledRows', 'cancel'].includes(op);
      const allowance = op === 'restore' || op === 'reselect' ? 15000 : op === 'tidy' ? 4500 : op === 'showWorking' ? 8000 : slow ? Math.min(30000, Math.max(4500, (controls?.deadline ?? 0) - Date.now() + 3000)) : 4500;
      const restoreDeadline = Math.min(controls?.deadline ?? Infinity, Date.now() + allowance - 100);
      const timer = setTimeout(() => die('CDP timeout; reconcile, never resend'), allowance);
      pending = { id, finish(error, value) {
        clearTimeout(timer);
        pending = null;
        if (error) reject(op === 'restore' ? Object.assign(error, {uncertain:true}) : error); else resolve(value);
      } };
      const args = [op, side, symbol, page.href, binding, controls || {}];

      const expression = op === 'restore' ? `(${switchSymbol})(${JSON.stringify(symbol)},${restoreDeadline})` : op === 'reselect' ? `(${selectAccount})(${JSON.stringify(binding?.accountText?.match(/\*+\d{3,4}$/)?.[0] ?? '')})` : op === 'tidy' ? `(${tidyPage})()` : `(${ticket})(${args.map(a => JSON.stringify(a)).join(',')})`;
      try {
        ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
          expression, returnByValue: true, awaitPromise: true,
        } }));
      } catch { die('CDP write failed; reconcile, never resend'); }
    });
  }
}

function accountBinding(live, env = process.env) {
  const selected = env.TRADE_SELECTED_ACCOUNT_SELECTOR || '[data-testid="account-dropdown-value"]';
  const accountText = env.TRADE_ACCOUNT_TEXT?.trim() || null;
  return { selected, accountText, live };
}

function sessionEndAt(now = Date.now(), hour = 20) {
  const zone = { timeZone: 'America/New_York', hourCycle: 'h23' };
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { ...zone, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(now).map(({ type, value }) => [type, Number(value)]));
  const hours = ((hour - 1 - parts.hour + 24) % 24) + 1;
  let end = now - (now % 1000) + hours * 3600000 - (parts.minute * 60 + parts.second) * 1000;

  const hourAt = t => Number(new Intl.DateTimeFormat('en-US', { ...zone, hour: '2-digit' }).format(t));
  if (hourAt(end) !== hour) end += (hour - hourAt(end)) * 3600000;
  return end;
}

async function readQuote(symbol, abort) {
  const timeout = AbortSignal.timeout(3000);
  const response = await fetch(`http://127.0.0.1:8766/quotes?symbols=${symbol}`, {
    signal: abort ? AbortSignal.any([abort, timeout]) : timeout, redirect: 'error',
  });
  if (!response.ok) throw Error('quote unavailable');
  const q = (await response.json()).quotes?.[symbol];
  if (q?.symbol !== symbol || q.realtime !== true) throw Error('quote unavailable');

  const prints = [{ price: q.extended?.lastPrice, t: q.extended?.tradeTime, bid: q.extended?.bidPrice, ask: q.extended?.askPrice, quoteTime: q.extended?.quoteTime },
    { price: q.quote?.lastPrice, t: q.quote?.tradeTime, bid: q.quote?.bidPrice, ask: q.quote?.askPrice, quoteTime: q.quote?.quoteTime }]
    .filter(x => Number.isSafeInteger(x.t) && Number.isFinite(x.price) && x.price > 0);
  if (!prints.length) throw Error('quote unavailable');
  return checkPrint(prints.reduce((a, b) => (b.t > a.t ? b : a)));
}

const PRINT_BAND = 0.003;
function checkPrint(p) {
  const { price, bid, ask } = p;
  if (!(Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid && ask <= bid * 1.05)) return p;
  if (price >= bid * (1 - PRINT_BAND) && price <= ask * (1 + PRINT_BAND)) return p;
  return { ...p, price: Math.round((bid + ask) / 2 * 10000) / 10000, offPrint: price };
}

function claimFile(filename, contents) {
  const fd = fs.openSync(filename, 'wx', 0o600);
  try { fs.writeFileSync(fd, contents); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
const lockPath = (dir, symbol) => path.join(dir, `${symbol.toLowerCase()}-resident.lock`);
const exists = path => {
  try { fs.lstatSync(path); return true; }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
};
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
};

function runLock(symbol, here = output) {
  fs.mkdirSync(here, { mode: 0o700, recursive: true });
  const file = lockPath(here, symbol);
  const owner = { pid: process.pid, start: new Date().toISOString() };
  const mark = JSON.stringify(owner);
  for (let attempt = 0; ; attempt++) {
    try { claimFile(file, mark); break; }
    catch (err) {
      if (err.code !== 'EEXIST' || attempt) throw err.code === 'EEXIST' ? Error('Another executor is running the same symbol') : err;
      let holder = null;
      try { holder = JSON.parse(fs.readFileSync(file, 'utf8')).pid; } catch {   }
      if (alive(holder)) throw Error('Another executor is running the same symbol');
      fs.unlinkSync(file);
    }
  }
  const mine = () => { try { const now = JSON.parse(fs.readFileSync(file, 'utf8')); return now.pid === owner.pid && now.start === owner.start; } catch { return false; } };
  const release = () => {
    if (!mine()) throw Error('resident lock changed ownership; never clear');
    fs.unlinkSync(file);
  };
  release.bind = tab => {
    if (!mine()) throw Error('resident lock changed ownership; never clear');
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ ...owner, ...(tab ? { tab } : {}) }), { mode: 0o600 });
    fs.renameSync(temp, file);
  };
  return release;
}
function diskJournal(symbol, here = output) {
  const dir = path.join(here, 'resident-intents');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  return ids => {
    const names = ids.map(id => `${symbol}-${id}.claim`);
    if (names.some(name => exists(path.join(dir, name)))) throw Object.assign(Error('previously claimed intent'), {code: 'EEXIST'});
    for (const name of names) claimFile(path.join(dir, name), new Date().toISOString());
  };
}

async function runStdin(resident, input, log, stop) {
  let line = '', oversized = false;
  const jobs = new Set();
  const reject = reason => log({ event: 'result', id: null, status: 'rejected', reason });
  input.setEncoding('utf8');
  try {
    for await (const chunk of input) {
      for (const c of chunk) {
        if (c !== '\n') {
          if (!oversized) {
            if (line.length < 4096) line += c; else { oversized = true; line = ''; }
          }
          continue;
        }

        if (!oversized && line === 'PANEL_IDLE_EXIT') return true;
        if (oversized) reject('intent line too long');
        else if (line.trim()) {
          let parsed;
          try { parsed = JSON.parse(line); } catch { reject('invalid JSON'); }
          if (parsed !== undefined) {
            const job = resident.dispatch(parsed).catch(() => reject('internal dispatch error')).finally(() => jobs.delete(job));
            jobs.add(job);
          }
        }
        line = '';
        oversized = false;
      }
    }
    if (line.trim() || oversized) reject('incomplete intent line');
  } finally {
    stop();
    await Promise.all(jobs);
  }
}

async function selectAccount(tail) {
  const shown = e => e.getClientRects().length > 0 && !e.disabled;
  const tailOf = text => String(text ?? '').trim().match(/\*+\d{3,4}$/)?.[0] ?? null;
  const tick = () => new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(0);
  });
  const wait = async (find, message) => {
    const end = performance.now() + 6000;
    for (let next = 0; ;) {
      const t = performance.now();
      if (t >= next) { const v = find(); if (v) return v; next = t + 25; }
      if (t >= end) throw Error(message);
      await tick();
    }
  };
  if (location.origin !== 'https://trade.thinkorswim.com') throw Error('origin mismatch');
  if (!/^\*+\d{3,4}$/.test(tail)) throw Error('No bound account tail number');
  const dropdown = () => {
    const found = [...document.querySelectorAll('button[data-testid="account-dropdown-value"]')].filter(shown);
    return found.length === 1 ? found[0] : null;
  };
  const button = dropdown();
  if (!button) throw Error('Account dropdown not found on the page; cannot switch back to the bound account');
  if (tailOf(button.getAttribute('aria-label') || button.innerText) === tail) return false;
  if (button.getAttribute('aria-expanded') !== 'true') button.click();
  const option = await wait(() => {
    const options = [...document.querySelectorAll('ul[role="listbox"] li[role="option"][data-testid^="account-dropdown:"]')].filter(shown)
      .filter(o => tailOf(o.innerText.trim().split('\n')[0]) === tail);
    return options.length === 1 ? options[0] : null;
  }, `The account list has no account ending in ${tail}`);
  option.click();
  await wait(() => { const now = dropdown(); return now && tailOf(now.getAttribute('aria-label') || now.innerText) === tail; }, `The account did not switch back to ${tail}`);
  return true;
}

function verifyDedicatedIdentity() {
  return new Promise((resolve, reject) => execFile('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'dedicated-identity.ps1')],
    { windowsHide: true, timeout: 15000, maxBuffer: 32768 },
    (error, out) => error || out.trim() !== 'VERIFIED' ? reject(Error('dedicated Chrome identity not verified')) : resolve()));
}

async function browserInstance(request = fetch) {
  try {
    const response = await request(`${cdpOrigin}/json/version`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
    if (!response.ok) return null;
    return String((await response.json()).webSocketDebuggerUrl ?? '').match(/^ws:\/\/127\.0\.0\.1:9222\/devtools\/browser\/([0-9a-f-]{36})$/)?.[1] ?? null;
  } catch { return null; }
}

async function verifyBrowser(verified = process.env.TRADINGSYS_VERIFIED_BROWSER, instance = browserInstance, full = verifyDedicatedIdentity) {
  const before = await instance();
  if (before && verified === before) return before;
  await full();
  return before && await instance() === before ? before : null;
}

async function switchSymbol(symbol, deadline = Date.now() + 15000) {
  const valid = () => { if (Date.now() >= deadline) throw Error("symbol restore expired"); };
  valid();
  const visible = e => e.getClientRects().length > 0 && !e.disabled;
  const list = selector => [...document.querySelectorAll(selector)].filter(visible);
  const unique = found => (found.length === 1 ? found[0] : null);
  const by = name => unique(list('[aria-label]').filter(e => e.getAttribute('aria-label') === name));
  const tick = () => new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(0);
  });
  const wait = async (find, message) => {
    const end = performance.now() + 8000;
    for (let next = 0; ;) {
      valid();
      const t = performance.now();
      if (t >= next) { const v = find(); if (v) return v; next = t + 25; }
      if (t >= end) throw Error(message);
      await tick();
    }
  };
  if (location.origin !== 'https://trade.thinkorswim.com') throw Error('origin mismatch');
  if (/log ?in|sign ?in/i.test(document.title) && !/ \| thinkorswim Web$/.test(document.title)) throw Error('thinkorswim is logged out; sign in again in the dedicated Chrome');
  const search = by('Find a symbol');
  if (search?.id !== 'navigation-symbol-search') throw Error('Symbol search box not found on the page');
  valid();
  search.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, symbol);
  search.dispatchEvent(new Event('input', { bubbles: true }));
  search.dispatchEvent(new Event('change', { bubbles: true }));
  const option = await wait(() => unique(list('[role=option]').filter(e => e.innerText.trim().split(/\s+/)[0] === symbol)), `Search found no ticker ${symbol}`);
  valid();
  option.click();
  await wait(() => document.title.startsWith(`Trade ${symbol} |`) && by('Buy ' + symbol.split('').join(' ')), `The page did not switch to ${symbol}`);
  return true;
}

function tidyPage() {
  const shown = selector => [...document.querySelectorAll(selector)].filter(e => e.getClientRects().length > 0 && !e.disabled);
  const done = [];
  const panel = shown('button[data-testid="collapsable-panel-divider"][aria-label="Toggle Positions Panel"]');
  if (panel.length === 1 && panel[0].getAttribute('aria-expanded') === 'false') { panel[0].click(); done.push('expanded the right sidebar'); }
  const activity = shown('[data-testid="portfolio-section"] button[data-testid="expander-btn"]').filter(e => e.innerText.trim() === 'Activity');
  if (activity.length === 1 && activity[0].getAttribute('aria-expanded') === 'false') { activity[0].click(); done.push('expanded order activity'); }
  const filter = shown('#filter-completed-button');
  if (filter.length === 1 && filter[0].getAttribute('aria-label') === 'Display All Positions' && filter[0].getAttribute('aria-checked') !== 'true') { filter[0].click(); done.push('reset the position filter to All'); }
  return done;
}

function evaluateOnce(target, expression, Socket = WebSocket, { userGesture = false } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new Socket(target.webSocketDebuggerUrl);
    const finish = (error, value) => { clearTimeout(timer); try { ws.close(); } catch {   } if (error) reject(error); else resolve(value); };
    const timer = setTimeout(() => finish(Error('The trading page did not respond')), 15000);
    ws.addEventListener('close', () => { clearTimeout(timer); reject(Error('The trading page connection was closed')); }, { once: true });
    ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate',
      params: { expression, returnByValue: true, awaitPromise: true, ...(userGesture ? { userGesture: true } : {}) } })), { once: true });
    ws.addEventListener('error', () => finish(Error('Cannot connect to the trading page')), { once: true });
    ws.addEventListener('message', ({ data }) => {
      let r;
      try { r = JSON.parse(data); } catch { return; }
      if (r.id !== 1) return;
      if (r.error || r.result?.exceptionDetails) finish(Error(r.result?.exceptionDetails?.exception?.description?.split('\n')[0]?.replace(/^Error: /, '') || 'Symbol switch failed'));
      else finish(null, r.result?.result?.value);
    });
  });
}

const TAB_MEMORY = /^resident-tab-([a-z0-9-]{1,32})\.json$/;
const OPEN_EVERY_MS = 5 * 60000;
function tabOwner({ symbol, channel = process.env.TRADINGSYS_CHANNEL || 'trade', here = output, isAlive = alive, now = Date.now } = {}) {
  const file = path.join(here, `resident-tab-${channel}.json`);
  const read = name => { try { return JSON.parse(fs.readFileSync(name, 'utf8')); } catch { return null; } };
  const write = data => {
    try { fs.mkdirSync(here, { recursive: true }); const temp = `${file}.${process.pid}.tmp`; fs.writeFileSync(temp, JSON.stringify(data)); fs.renameSync(temp, file); }
    catch {   }
  };
  return {
    channel,
    taken() {
      const set = new Set();
      let names = [];
      try { names = fs.readdirSync(here); } catch { return set; }
      for (const name of names) {
        if (name.endsWith('-resident.lock') && name !== path.basename(lockPath(here, symbol))) {
          const lock = read(path.join(here, name));
          if (typeof lock?.tab === 'string' && isAlive(lock.pid)) set.add(lock.tab);
        }
        const m = TAB_MEMORY.exec(name);
        if (m && m[1] !== channel) { const other = read(path.join(here, name)); if (typeof other?.tab === 'string') set.add(other.tab); }
      }
      return set;
    },
    mine() { const saved = read(file); return typeof saved?.tab === 'string' ? saved : null; },
    remember(tab, created, marker) {
      const saved = read(file);
      if (created && !marker && saved?.tab === tab) marker = saved.marker;
      write({ tab, created: created === true, symbol, at: now(), ...(marker ? { marker } : {}), ...(Number.isSafeInteger(saved?.openedAt) ? { openedAt: saved.openedAt } : {}) });
    },
    forget(tab) { if (read(file)?.tab === tab) write({}); },
    mayOpen() { const saved = read(file); return !(Number.isSafeInteger(saved?.openedAt) && now() - saved.openedAt < OPEN_EVERY_MS); },
    noteOpen() { const saved = read(file) ?? {}; write({ ...saved, openedAt: now() }); },
  };
}

const TAB_FEATURES = 'popup,width=1500,height=950';
const noTab = message => Object.assign(Error(message), { code: 'NO_TAB' });
const loggedInTitle = title => / \| thinkorswim Web$/.test(title || '');
const loginTitle = title => /log ?in|sign ?in/i.test(title || '') && !loggedInTitle(title);
async function tradeTabs(request) {
  const response = await request(`${cdpOrigin}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw Error('The dedicated Chrome did not respond');
  return (await response.json()).filter(x => {
    try { return x.type === 'page' && /^[A-F0-9]{32}$/.test(x.id) && new URL(x.url).origin === tradeOrigin &&
      x.webSocketDebuggerUrl === `ws://127.0.0.1:9222/devtools/page/${x.id}`; }
    catch { return false; }
  });
}

async function openTradeTab(from, symbol, { request, Socket, marker, taken = () => new Set(), pause = sleep, waitMs = 20000 }) {
  const before = new Set((await tradeTabs(request)).map(x => x.id));
  const url = `${tradeOrigin}/trade?symbol=${symbol}`;
  const opened = await evaluateOnce(from, `(() => { const popup = window.open(${JSON.stringify(url)}, '_blank', ${JSON.stringify(TAB_FEATURES)}); if (!popup) return false; popup.name = ${JSON.stringify(marker)}; return true; })()`, Socket, { userGesture: true });
  if (opened !== true) throw noTab('The browser blocked opening a new trading page');
  const ours = x => new URL(x.url).searchParams.get('symbol') === symbol || String(x.title || '').startsWith(`Trade ${symbol} |`);
  let target = null;
  for (const end = Date.now() + waitMs; Date.now() < end; await pause(500)) {
    const busy = taken();
    const fresh = (await tradeTabs(request)).filter(x => !before.has(x.id) && !busy.has(x.id));
    target = fresh.find(ours) ?? (fresh.length === 1 && loginTitle(fresh[0].title) ? fresh[0] : null);
    if (target && (loggedInTitle(target.title) || loginTitle(target.title))) break;
  }
  if (!target) throw noTab('The newly opened trading page did not appear');
  if (loggedInTitle(target.title) && !target.title.startsWith(`Trade ${symbol} |`)) {
    try { await evaluateOnce(target, `(${switchSymbol})(${JSON.stringify(symbol)})`, Socket); } catch {   }
  }
  return target.id;
}

async function resolveTab(tab, symbol, request = fetch, Socket = WebSocket, owner = tabOwner({ symbol }), options = {}) {
  if (tab !== 'auto') return tab;
  const tabs = await tradeTabs(request);
  const taken = owner.taken();
  const free = tabs.filter(x => !taken.has(x.id));
  const mine = owner.mine();
  const shown = free.find(x => loggedInTitle(x.title) && x.title.startsWith(`Trade ${symbol} |`));
  if (shown) { owner.remember(shown.id, mine?.tab === shown.id && mine.created === true); return shown.id; }
  const own = mine ? free.find(x => x.id === mine.tab) : null;
  if (own && (mine.created === true || !/^Trade [A-Z]{1,5} \|/.test(own.title || ''))) {
    if (loggedInTitle(own.title)) await evaluateOnce(own, `(${switchSymbol})(${JSON.stringify(symbol)})`, Socket);
    owner.remember(own.id, mine.created === true);
    return own.id;
  }
  const from = free.find(x => loggedInTitle(x.title)) ?? tabs.find(x => loggedInTitle(x.title));
  if (from && owner.mayOpen()) {
    owner.noteOpen();
    const marker = `TradingSys-${require('node:crypto').randomUUID()}`;
    const id = await openTradeTab(from, symbol, { request, Socket, marker, taken: () => owner.taken(), ...options });
    owner.remember(id, true, marker);
    return id;
  }
  const login = free.filter(x => loginTitle(x.title));
  if (tabs.length === 1 && login.length === 1) { owner.remember(login[0].id, false); return login[0].id; }
  throw noTab(from ? 'a trading page was opened recently; not opening another within 5 minutes' : 'the dedicated Chrome has no signed-in thinkorswim page: open thinkorswim there and sign in first');
}

async function closeOwnedPopup(owner, id, symbol, request = fetch, evaluate = evaluateOnce) {
  const saved = owner.mine();
  if (!saved || saved.tab !== id || saved.created !== true || saved.symbol !== symbol ||
      !/^TradingSys-[0-9a-f-]{36}$/.test(saved.marker) || !validSymbol(symbol)) return;
  const tabs = await tradeTabs(request);
  const target = tabs.find(t => t.id === id), taken = owner.taken();
  if (!target || taken.has(id)) return;
  const hasSource = tabs.some(t => t.id !== id && !taken.has(t.id) && loggedInTitle(t.title));
  const title = `Trade ${symbol} | thinkorswim Web`;
  if (target.title !== title) return;
  const sent = await evaluate(target, `(() => {
    if ((!${hasSource} && (!window.opener || window.opener.closed)) ||
        window.name !== ${JSON.stringify(saved.marker)} || location.origin !== ${JSON.stringify(tradeOrigin)} ||
        document.title !== ${JSON.stringify(title)}) return false;
    window.close(); return true;
  })()`).catch(() => null);
  if (sent === false) return;
  for (let i = 0; i < 10; i++) {
    if (!(await tradeTabs(request)).some(t => t.id === id)) { owner.forget(id); return; }
    await sleep(100);
  }
  throw Error('popup still open');
}

async function residentMain(args) {
  const [tab, symbol, authorization, ...extra] = args;
  if (!validSymbol(symbol) || extra.length || (authorization !== undefined && authorization !== '--authorize-live'))
    throw Error('usage: --resident TAB|auto SYMBOL [--authorize-live]');
  const live = authorization === '--authorize-live', mode = live ? 'live' : 'shadow';
  const sessionEnd = live ? sessionEndAt() : Infinity;
  const binding = accountBinding(live);

  const boundFile = path.join(output, 'bound-account.json');
  let remembered = null;
  if (live && !binding.accountText) {
    try { const saved = JSON.parse(fs.readFileSync(boundFile, 'utf8')).tail; if (/^[*]+[0-9]{3,4}$/.test(saved)) remembered = binding.accountText = saved; }
    catch {   }
  }
  const began = Date.now(), took = {};
  const browser = await verifyBrowser();
  took.identity = Date.now() - began;
  let release, resident, bars, channel, link, heart, statusChannel, statusBars, saveChart = () => {}, cost, stopped = false, cancelExit = () => {};
  const stop = () => { stopped = true; clearInterval(heart); cancelExit(); resident?.shutdown(); (link ?? channel)?.close(); statusChannel?.close(); bars?.close(); statusBars?.close(); cost?.close(); };
  const interrupt = () => { stop(); process.stdin.destroy(); };
  try {
    if (live) release = runLock(symbol);

    const owner = tab === 'auto' ? tabOwner({ symbol }) : undefined;
    const bindTab = id => { try { release?.bind?.(id); } catch {   } };
    let tabId = null, missing = null;
    try { tabId = await resolveTab(tab, symbol, fetch, WebSocket, owner); }
    catch (error) {

      if (!(live && error.code === 'NO_TAB' && binding.accountText)) throw error;
      missing = error;
    }
    if (tabId) bindTab(tabId);
    took.tab = Date.now() - began;

    let state, problem = missing ?? Error('The trading page is not ready'), pause = 0;
    for (const end = Date.now() + 20000; tabId && Date.now() < end; await sleep(pause)) {
      pause = 300;
      try {
        if (!channel?.connected()) { channel?.close(); channel = await openTicket(tabId, symbol, binding); }
        if (!binding.accountText) {
          const text = await channel.call('account', 'buy');
          if (live && !/\*+\d{3,4}$/.test(text)) throw Error('The account has not loaded yet');
          binding.accountText = text;
        }
        state = await channel.call('state', 'buy');
        break;
      } catch (error) {
        problem = error;
        if (/logged out/.test(error.message) && binding.accountText) break;

        try {
          if (/narrow layout|positions unavailable or filtered|unverified order book|account identity mismatch/.test(error.message)) pause = 700;
          if (/narrow layout/.test(error.message)) await channel?.call('widen');
          else if (/positions unavailable or filtered|unverified order book/.test(error.message)) await channel?.call('tidy');
          else if (/working orders hidden/.test(error.message)) await channel?.call('showWorking', 'buy');
          else if (/account identity mismatch/.test(error.message) && await channel?.call('reselect')) print({ event: 'restore', kind: 'reselect', symbol, message: `The trading page was on another account; it was switched back to the previously bound account ${remembered ?? ''}` });
        } catch {   }
      }
    }

    if (!state && !missing && !(channel?.connected() && binding.accountText)) throw Error(`The trading page is not ready (${problem.message}): make sure thinkorswim is signed in in the dedicated Chrome and that the page shows ${symbol}`);
    if (missing) print({ event: 'warning', code: 'NO_TAB', symbol, message: `${symbol} has no usable trading page (${missing.message}); the backend starts anyway: Schwab API orders work as usual, web-route orders wait for the trading page; it looks for / opens one again every 30 s` });
    else if (!state) print({ event: 'warning', code: 'PAGE_START', symbol, message: `The trading page is not ready yet (${problem.message}); the backend starts anyway, repairs it automatically and keeps retrying` });

    let verifiedBrowser = browser;
    link = createTicketLink({ symbol, log: print, open: id => openTicket(id, symbol, binding), find: async () => { const id = await resolveTab(tab, symbol, fetch, WebSocket, owner); bindTab(id); return id; },
      verify: async () => { verifiedBrowser = await verifyBrowser(verifiedBrowser ?? undefined); } });
    if (tabId) link.use(channel, tabId); else link.wait(missing.message);
    took.page = Date.now() - began;
    const accountTail = binding.accountText.match(/\*+\d{3,4}$/)?.[0] ?? '';
    if (live && accountTail && accountTail !== remembered) { try { fs.writeFileSync(boundFile, JSON.stringify({ tail: accountTail, since: new Date().toISOString() })); } catch {   } }
    const { createBarsFeed } = require('./bars-feed.cjs');
    const feed = () => createBarsFeed({ symbol, quote: abort => readQuote(symbol, abort) });
    bars = feed();

    const { keepChart, repairBars, repairHint, repairNow } = require('./chart-repair.cjs').createChartCare({ symbol, log: print, stopped: () => stopped });
    let chart = null;
    try { chart = await bars(); } catch {   }

    const chaseAfter = process.env.TRADINGSYS_CHASE === '0' ? 0 : 5000;

    const hours = require('./market-hours.cjs').createMarketHours();
    let hoursWarnedAt = -Infinity;
    const hoursProblem = error => {
      if (/retry later/.test(error.message) || Date.now() - hoursWarnedAt < 3600000) return;
      hoursWarnedAt = Date.now();
      print({ event: 'warning', code: 'MARKET_HOURS', symbol, message: `Cannot read today's trading hours (${error.message}): using limit orders only for now; market orders resume in regular hours once the hours are read` });
    };
    try { await hours.refresh(); } catch (error) { hoursProblem(error); }

    const api = live && accountTail ? require('./schwab-orders.cjs').createSchwabOrders({ symbol, tail: accountTail, log: print, orderLimit: 5 })   : null;
    if (api) {
      await api.refreshHours().catch(() => {});
      await Promise.race([api.scanOld(), sleep(5000)]);
    }
    const fillLookup = require('./schwab-fills.cjs').createFillLookup();
    const route = require('./order-route.cjs').createOrderRoute({ web: link.call, api, log: print, symbol,
      inspectSell: controls => fillLookup({ symbol, tail: accountTail, side: controls.side ?? 'sell', quantity: controls.quantity, orderId: controls.orderId, since: controls.since, until: Date.now(), strict: true, limit: controls.limit, deadline: controls.deadline, orderOnly: true, timeoutMs: 0 }),
      verifySell: controls => fillLookup({ symbol, tail: accountTail, side: controls.side ?? 'sell', quantity: controls.quantity, orderId: controls.orderId, since: controls.since, until: Date.now(), strict: true, limit: controls.limit, deadline: controls.deadline, timeoutMs: 0 }) });
    resident = await createResident({ symbol, mode, transport: route.transport, connected: link.alive, isRegularSession: hours.isRegular, orderRoute: route,

      maxBuy: require('./max-quantity.cjs').createMaxBuy({ position: () => cost }),
      quote: abort => readQuote(symbol, abort), bars, repairBars, repairHint, repairChart: repairNow, log: print, journal: live ? diskJournal(symbol) : undefined, sessionEnd, chaseAfter,
      barSource: (({ setBarSource, BAR_SOURCES }) => ({ set: setBarSource, list: BAR_SOURCES }))(require('./bars-feed.cjs')) });

    const readyPosition = state ? positionFields(state, await route.assessPosition(state).catch(() => null)) : { positionQuantity: null, positionStatus: 'unknown' };
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);

    if (live) cancelExit = sessionExit({ sessionEnd, ordering: () => Boolean(resident?.ordering()), interrupt, log: print });
    print({ event: 'ready', symbol, mode, liveAuthorized: live, lowerLowAvailable: true, lowerLowLiveAvailable: true, lowerLowMinutes: [3, 5], lowerLowBuffer: ['atr', 'none'], maxBuy: Boolean(live && accountTail), maxBuyFixedLimit: Boolean(live && accountTail && api), barSources: require('./bars-feed.cjs').BAR_SOURCES, orderRoutes: api ? route.list : ['web'], orderRoute: route.pick(), pageRepair: true, chartRepair: true, chaseAfterMs: chaseAfter, unfilledBuy: chaseAfter > 0 ? 'repost-then-cancel' : 'lock', marketOrders: 'regular-session-all', marketHours: hours.today() ? 'schwab-calendar' : 'unavailable', regularHours: hours.today(), stopsTogether: true, ownWorking: true, trailingStop:true, account: accountTail,
      chartFound: Boolean(chart), ...readyPosition, working: state?.working ?? null, otherWorking: state?.otherWorking ?? null, ...(state ? {} : { pageProblem: problem.message }), ...(live ? { sessionEnd } : {}),

      ...(browser ? { browser } : {}), startMs: { ...took, ready: Date.now() - began } });

    statusBars = feed();
    saveChart = require('./bars-feed.cjs').createChartSaver({ symbol });

    const { createSchwabPosition, positionPnl } = require('./schwab-position.cjs');
    cost = live && accountTail ? createSchwabPosition({ symbol, tail: accountTail }) : null;
    let costQty = null;
    let tabTriedAt = Date.now();
    let beating = false, unreadableSince = null, pageBadSince = null, pageWarnedAt = -Infinity, loggedOutSince = null, loggedOutWarnedAt = -Infinity, relogin = false, reloginTriedAt = -Infinity, lastPosition = null;
    const watch = require('./page-watch.cjs').createPageWatch();
    const heal = require('./page-watch.cjs').createPageHeal();

    let deferredTold = false;
    const reloadMemo = {};
    const quietDeferred = r => { if (r?.deferred !== true) { deferredTold = false; return false; } if (deferredTold) return true; deferredTold = true; return false; };
    const beat = async () => {
      if (beating || stopped) return;
      beating = true;
      try {

        if (!link.connected() && link.waiting() !== null) {
          if (Date.now() - tabTriedAt >= 30000) {
            tabTriedAt = Date.now();
            if (await link.recover()) { statusChannel?.close(); statusChannel = null; }
            if (stopped) return;
          }
        } else if (!link.connected()) {
          print({ event: 'warning', code: 'CDP_RECONNECT', symbol, message: 'Lost connection to the trading page (tab closed or browser exited); finding the page again and reconnecting (up to 3 tries, 5 s apart); rules keep waiting as usual' });
          const back = await link.recover();
          if (stopped) return;
          if (!back) { print({ event: 'fatal', message: 'Lost connection to the trading page (tab closed or browser exited); finding the page and reconnecting failed 3 times' }); interrupt(); return; }
          statusChannel?.close(); statusChannel = null;
        }
        hours.refresh().catch(hoursProblem);
        api?.refreshHours().catch(() => {});
        const snapshot = { event: 'status', sampledAt: Date.now(), symbol, sessionEnd, account: accountTail, ...resident.status(),
          orderRoute: route.pick(), orderRoutePreferred: route.preferred(), ...(route.problem() ? { orderRouteProblem: route.problem() } : {}) };
        try {
          if (link.waiting() !== null) throw Error(`No usable trading page (${link.waiting()})`);
          if (!statusChannel?.connected()) {
            statusChannel?.close();
            const opened = await openTicket(link.tab(), symbol, binding);
            if (stopped) { opened.close(); return; }
            statusChannel = opened;
          }

          const { page, fields } = await beatPosition({ statusChannel, route });
          Object.assign(snapshot, { page: 'ok', ...fields, working: page.working, otherWorking: page.otherWorking });

          unreadableSince = page.unreadable ? unreadableSince ?? Date.now() : null;
          if (unreadableSince !== null && Date.now() - unreadableSince > 10000) throw Error('working orders unreadable');
          pageBadSince = null;
          loggedOutSince = null; loggedOutWarnedAt = -Infinity; relogin = false; lastPosition = snapshot.positionQuantity;
          heal.good();

          if (page.working === 0 && !watch.frozen() && resident.requiresReconciliation() && !resident.ordering()) resident.reconcile().catch(() => {});
        } catch (error) {
          snapshot.page = error.message;
          pageBadSince ??= Date.now();

          if (/logged out/.test(error.message)) {
            loggedOutSince ??= Date.now();
            relogin = true;
            if (Date.now() - loggedOutSince > 10000 && Date.now() - loggedOutWarnedAt > 1800000) {
              loggedOutWarnedAt = Date.now();
              const minutes = Math.round((Date.now() - loggedOutSince) / 60000);
              print({ event: 'warning', code: 'LOGGED_OUT', id: snapshot.rule?.id, symbol, message: `thinkorswim signed the trading page out${minutes >= 1 ? ` (for ${minutes} min)` : ''}; the backend cannot place orders${lastPosition ? `, ${symbol} still holds ${lastPosition} shares` : ''}${snapshot.rule ? '; a triggered stop cannot sell' : ''}. Sign in again in the thinkorswim tab of the dedicated Chrome; the backend reconnects by itself, no restart needed` });
            }
          } else if (relogin && Date.now() - reloginTriedAt > 20000 && /wrong tab\/symbol|account identity mismatch/.test(error.message) && !resident.ordering()) {

            relogin = false; reloginTriedAt = Date.now();
            resident.dispatch({ id: `auto-repair-${Date.now()}`, symbol, mode, action: 'repair', chart: false, expiresAt: Date.now() + 30000 })
              .then(r => { if (r.status !== 'repaired') relogin = true; if (r.status === 'busy' || quietDeferred(r)) return; print({ event: 'restore', kind: 'relogin', symbol, ...(r.status === 'repaired' ? {} : { failed: true }),
                message: r.status === 'repaired' ? `After signing in again, the page was switched back to ${symbol}, position ${r.positionQuantity ?? '?'} shares` : `After signing in again, switching back to ${symbol} failed (${r.reason ?? r.status}); it tries again when a stop triggers` }); })
              .catch(e => print({ event: 'restore', kind: 'relogin', symbol, failed: true, message: `After signing in again, switching back to ${symbol} raised an error: ${e.message}` }));
          }

          if (heal.bad(error.message) && !resident.ordering()) {
            heal.started();
            const tries = heal.tries();
            resident.dispatch({ id: `auto-repair-${Date.now()}`, symbol, mode, action: 'repair', chart: false, expiresAt: Date.now() + 30000 })
              .then(r => quietDeferred(r) || print({ event: 'restore', kind: 'auto-repair', symbol, ...(r.status === 'repaired' ? {} : { failed: true }),
                message: r.status === 'repaired' ? `The positions table or order book on the trading page is unreadable (${error.message}); repaired automatically (attempt ${tries})` : `The positions table or order book on the trading page is unreadable (${error.message}); automatic repair did not work (attempt ${tries}: ${r.reason ?? r.status}); trying again later` }))
              .catch(e => print({ event: 'restore', kind: 'auto-repair', symbol, failed: true, message: `Automatic trading page repair raised an error: ${e.message}` }))
              .finally(() => heal.finished());
          }

          beatRestore({resident,statusChannel,error,print,symbol,channelNow:()=>statusChannel});
          if (/account identity mismatch/.test(error.message) && watch.sinceReload() < 60000 && statusChannel?.connected() && !resident.ordering()) {
            const fixing = resident.changePage('switch back to the bound account', () => statusChannel.call('reselect'));
            if (fixing.status === 'started') fixing.done.then(r => { if (r.ok) print({ event: 'restore', kind: 'reselect', symbol, message: 'The account changed after the page reloaded; it was switched back to the bound account' }); }).catch(() => {});
          }

          if (snapshot.rule && snapshot.orderRoute !== 'api' && !/wrong tab\/symbol|narrow layout|account identity mismatch|logged out/.test(error.message) && (!heal.healable(error.message) || heal.tries() >= 2) && Date.now() - pageBadSince > 30000 && Date.now() - pageWarnedAt > 600000) {
            pageWarnedAt = Date.now();
            print({ event: 'warning', id: snapshot.rule.id, code: 'PAGE', symbol, message: heal.healable(error.message) ? `The trading page is unusable right now (${error.message}); automatic repair tried ${heal.tries()} times without success; an order may fail when the rule triggers, check the trading page` : `The trading page is unusable right now (${error.message}); orders will fail when the rule triggers` });
          }
        }

        if (snapshot.page !== 'ok' && snapshot.orderRoute === 'api' && api) {
          try { const s = await api.state(); Object.assign(snapshot, { positionQuantity: s.positionQuantity, working: s.working, otherWorking: s.otherWorking, positionFrom: 'api' }); }
          catch {   }
        }
        if (stopped) return;

        try { watch.page(statusChannel?.connected() ? await statusChannel.call('pulse', 'buy') : null); }
        catch { watch.page(null); }
        if (stopped) return;
        try { const q = await readQuote(symbol); Object.assign(snapshot, { price: q.price, tradeTime: q.t }); watch.trade(q.t); }
        catch { snapshot.price = null; }
        if (stopped) return;

        const funds = cost?.latest()?.balances;
        if (funds) Object.assign(snapshot, { accountValue: funds.accountValue, buyingPower: funds.buyingPower });

        if (cost) { try { snapshot.maxBuy = require('./max-quantity.cjs').maxBuyView({ funds: cost.funds(), now: Date.now() }); } catch {   } }
        if (cost && Number.isSafeInteger(snapshot.positionQuantity)) {
          if (costQty !== null && snapshot.positionQuantity !== costQty) cost.poke();
          costQty = snapshot.positionQuantity;
          const held = cost.latest();
          Object.assign(snapshot, positionPnl(held, snapshot.positionQuantity, snapshot.price) ?? {});
          if (snapshot.positionQuantity !== 0 && held?.quantity !== snapshot.positionQuantity) snapshot.costPending = cost.error() ?? 'waiting for broker';
        }

        beatReload({ watch, resident, statusChannel, snapshot, print, symbol, memo: reloadMemo, channelNow: () => statusChannel });
        if (stopped) return;

        await beatChart({ statusBars, saveChart, keepChart, snapshot });
        if (stopped) return;
        print(snapshot);
      } finally { beating = false; }
    };
    heart = setInterval(beat, 2000);
    beat();

    const panelExit = await runStdin(resident, process.stdin, print, stop).catch(error => { if (!stopped) throw error; });
    if (panelExit && owner && verifiedBrowser && await browserInstance() === verifiedBrowser) {
      try { await closeOwnedPopup(owner, link.tab(), symbol); }
      catch { print({ event: 'warning', code: 'POPUP_CLOSE', symbol, message: 'Could not confirm that the trading window closed' }); }
    }
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    stop();
    release?.();
  }
}

function beatReload({ watch, resident, statusChannel, snapshot, print, symbol, memo, now = Date.now, channelNow = () => statusChannel }) {
  const hold = resident.pageHold?.();
  if (hold) {
    snapshot.page = 'page reload unconfirmed; orders held';

    if (now() - (hold.since ?? now()) >= 600000 && now() - (memo.heldWarnedAt ?? -Infinity) > 600000) {
      memo.heldWarnedAt = now();
      print({ event: 'warning', code: 'PAGE', direct: true, key: 'reload-unconfirmed', symbol,
        message: `Trading page: ${hold.label} was sent but never confirmed complete (${hold.uncertain}). The browser may navigate late, so new web-route rules and orders are not accepted now (Schwab API ones work as usual); the backend keeps checking and resumes by itself once it is confirmed and re-checked. If this lasts, check the trading page and restart the backend if needed` });
    }
    return { status: 'held', ...hold };
  }
  memo.heldWarnedAt = undefined;
  if (!watch.frozen()) return null;
  snapshot.page = 'page data frozen';
  if (!watch.due() || !statusChannel?.connected()) return null;
  const quiet = Math.round(watch.quietFor() / 1000), mark = `r${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const live = () => { const channel = channelNow(); if (!channel?.connected()) throw Error('The heartbeat read-only channel is not connected'); return channel; };
  const change = resident.changePage('reload', ({ deadline }) => statusChannel.call('reload', 'buy', { deadline, mark }), { confirm: () => live().call('reloaded', 'buy', { mark }) });
  if (change.status !== 'started') return change;
  watch.reloaded();
  snapshot.page = 'page data frozen; reloading';
  const head = `The trading page data is stuck (bid/ask on the page have not moved for ${quiet} s while the market is moving); `;
  change.done.then(r => {
    if (r.ok) { print({ event: 'restore', kind: 'reload', symbol, ...r, message: ['unknown', 'conflict'].includes(r.verificationStatus) ? 'Page loaded; position not verified yet' : `${head}the page was reloaded and re-checked (position ${r.positionQuantity ?? '?'} shares)` }); return; }
    print({ event: 'restore', kind: 'reload', symbol, failed: true, ...(r.uncertain ? { uncertain: true } : {}), message: `The trading page data was stuck and the check after reloading failed: ${r.reason}` });

    if (r.uncertain) change.settled.then(last => print(last.ok
      ? { event: 'restore', kind: 'reload', symbol, ...last, message: ['unknown', 'conflict'].includes(last.verificationStatus) ? 'Page loaded; position not verified yet' : `The trading page reload is now confirmed complete and re-checked (position ${last.positionQuantity ?? '?'} shares); web-route rules and orders are accepted again` }
      : { event: 'restore', kind: 'reload', symbol, failed: true, message: `The trading page still fails the check after reloading: ${last.reason}` })).catch(() => {});
  }).catch(() => {});
  return change;
}
async function beatChart({ statusBars, saveChart, keepChart, snapshot }) {
  const keep = seen => { try { keepChart(seen); } catch {   } };
  try {
    const f = await statusBars(); saveChart(f);
    Object.assign(snapshot, { chart: true, barSource: f.source, barPreferred: f.preferred ?? null, barFellBack: f.fellBack === true, barLastAt: f.rows?.at(-1)?.start ?? f.lastBarStart ?? null, barSkipped: f.skipped?.[0] ?? null,
      swingLow: f.pivot?.low ?? null, swingStop: f.pivot?.stop ?? null, swingStart: f.pivot?.start ?? null,
      swingLow5: f.frames?.[5]?.pivot?.low ?? null, swingStop5: f.frames?.[5]?.pivot?.stop ?? null, swingStart5: f.frames?.[5]?.pivot?.start ?? null, barLow: f.current?.low ?? null });
    keep(f);
  } catch (error) {
    Object.assign(snapshot, { chart: false, barProblem: String(error?.message ?? error).slice(0, 200) });
    keep({ source: null, preferred: error?.preferred ?? null, tvProblem: error?.tvProblem ?? null });

    try { snapshot.chartFix = require('./chart-repair.cjs').chartFixNote(keepChart); } catch {   }
  }
}

module.exports = { beatChart, beatReload, openTicket, ticket, runStdin, sessionEndAt, runLock, diskJournal, readQuote, checkPrint, resolveTab, tabOwner, openTradeTab, closeOwnedPopup, switchSymbol, tidyPage, selectAccount, browserInstance, verifyBrowser };
if (require.main === module) {
  if (process.argv[2] !== '--resident') { console.error('usage: node page-resident.cjs --resident TAB|auto SYMBOL [--authorize-live] (started only by resident-local.cjs)'); process.exit(2); }
  residentMain(process.argv.slice(3)).catch(error => {
    print({ event: 'fatal', message: error.message });
    process.exitCode = 1;
  }).finally(() => {

    setTimeout(() => process.exit(process.exitCode ?? 0), 2000).unref();
  });
}

function positionFields(page, check) {
  if (!check) return { positionQuantity: page?.verificationStatus === 'unknown' ? null : page?.positionQuantity ?? null };
  return { positionQuantity: check.verificationStatus === 'unknown' ? null : check.positionQuantity, positionStatus: check.verificationStatus,
    pagePosition: check.pagePosition ?? null, brokerPosition: check.brokerPosition, positionSource: check.source };
}
async function beatPosition({ statusChannel, route }) {
  const page = await statusChannel.call('state', 'buy', { peek: true });
  const check = route?.assessPosition ? await route.assessPosition(page, { reuseMs: 4000, purpose: 'status' }).catch(() => null) : null;
  return { page, fields: positionFields(page, check) };
}
module.exports.beatPosition = beatPosition;
module.exports.positionFields = positionFields;

function beatRestore({resident,statusChannel,error,print,symbol,channelNow=()=>statusChannel}) {
  if (!/wrong tab\/symbol/.test(error?.message ?? '') || resident.ordering() || !statusChannel?.connected()) return null;
  const change = resident.changePage('switch back to the trading symbol', ({deadline}) => statusChannel.call('restore','buy',{deadline}), {requirePosition:true, confirm:async()=>{
    const channel=channelNow(); if(!channel?.connected()) return false;
    const state=await channel.call('state','buy');
    return Number.isSafeInteger(state?.working);
  }});
  if (change.status !== 'started') return null;
  return change.done.then(r => { print({event:'restore',kind:'symbol',symbol,failed:!r.ok,message:r.ok ? 'The page was switched back to the trading symbol and the position was verified again' : 'Switching back to the trading symbol is not verified yet; the backend keeps retrying automatically'}); return r; }).catch(()=>null);
}
module.exports.beatRestore = beatRestore;

function createTicketLink({ open, find, verify = async () => {}, log = () => {}, symbol, attempts = 3, gapMs = 5000, nap = sleep }) {
  let channel = null, tabId = null, recovering = null, lost = false, waiting = null;
  const link = {
    use(next, id) { channel = next; tabId = id; lost = false; waiting = null; },
    wait(reason) { channel = null; tabId = null; waiting = String(reason || 'no usable trading page'); },
    waiting: () => waiting,
    tab: () => tabId,
    call: (...args) => { if (!channel) return Promise.reject(Error('CDP unavailable')); return channel.call(...args); },
    connected: () => Boolean(channel?.connected()),

    alive: () => !lost && (channel !== null || waiting !== null),
    close: () => { lost = true; channel?.close(); },

    recover() {
      recovering ??= (async () => {
        if (waiting !== null) {
          try {
            const id = await find();
            const next = await open(id);
            if (!next?.connected()) { next?.close?.(); throw Error('The new connection did not come up'); }
            if (lost) { next.close(); return false; }
            channel = next; tabId = id; waiting = null;
            log({ event: 'restore', kind: 'tab', symbol, message: `Found the ${symbol} trading page and connected` });
            return true;
          } catch (error) { if (waiting !== null) waiting = error.message; return false; }
        }
        for (let attempt = 1; attempt <= attempts; attempt++) {
          await nap(gapMs);
          if (lost) return false;
          try {
            await verify();
            const id = await find();
            const next = await open(id);
            if (!next?.connected()) { next?.close?.(); throw Error('The new connection did not come up'); }
            if (lost) { next.close(); return false; }
            channel?.close();
            channel = next; tabId = id;
            log({ event: 'restore', kind: 'reconnect', symbol, attempt, message: `Lost connection to the trading page; reconnect attempt ${attempt} succeeded; rules keep waiting as usual` });
            return true;
          } catch (error) {
            log({ event: 'restore', kind: 'reconnect', symbol, attempt, failed: true, message: `Lost connection to the trading page; reconnect attempt ${attempt} failed: ${error.message}${attempt < attempts ? `, ${Math.round(gapMs / 1000)} s until the next try` : ''}` });
          }
        }
        lost = true;
        return false;
      })().finally(() => { recovering = null; });
      return recovering;
    },
  };
  return link;
}
module.exports.createTicketLink = createTicketLink;

function sessionExit({ sessionEnd, ordering, interrupt, now = Date.now, timer = setTimeout, clear = clearTimeout, graceMs = 5000, capMs = 30 * 60000, log = () => {} }) {
  let handle = null, waited = false;
  const check = () => {
    const t = now();
    if (ordering() && t < sessionEnd + capMs) {
      if (!waited) { waited = true; log({ event: 'sessionWait', message: 'The session has ended but an order is still executing: exiting once it finishes (the supervisor rolls over after that)' }); }
      handle = timer(check, 1000); handle?.unref?.();
      return;
    }
    if (waited) { waited = false; handle = timer(interrupt, graceMs); handle?.unref?.(); return; }
    interrupt();
  };
  handle = timer(check, Math.max(0, sessionEnd - now() + 5000));
  handle?.unref?.();
  return () => clear(handle);
}
module.exports.sessionExit = sessionExit;
