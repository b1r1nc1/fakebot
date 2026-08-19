# Signal Dashboard — parameter analysis

Source UI: [http://52.199.70.224:5002/](http://52.199.70.224:5002/)  
Consumed by `takerner-bot` via `SIGNAL_SSE_URL=…/replay`.

This project proxies that feed locally and documents every field used by the UI / bot.

---

## 1. HTTP surface

| Endpoint | Type | Role |
|---|---|---|
| `/` | HTML | Live charts + sidebar |
| `/replay` | SSE | Real-time ticks, buys, positions, settles |
| `/api/history` | JSON | `{ list: HistoryItem[], summary: … }` |

Local viewer adds:

| Endpoint | Role |
|---|---|
| `/api/meta` | Upstream URL + endpoint map |
| `/api/params` | Machine-readable schema dump |
| `/api/takerner/paper` | Optional paper CSV overlay |

---

## 2. SSE events

### `tick` (~20 Hz)

Market + model snapshot. Charts sample at 50 Hz from the latest tick; DOM updates ~10 Hz.

| Field | Type | Meaning | Used by takerner |
|---|---|---|---|
| `ts` | int ms | Event time | age / ordering |
| `slug` | str | `btc-updown-5m-{unix}` | window id |
| `time_rem` | float | Seconds left (0–300) | `SIGNAL_MIN_SECS_LEFT` |
| `up_ask` | float | Poly UP ask | open/hedge price |
| `dn_ask` | float | Poly DN ask | open/hedge price |
| `btc_price` | float | Live BTC/USDT | UI + GAP |
| `btc_open` | float | Window open BTC | GAP = price − open |
| `yuce_prob` | float 0–1 | Primary P(UP) / combined P3S | **autonomous opens** |
| `prob_dir_3s_futures_reset` | float | Futures 3s P3S | UI P3S chart |
| `prob_dir_3s_spot_reset` | float | Spot 3s P3S | UI P3S chart |
| `prob_dir_30s` | float | 30s directional prob | UI header / bar |
| `p3s_source` | str | e.g. `dual_reset` | if dual → `yuce_prob` is combined |
| `trend_dir` | `UP`/`DN`/"" | Active trend badge | UI only |
| `trend_bought` | float | Trend-side shares so far | UI badge cap 50/100 |

**Derived UI rules**

- Combined 3s display: if `p3s_source == dual_reset` use `yuce_prob`, else mean(futures, spot).
- Merge thresholds drawn on chart: **0.85 / 0.15** (UP / DN open).
- Timer fill: `(1 - time_rem/300) * 100%`.

### `buy`

One live order from the upstream bot (what `SIGNAL_MODE=mirror` copies).

| Field | Type | Meaning |
|---|---|---|
| `ts` | int ms | Decision / fill time |
| `dir` | `UP` / `DN` | Side |
| `ask` | float | Trigger / entry ask |
| `shares` | float | Size — commonly **20** or **40** |
| `ev` | float | Trigger prob at decision (`yuce_prob` / P3S) |
| `note` | str | `LIVE open`, `LIVE flip`, `LIVE hedge`, `oid=…`, `trigger_ask=…` |
| `is_hedge` | bool | Pair take-profit hedge |
| `is_cross` | bool | Flip / cross (re-open opposite after mid) |
| `is_stoploss` | bool | Stop-loss |

**Observed note patterns**

- `LIVE open` — initial clip on extreme prob  
- `LIVE flip` + `is_cross=true` — reverse after opposite extreme  
- hedge notes + `is_hedge=true` — lock pair cost  

### `position`

| Field | Meaning |
|---|---|
| `up_shares` / `dn_shares` | Inventory |
| `up_avg` / `dn_avg` | Avg entry |
| `up_cost` / `dn_cost` | Notional cost |
| `net_pos` | `up − dn` |

### `stats`

Session counters: `total`, `wins`, `losses`, `pnl`.

### `btc_infer`

Side-channel 5m LGB+LSTM ensemble (header: 5m预测 / P↑ / 命中).

| Field | Meaning |
|---|---|
| `direction` | `UP` / `DN` |
| `p_ens` | Ensemble P(收阳); UI treats >0.5 as up-close |
| `hit_rate` | Bucket hit rate |
| `prior_hit_rate` | OOS prior |
| `samples` | n in bucket |
| `bucket` | Confidence bucket label |

Not used by current `takerner-bot` decision path.

### `new_slug`

`{ type, slug }` — window rollover; UI clears series + holdings.

### `slug_result`

Settled window (also replayed as backlog on connect).

| Field | Meaning |
|---|---|
| `slug` | Market id |
| `result` | `WIN` / `LOSS` / … |
| `pnl` / `cost` / `fee` | Settlement economics |
| `buys[]` | Full buy list for the window |
| `win_dir` | Settled winner |

---

## 3. History API (`/api/history`)

```json
{ "list": [ HistoryItem, … ], "summary": { … } }
```

### `HistoryItem`

| Field | Meaning |
|---|---|
| `slug` | Window id (may append `#strategy_tag`) |
| `saved_at` | Display time `MM-DD HH:MM` |
| `result` | `赢` / `输` / `平` |
| `win_dir` | `UP` / `DN` / `BOTH` / `NONE` |
| `up_shares` / `dn_shares` | Total shares |
| `up_avg` / `dn_avg` | Avg fill |
| `up_trigger_avg` / `dn_trigger_avg` | Avg at trigger |
| `up_cost` / `dn_cost` | Side cost |
| `hedge_cnt` | Hedge pair count |
| `trades_cnt` | Trade count |
| `fee` / `trigger_fee` | Fees |
| `total_pnl` / `trigger_pnl` | PnL variants |
| `trades` | Optional detail array |

### Strategy tags in `slug#…`

History UI maps tags such as:

| Tag fragment | Observed meaning |
|---|---|
| `0ms` / `100ms` | Decision → order latency variant |
| `10_90` | Alternate thresholds **0.10 / 0.90** |
| `no_half` | Disable half-size / half-clip variant |
| default UI lines | **0.85 / 0.15** merge thresholds |

Example labels: `0ms_10_90_no_half`, `100ms_10_90`.

### `summary` (aggregate)

`total`, `wins`, `pnl`, `fee`, `cost`, `up_shares`, `dn_shares`, `hedge_cnt`.

---

## 4. Observed trading rules (upstream bot)

> For the rules this repository actually implements — signal, flip invariants,
> and the ordered trigger gates — see [FLIP-STRATEGY.md](./FLIP-STRATEGY.md).

Fitted from live buys + UI + `takerner-bot` autonomous clone:

1. **Open UP** when combined P3S / `yuce_prob` ≥ **0.85** (alt: ≥0.90).  
2. **Open DN** when ≤ **0.15** (alt: ≤0.10).  
3. **Clip** usually **20**; size-up / flip often **40**.  
4. **Hedge / TP**: buy opposite when pair avg+ask ≤ ~**0.99**.  
5. **Flip / cross**: after mid reversion, reopen opposite (`is_cross`).  
6. **Window**: BTC 5m Up/Down (`window_sec=300`).  
7. **Stop trading** near expiry (takerner default `SIGNAL_MIN_SECS_LEFT=5`).  
8. **Latency A/B**: 0ms vs 100ms strategy families in history.

---

## 5. Map → `takerner-bot` `.env`

| Dashboard concept | Bot setting |
|---|---|
| SSE stream | `SIGNAL_SSE_URL` |
| Copy his buys | `STRATEGY_MODE=signal`, `SIGNAL_MODE=mirror` |
| Copy exact size | `SIGNAL_MIRROR_SIZE_MODE=exact` |
| Fixed micro size | `SIGNAL_MIRROR_SIZE_MODE=clip` + `SIGNAL_CLIP_SHARES` |
| Trade without copy | `SIGNAL_MODE=autonomous` |
| Open thresholds | `SIGNAL_OPEN_UP=0.85`, `SIGNAL_OPEN_DN=0.15` |
| Hedge pair ceiling | `SIGNAL_HEDGE_PAIR_MAX=0.99` |
| Wide book guard | `SIGNAL_MAX_PAIR_ASK_OPEN=1.05` |
| Caps | `SIGNAL_MAX_SHARES_PER_SIDE`, `SIGNAL_MAX_NOTIONAL_USD` |
| Cadence | `SIGNAL_COOLDOWN_SEC`, `SIGNAL_MIN_SECS_LEFT` |
| Paper latency model | `PAPER_SIGNAL_LATENCY_MS`, `PAPER_ORDER_LATENCY_MS`, … |

Mirror path uses **`buy`** events only. Autonomous path uses **`tick.yuce_prob` + asks**.

---

## 6. UI layout ↔ data

| Panel | Data |
|---|---|
| Header | `yuce_prob`, 3s/30s probs, `btc_infer`, asks, BTC, `time_rem`, slug |
| Chart 1 | `up_ask` / `dn_ask` |
| Chart 2 | futures/spot P3S + 0.85/0.15 lines |
| Chart 3 | position shares over time |
| Chart 4 | `btc_price` + buy markers (UP/DN/hedge/SL) |
| Gauge | `yuce_prob` |
| Holdings | `position` + mark-to-ask UR |
| Trade log | `buy` stream |
| Stats bar | `stats` |
| History modal | `/api/history` |
