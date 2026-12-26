'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, 'pinned-symbols.json');
const SYMBOL = /^[A-Z]{1,5}$/;

function pinnedSymbols(file = FILE) {
  try { const list = JSON.parse(fs.readFileSync(file, 'utf8')).pinned; return Array.isArray(list) ? list.filter(s => typeof s === 'string' && SYMBOL.test(s)) : []; }
  catch { return []; }
}

const channelFor = (symbol, pinned = pinnedSymbols()) => (pinned.includes(symbol) ? symbol.toLowerCase() : 'trade');

const pinnedSymbolOf = (channel, pinned = pinnedSymbols()) => pinned.find(s => s.toLowerCase() === channel) ?? null;

const channelFile = (base, channel, pinned = pinnedSymbols()) => (pinnedSymbolOf(channel, pinned) ? `${base}-${channel}.json` : `${base}.json`);

module.exports = { pinnedSymbols, channelFor, pinnedSymbolOf, channelFile, FILE };
