# Flip Strategy & Trade Trigger Rules

Reference specification of the strategy that is actually implemented in this
repository (the open **paper / viewer** package). Everything below is derived
from the code, not from the private production bot:

| Layer | File |
|---|---|
| Signal `p` (P3S) | `src/signal/p3sFutures.ts` |
| Flip decision + position | `src/signal/flipTrader.ts` |
| Orchestration, window lifecycle, settle | `src/signal/engine.ts` |
| Book / market / winner lookups | `src/data/polymarket.ts` |
| Settlement price (Chainlink TWAP) | `src/data/chainlinkTwap.ts` |
| Parameters | `src/settings.ts`, `.env.example` |

> All fills produced here are **paper** fills at the best ask. No order is sent
> anywhere. Fees are modelled as `0` (`fee: 0` in every history row), so any
> "edge" printed by this package is a gross, pre-fee number.

---

## 0. Vocabulary

| Term | Meaning |
|---|---|
| **Window** | One `btc-updown-5m-{unix}` market, `WINDOW_SEC=300`, aligned to `ts - (ts % 300)` |
| **UP / DN share** | Binary outcome token; exactly one settles at `$1`, the other at `$0` |
| **ask** | Best (lowest) ask on the CLOB book for that token, `0 < ask < 1` |
| **`p`** | `yuce_prob` — the local P3S estimate of `P(window closes UP)` |
| **open** | First fill of a window (`is_cross = false`) |
| **flip / cross** | Any later fill, always on the side opposite the previous fill (`is_cross = true`) |
| **pair** | One UP share held against one DN share — redeems `$1` regardless of direction |

---

## 1. Data inputs and cadence

| Input | Source | Cadence |
|---|---|---|
| BTC trades | Futures venue WS (`FUTURES_VENUE`, default Binance `btcusdt@aggTrade`) | Every trade, kept `FUTURES_HISTORY_MS = 180 000 ms` |
| UP / DN asks | Polymarket CLOB `/book` REST poll | `BOOK_POLL_MS = 100 ms` (floor 50 ms) |
| Market / slug | Gamma `/markets/slug/...` | 500 ms loop |
| Price-to-beat & settle | Polymarket RTDS Chainlink 30 s TWAP, Gamma fallback | Streaming + on settle |

**Cadence rule.** The decision loop (`SignalEngine._sampleLoop`) blocks on the
futures trade queue with a `TICK_INTERVAL_MS = 5 ms` timeout (floor 4 ms),
drains the queue, and then emits exactly one `tick` and evaluates the trigger
**once**. So: *at most one buy per emitted tick*, and ticks are trade-driven,
not wall-clock driven. Asks used by the trigger are the last polled values —
they can be up to ~100 ms stale relative to the signal.

---

## 2. Signal rules — how `p` is produced

`P3SFuturesReset.compute()` runs on the futures tape only. There is no
order-book pressure and no BTC-vs-price-to-beat gap term in `p`.

### 2.1 Volatility scale `σ`

1. Bucket the last `VOL_LOOKBACK_MS = 60 000 ms` of trades into `VOL_BIN_MS = 100 ms`
   bins, keeping the last price per bin.
2. Fewer than 8 bins or fewer than 5 bin-to-bin returns → `σ = max(sigma_floor, 1e-4)`.
3. Otherwise `σ = stdev(log returns) · sqrt(1000 / bin_ms)`, i.e. per-second vol.
4. Clamp to `[sigma_floor, sigma_ceil]` (direct mode: `7e-5 … 3.5e-4`).
5. Cached for 40 ms.

### 2.2 `direct` mode (default, `P3S_MODE=direct`)

Logit blend over four short horizons:

| Horizon | Weight |
|---|---|
| 300 ms | 0.25 |
| 500 ms | 0.35 |
| 750 ms | 0.25 |
| 1200 ms | 0.15 |

```text
ret_h   = ln(px_now / px_(now-h))
z_h     = clip( ret_h / (σ · sqrt(max(h/1000, 0.05))), ±8 )
zPart   = Σ_h w_h · z_h  +  0.05 · imb_3s
score   = 0 + max(0.1, SCORE_GAIN) · zPart
p_raw   = sigmoid(score)                       # clamped to (1e-6, 1-1e-6)
p       = round(p_raw · 4096) / 4096           # quantised
```

`imb_3s` is the taker imbalance `(buy_qty − sell_qty) / total_qty` over the last
3 s, clipped to `±1` (`is_buyer_maker` ⇒ sell).

