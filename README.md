# Schwab Stock Automatic Trading Panel

A Windows desktop panel, with a matching phone page, for trading through Charles Schwab / thinkorswim. It buys and sells with one click and watches your stops for you. The program is called TradingSys v3 inside the code.

<p>
  <img src="docs/desktop-panel.png" alt="Desktop panel with price chart, order buttons and stops (sample data)" width="68%">
  <img src="docs/phone-page.png" alt="Phone page with the same position and stops (sample data)" width="21%">
</p>

*Screenshots use made-up data.*

## Features

- **Automatic stops**: a fixed price, the latest 3-minute or 5-minute swing low, or a trailing percentage. A stop can also be set automatically after each buy.
- **Breakout buy**: buys when the price rises above a level you set.
- **Phone control**: watch and trade from your phone over your own Tailscale network. See the [phone setup guide](TAILSCALE.md).
- **Two order routes**: the Schwab API or the thinkorswim web page.
- **Several candle sources**: TradingView, moomoo OpenD, Schwab candles, or candles built from Schwab trades.

## Read this before you use it

- **It can place real orders with real money.** There is no paper-trading mode. When the panel or the phone starts a new backend, live trading is off by default and so is Max, but the panel may also connect to a backend that is already running on the same computer. Do not start it for testing on such a computer.
- **Stops run on your computer. They are not stop orders held by Schwab.** If the computer, the program, Chrome or the network stops working, your stops stop working too.
- **It does not work straight after download.** You need to connect your own Schwab login (OAuth) and a market-data service, as described in the [adaptation checklist](#adaptation-checklist). SOXL and SOXS are only sample settings.
- Do not give credentials, real orders or the runtime directory to an AI.
- This is an unofficial project. It is not affiliated with or endorsed by Charles Schwab, and nothing here is investment advice. Use it at your own risk.

Already have v2? Read [CHANGELOG-AI.md](CHANGELOG-AI.md) first and do not overwrite your copy directly.

## The trading page must be displayed in English

The program reads and operates the thinkorswim web page by its on-screen text: page titles, tab names, button text and order words. This edition expects the **English** page. If your page is in Chinese, switch it to English in the site's settings first; otherwise the program will not recognize the page and cannot trade through it.

The original edition was built against the Chinese-language page. The English labels used here come from the site's own public code and were checked on a simulated page only. **They have not been tested on a signed-in page or with a real order.** Check that the panel shows the right account, position and open orders before you authorize live trading, and start with one small order.

The labels are in `trade/page-resident.cjs`, with one pattern in `trade/panel-core.ps1` and two in `trade/mobile-server.cjs`. They must match the page exactly, including upper and lower case. If the site changes its wording, update them there.

## Verify offline first

In the top folder of this repository, run with Node.js 22 or newer (no npm packages needed):

```sh
node --test trade/test-audit-orders.cjs trade/test-identity-schwab.cjs trade/test-pending-settlement.cjs trade/test-stop-strategy-audit.cjs
```

These four test files use simulated input and need no brokerage account. Passing them does not mean that real trading, the browser, the panel or the network has been verified. Unlike v2, this package only carries selected regression tests and the panel layout fixtures. It does not include the old runbook, the incident history or the full test library.

## Terms used in the panel

- **Price stop**: sells the whole position when the price falls below a price you enter.
- **3-min / 5-min low stop**: sells the whole position when the price breaks below the latest confirmed swing low on the 3-minute or 5-minute chart. With the ATR buffer, the stop level sits 0.5×ATR(14) below that low.
- **Trailing stop (Trail %)**: sells after a bar closes the given percentage below the recorded high.
- **Auto stop**: the stop that is armed automatically after a buy fills. On the phone it is labelled "Stop after buy".
- **Max**: buys as many shares as available cash allows at a fixed limit price.
- **Session rollover**: at 20:00 US Eastern the backend ends one session and starts the next.

## Adaptation checklist

- **Backend**: desktop `trade/panel.cmd` → `panel.ps1`; phone `mobile-server.cjs` → `mobile/`. Both share `resident-input.ps1` → `resident-local.cjs` → `page-resident.cjs` → `order-resident.cjs`. The desktop panel depends on Windows, PowerShell 5.1 and WinForms.
- **Broker**: `borrowToken()` in `schwab-position.cjs` throws by default. Make it return `{ token, expiresAt }` from your own OAuth setup (expiry in Unix milliseconds). Do not put secrets into the placeholders. To switch brokers, read the changelog first. Web-page trading and the API are two separate paths; disabling one does not disable the other.
- **Web page**: prepare a separate Chrome profile with CDP on port 9222, listening on loopback only. `TRADINGSYS_CHROME_PROFILE` and `TRADINGSYS_CHROME_TASK` are used for the identity check. `<<CHROME_SCHEDULED_TASK_NAME>>` in the desktop and phone repair entry points must match the task name. Do not remove the identity check.
- **Market data**: the local market-data bridge is not included. Adapt `/quotes`, `/bars` and `/hours` on `127.0.0.1:8766` to the parsing logic in `page-resident.cjs`, `bars-feed.cjs` and `market-hours.cjs`, and check trading days, time zones and timestamps. `<<MARKET_BRIDGE_TASK_NAME>>` is the startup task you configure yourself.
- **Optional data sources**: TradingView Desktop with CDP on port 9223; `TRADINGSYS_TV_LAYOUT` defaults to `agent`. Chart repair needs your own `TRADINGSYS_TV_ENSURE` script and `TRADINGSYS_TV_ENSURE_TASK`. OpenD needs the moomoo SDK plus `TRADINGSYS_OPEND_PYTHON`, `MOOMOO_OPEND_HOST` and `MOOMOO_OPEND_PORT`.
- **Optional notifications**: set `TRADINGSYS_NOTIFY_PYTHON` and `TRADINGSYS_NOTIFY_SCRIPT`; the script receives one piece of notification text. `TRADINGSYS_NOTIFY=0` turns notifications off. No personal notification service and no self-modifying scripts are included.
- **Phone**: the service listens only on `127.0.0.1:8771` by default and relies on Tailscale Serve for a trusted identity and host name. Do not expose it directly to the public internet, forge identity headers or turn off the checks.

Search for `<<` to find the values you still need to configure. The `output/` directory created on first run may contain account, position and trade information. Do not share a directory that has been used.

## Author

[BoqiangChen815](https://github.com/BoqiangChen815)
