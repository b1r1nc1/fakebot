# Polymarket Taker Bot Signal Dash

**中文文档：** [README.zh-CN.md](./README.zh-CN.md)  
**Strategy spec:** [FLIP-STRATEGY.md](./FLIP-STRATEGY.md) — flip rules and trade trigger rules as implemented here.

Educational **local dashboard** for Polymarket-style **BTC 5‑minute Up/Down** markets.

It streams live exchange BTC prices, draws a short-horizon probability chart, shows Polymarket UP/DN asks, and logs **paper** (simulated) buys so beginners can *see* how a signal window, book prices, and positions line up in real time.

> This open-source viewer is for learning and charting.  
> The full trading bot / production strategy is **not** included here.

**Live profile:** [polymarket.com/@takerner](https://polymarket.com/@takerner)  
**Buy the bot source / commercial license:** Telegram [@billsheng](https://t.me/billsheng)

<video src="https://github.com/user-attachments/assets/08fe218a-8fdb-4f28-ab62-01907eb40363" controls width="100%">
  Your browser does not support embedded video.
</video>

---

## What this is

Polymarket runs short markets such as *“Will BTC go up or down in the next 5 minutes?”*

- **UP** share ≈ market price of “price finishes higher”
- **DN** share ≈ market price of “price finishes lower”
- Prices are roughly between `0` and `1` (like probabilities, but they are **tradable asks**)

This dashboard helps you watch:

1. Live **BTC** on a futures venue (e.g. Binance)
2. A local **model probability** curve (educational placeholder signal — not a published edge recipe)
3. Live **UP / DN asks** from Polymarket’s book
4. **Paper positions** when the demo signal crosses open levels
5. Window **time left** and a simple trade log

Settlement on real Polymarket BTC 5m markets uses **Chainlink TWAP**, not a random exchange last print. See [Polymarket Chainlink TWAP docs](https://docs.polymarket.com/market-data/chainlink-twap).

---

## Dashboard tour

### 1) Signal event → DN entry

![Signal event DN entry](docs/dash-flip.png)

This screenshot captures a **live signal event** that triggers an entry to **buy DN** (Down).

Read it as an execution tape, top to bottom:

| Layer | What happened |
|-------|----------------|
| BTC / book | Underlying price and Polymarket asks shift into a tradable state |
| Signal chart | The local probability / event line crosses the entry condition |
| Position chart | **DN inventory steps up** at the event (clip size printed on the right) |
| Trade log | Confirms the **DN open / flip** with ask, shares, and timestamp |

In professional terms, the flow is:

```text
market state changes  →  signal event fires  →  DN buy is recorded  →  inventory & cost update
```

The dashboard is useful here because it keeps **signal timing**, **fill price**, and **position size** on one screen. You can audit whether the DN entry was aligned with the event (not a random click), then continue watching whether a later UP fill completes a pair whose **combined cost + fees stays under $1** (see section 2).

> Again: this open UI demonstrates the event → entry loop. Exact trigger thresholds and production risk controls are part of the private bot, not this educational package.

### 2) Pair economics: when UP + DN cost less than $1 (after fees)

![Pair cost example](docs/dash-dn-open.png)

On a binary Up/Down market, **exactly one side settles at $1** and the other at $0. If you hold a matched **UP + DN pair**, your redemption is always **$1 per share-pair**, regardless of whether BTC finished up or down.

That creates a simple accounting identity:

```text
locked edge ≈ $1 − (UP cost + DN cost) − fees
```

When the **combined pair price stays below 1 after fees**, the position is structurally profitable at settlement — you are not relying on a directional BTC call; you are buying the full binary payoff for less than its face value.

How to read this screen professionally:

| Area | What to check |
|------|----------------|
| Top chart | Live **UP ask** vs **DN ask** — watch the *sum*, not only one side |
| Middle chart | Timing signal used to enter / scale into inventory |
| Position chart | Inventory building on the entry side (here a **DN** clip) |
| Bottom chart | Underlying BTC path that moved the book |
| Right panel / log | Fill price, size, and running cost — verify pair math including fees |

In the example above, the book and fills are in a regime where the **effective pair cost (with fee) is under par**. That is the result this screenshot is meant to show: the system capturing a **positive expected settlement spread**, not “guessing DN because BTC dipped.”

> Educational note: open-source paper fills illustrate the *idea*. Live fee schedules, slippage, and incomplete hedges can still erase the edge — always recompute UP+DN+fees yourself.

---

## Quick start

**Requirements:** Node.js 20+

```bash
git clone <this-repo>
cd takerner-signal-dash-git
npm install
cp .env.example .env   # Windows: copy .env.example .env
npm run dev
```

Open [http://127.0.0.1:5002/](http://127.0.0.1:5002/).

Useful env knobs (safe to experiment):

| Variable | Meaning |
|----------|---------|
| `BTC_PRICE_SOURCE` / `FUTURES_VENUE` | Chart + tape venue (`binance`, `okx`, `bybit`, …) |
| `PORT` | HTTP port (default `5002`) |
| `MODE` | `local` = own feeds; `proxy` = forward another `/replay` |

Do **not** expect this README to document a proprietary entry/exit recipe. Thresholds and model internals in `.env` are for your own experiments only.

---

## How the pieces connect (high level)

```text
Exchange futures trades  ──►  local probability chart
Polymarket Gamma/CLOB    ──►  UP/DN asks + market slug
Chainlink TWAP (RTDS)    ──►  educational settle / PTB display
SSE /replay              ──►  UI charts + optional external consumer
```

Public HTTP surface:

| Path | Role |
|------|------|
| `/` | Dashboard UI |
| `/replay` | Server-Sent Events stream (ticks, buys, positions, results) |
| `/api/history` | Settled window history JSON |
| `/api/meta` | Feed / endpoint metadata |
| `/api/params` | Field names for integrators |

---

## Optional: consume `/replay` from your own bot

If you build (or buy) a separate bot, point it at the local stream:

```env
SIGNAL_SSE_URL=http://127.0.0.1:5002/replay
```

This repo’s open UI is the **viewer / paper lab**. Live order placement, risk, and the commercial strategy live outside this educational package.

---

## Tests

```bash
npm test
```

---

## Stack

- TypeScript / Node (ESM)
- Fastify HTTP + SSE
- `ws` for exchange + Polymarket RTDS sockets
- Zod + dotenv for configuration

---

## Contact & commercial bot

| | |
|--|--|
| Polymarket | [polymarket.com/@takerner](https://polymarket.com/@takerner) |
| Telegram | [@billsheng](https://t.me/billsheng) — **contact here to purchase the full bot source** |

Open-source contributions to the **dashboard / education layer** are welcome.  
Requests for the **private trading bot**, licensing, or custom setup: message **@billsheng** on Telegram.

---

## Disclaimer

This software is for **education and research**. Cryptocurrency and prediction-market trading involves substantial risk of loss. Past screenshots and paper fills are not performance guarantees. Nothing here is financial advice. You are solely responsible for how you use the code and any capital you deploy.