`SCORE_GAIN` is the only knob that changes trigger frequency: `22` in
`src/settings.ts`, `18` in `.env.example`. Higher gain ⇒ `p` reaches 0.85 / 0.15
on smaller moves ⇒ more trades. In `direct` mode `zero_spot = true`, so the
`prob_dir_3s_spot_reset` field is published as `0`, and there is no EMA
smoothing (`ema_alpha = 1.0`).

### 2.3 Other modes (`hislike`, `safe`, `attack`)

Weighted **average** z-blend instead of a logit sum, plus flow terms and EMA:

```text
z        = Σ w_h z_h / Σ w_h
score    = w_ret·z + w_imb·imb_3s + w_micro·(0.5·imb_micro + 0.5·micro_ret)
p_raw    = sigmoid(sigmoid_k · score)
p_cal    = clip01(calib_gain · p_raw + calib_bias)
p        = ema_alpha · p_cal + (1 − ema_alpha) · p_prev
```

Presets differ only in horizons, `sigmoid_k`, weights, `ema_alpha` and σ bounds —
see `paramsForMode()`. `safe` is the slowest (`ema_alpha = 0.18`, `k = 2.2`),
`attack` the fastest (`k = 7.0`, 120 ms shortest horizon).

---

## 3. Flip strategy rules (invariants)

These hold for every window, regardless of parameters:

- **F1 — Buy only.** The strategy never sells and never redeems early. There is
  no stop-loss and no take-profit leg in this package (`is_stoploss` and
  `is_hedge` are always `false` for locally generated buys).
- **F2 — Strict alternation.** After a fill on side *X*, the only side that can
  trade next is *not X*. `next_side` is set to the opposite side on every fill;
  `decide()` refuses any other side. Same side twice in a row is impossible.
- **F3 — One open per window.** The first fill of a window (`next_side === "ANY"`)
  is tagged `open`; every subsequent fill is tagged `flip` / `is_cross = true`.
  The first fill may be UP **or** DN — direction is decided by whichever extreme
  the signal reaches first.
- **F4 — Alternation is window-scoped.** `resetWindow()` clears position,
  `next_side`, cooldown timestamp, trade count and the buy log on every new
  slug. Nothing carries across the 5-minute boundary.
- **F5 — Flips build pairs, not reversals.** Because the strategy only buys,
  a UP→DN flip does not close the UP leg; it adds a DN leg. `min(up_shares, dn_shares)`
  shares are matched and redeem `$1` per pair no matter who wins.
- **F6 — Structural edge.** For matched pairs:
  `locked ≈ pairs · (1 − up_avg − dn_avg) − fees`. A pair is only profitable if
  the flip legs are bought when the combined ask sum is below par. Nothing in
  `decide()` enforces this — the pair cost ceiling is a **production** rule that
  does not exist in this open code, which is why `MAX_ASK = 0.9` is the only
  price protection here.
- **F7 — Directional residue.** The unmatched remainder
  `net_pos = up_shares − dn_shares` is the actual directional bet; the window is
  scored on `winning_side_shares · $1 − total_cost` (see §7).

---

## 4. Trigger rules — exact evaluation order

`FlipTrader.decide()` is evaluated once per tick, in this order. Any step that
returns aborts the tick with no trade.

```text
T0  time_rem  < MIN_SECS_LEFT              → no trade      (late-window freeze)
T1  now − last_order_ts < COOLDOWN_MS      → no trade      (rate limit)
T2  spent_usd ≥ MAX_NOTIONAL_USD           → no trade      (budget exhausted)

T3  zone state
      in_up    = p ≥ OPEN_UP               (default 0.85)
      in_dn    = p ≤ OPEN_DN               (default 0.15)
      cross_up = in_up and not was_in_up   (rising edge only)
      cross_dn = in_dn and not was_in_dn
      was_in_up, was_in_dn ← in_up, in_dn

T4  arm pending
      cross_up and next_side ∈ {ANY, UP}   → pending = UP
      cross_dn and next_side ∈ {ANY, DN}   → pending = DN

T5  disarm pending
      pending = UP and not in_up            → pending = null
      pending = DN and not in_dn            → pending = null
      pending = null                        → no trade

T6  price filter
      ask = (pending == UP ? up_ask : dn_ask)
      ask == null or ask < MIN_ASK or ask > MAX_ASK → no trade (pending kept)

T7  sizing
      shares = min(CLIP_SHARES, max(0, MAX_SHARES_PER_SIDE − held_this_side))
      shares = min(shares, (MAX_NOTIONAL_USD − spent_usd) / ask)
      shares < 1.0                          → no trade
      
T8  emit BuyIntent{ dir, ask, shares, ev = p, is_cross = (next_side ≠ ANY) }

T9  on fill (applyBuy)
      position += shares @ ask
      last_order_ts = now ; trades_cnt += 1 ; pending = null
      next_side = opposite(dir)
```

### 4.1 Rules implied by that order

- **Edge-triggered, not level-triggered (T3).** Staying inside the zone does not
  re-fire. `p` must leave the extreme zone and re-enter it to arm a new trade.
  Combined with F2, this means a full round trip of the signal is needed between
  two fills.
- **Gates freeze the edge memory (T0–T2).** `was_in_up` / `was_in_dn` are only
  updated on ticks that pass T0–T2. A zone entry that happens while the trader
  is cooling down or out of budget is therefore *deferred*, not lost: the first
  ungated tick with `p` still in the zone sees a rising edge and can fire.
- **Pending is sticky while the signal holds (T5–T6).** If the zone is reached
  but the ask is missing or outside `[MIN_ASK, MAX_ASK]`, the intent stays armed
  and retries every tick — but only for as long as `p` remains in the zone.
  Signal leaves the zone first ⇒ the trade is cancelled.
- **`ev` is the trigger probability, not an expected value.** `BuyIntent.ev = p`
  at decision time; it is what the log/UI shows as the trigger prob.
- **No BTC-level condition.** `btc_open`, the Chainlink price-to-beat and the
  UP/DN gap are display and settlement inputs only. They do not appear in any
  trigger condition.
- **No pair-cost condition.** `up_ask + dn_ask` is not checked before a flip in
  this package.

---

## 5. Sizing and risk rules

| Rule | Mechanism |
|---|---|
| Fixed clip | `CLIP_SHARES` per fill (20 in `settings.ts`, 40 in `.env.example`) |
| Per-side cap | `MAX_SHARES_PER_SIDE` trims the clip; once a side is at its cap it cannot trade again until the next window resets the position |
| Budget cap | `MAX_NOTIONAL_USD` blocks at T2 and trims at T7, so cost never exceeds the cap |
| Minimum lot | Trades under `1.0` share are dropped |
| Price band | `MIN_ASK ≤ ask ≤ MAX_ASK` — refuses to pay above `0.9` or to chase tails below `0.15` |
| Late-window freeze | No new trades inside the last `MIN_SECS_LEFT` seconds |
| Rate limit | `COOLDOWN_MS` between fills; `0` by default, i.e. disabled |

Because `COOLDOWN_MS = 0` and `TICK_INTERVAL_MS = 5`, the practical trade rate
is bounded by F2 + the edge trigger, not by the clock: at most one fill per
signal round trip through the two zones.

---

## 6. Window lifecycle rules

`SignalEngine._ensureMarket()` runs every 500 ms:

1. Compute the current window start (`floor(now / 300)`) and expected slug.
2. Slug unchanged → nothing to do.
3. Slug changed → **capture** the outgoing window's position, buy list and
   settle-open, and settle it asynchronously (§7). The capture is what makes the
   reset safe.
4. Resolve the new market on Gamma (falls back to the previous window's slug if
   the new one is not published yet). Not found → the window is skipped and the
   loop retries; no trading happens without a resolved market.
5. `trader.resetWindow()` and `p3s.reset()`; clear `up_ask`, `dn_ask`,
   `btc_open`, `settle_open`.
6. Set the TWAP active window; take the price-to-beat from Gamma
   `eventMetadata.priceToBeat`, else from the 30 s TWAP; upgrade `btc_open` in
   place when a better PTB arrives.
7. Publish `new_slug` + a zeroed `position` so consumers reset too.

**Consequence:** trading only happens while a market is resolved, and the trade
log, alternation state and budget are per-window.

---

## 7. Settlement and scoring rules

Resolution order (`_resolveWinner`), retried until `TWAP_SETTLE_MAX_WAIT_MS`
(600 s), then handed to a slower late-settle loop that polls every 5 s:

1. Chainlink 30 s TWAP for the window (`settleForWindow`) → source `rtds_twap_30`.
   Requires a fresh price-to-beat; the winner is `close_twap ≥ open_twap ? UP : DN`,
   so an exact tie counts as UP.
2. Gamma `eventMetadata` `finalPrice` vs `priceToBeat` → `gamma_twap`.
3. Gamma outcome prices, requires a resolved market and a winner ≥ `0.99` →
   `gamma_outcome`.
4. Otherwise the window is stored as unresolved (`result: "?"`) and retried;
   unresolved slugs are also picked up again on the next start-up.

Scoring (`settleFields`), per window:

```text
cost = up_cost + dn_cost
pnl  = (winner == UP ? up_shares : dn_shares) · $1  −  cost
WIN  if pnl > 0.001 ; LOSS if pnl < −0.001 ; else FLAT
```

Fees are not modelled (`fee: 0`). A perfectly matched pair book scores
`pairs · 1 − cost`, which is exactly the F6 identity.

---

## 8. Mirror / external buys

`applyExternalBuy()` accepts buys from an upstream stream (`MODE=proxy`), and
applies the same bookkeeping with one difference:

- A buy with `is_hedge = true` updates the position but **does not** flip
  `next_side`; hedge legs are outside the alternation sequence.
- Any other external buy flips `next_side`, so local decisions stay consistent
  with mirrored inventory.
- Rows with a non-`UP`/`DN` side, `ask ≤ 0` or `shares ≤ 0` are ignored.

---

## 9. Parameters that govern the rules

| Env | `settings.ts` default | `.env.example` | Rule it controls |
|---|---|---|---|
| `P3S_MODE` | `direct` | `direct` | §2 signal family |
| `P3S_SCORE_GAIN` | `22` | `18` | How fast `p` reaches the zones |
| `P3S_OPEN_UP` | `0.85` | `0.85` | T3 UP zone |
| `P3S_OPEN_DN` | `0.15` | `0.15` | T3 DN zone |
| `CLIP_SHARES` | `20` | `40` | T7 clip |
| `COOLDOWN_MS` | `0` | `0` | T1 |
| `MIN_SECS_LEFT` | `3` | `5` | T0 |
| `MIN_ASK` / `MAX_ASK` | `0.15` / `0.9` | same | T6 |
| `MAX_SHARES_PER_SIDE` | `1600` | `1600` | T7 per-side cap |
| `MAX_NOTIONAL_USD` | `5000` | `5000` | T2 / T7 budget |
| `WINDOW_SEC` | `300` | — | §6 window length |
| `TICK_INTERVAL_MS` | `5` | `5` | Decision cadence |
| `BOOK_POLL_MS` | `100` | `100` | Ask freshness |
| `TWAP_WINDOW_SEC` | `30` | `30` | §7 settle TWAP |

`FlipTrader`'s own constructor defaults (`clip 20`, `min_secs_left 5`,
`max_shares_per_side 800`, `max_notional 2500`) only apply when the class is
built directly, e.g. in tests — `SignalEngine` always overrides them with
settings.

---

## 10. Known nuances

1. **Most `P3S_*` env vars are inert.** `SignalEngine` builds the P3S params from
   `P3S_MODE` plus a single `score_gain` override. `P3S_WINDOW_MS`,
   `P3S_SIGMOID_K`, `P3S_W_RET`, `P3S_W_IMB`, `P3S_W_MICRO`, `P3S_EMA_ALPHA`,
   `P3S_CALIB_GAIN`, `P3S_CALIB_BIAS` are parsed but never reach the model; the
   mode preset wins. Change the mode, or `paramsForMode()`, to alter them.
2. **`MIN_SECS_LEFT` differs between `settings.ts` (3) and `.env.example` (5).**
   Whatever is in your `.env` wins.
3. **`p` is quantised to 1/4096 in `direct` mode**, so zone comparisons happen on
   a discrete grid.
4. **Stale asks.** The book is polled at 100 ms while decisions run at 5 ms, so a
   fill can be recorded at an ask that is up to a poll old. Real fills would slip.
5. **A window with no resolved market simply does not trade**; ticks still stream
   with a computed slug and `time_rem`.
6. **`fee = 0` everywhere.** Add the real fee schedule before reading any PnL in
   `data/market_results.csv` or `/api/history` as an edge.

---

## 11. Where the rules are tested

`tests/p3sFlip.test.ts` pins the trigger contract:

| Test | Rule |
|---|---|
| `up spike raises prob` / `down spike lowers prob` | §2 signal reaches the 0.85 / 0.15 zones |
| `sigmoid bounds` | `p ∈ (0, 1)`, finite |
| `alternating sides` | F2, F3, `is_cross` tagging |
| `first can be DN` | F3 — the open may be either side |
| `min secs left` | T0 |
| `never same side twice` | F2 under repeated extremes |

`tests/chainlinkTwapSettle.test.ts` and `tests/historyStore.test.ts` cover §7.
