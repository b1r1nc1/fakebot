/** Local signal engine: futures P3S + flip trader + TWAP settle. */

import path from "node:path";
import { ChainlinkTwapFeed } from "../data/chainlinkTwap.js";
import { FuturesFeed } from "../data/futuresFeed.js";
import {
  currentWindowStart,
  type MarketInfo,
  PolymarketClient,
  slugForWindow,
} from "../data/polymarket.js";
import { HistoryStore } from "../historyStore.js";
import type { Settings } from "../settings.js";
import { projectRoot } from "../settings.js";
import { FlipTrader } from "./flipTrader.js";
import { P3SFuturesReset, paramsForMode } from "./p3sFutures.js";
import type { SseHub } from "./sseHub.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function savedAtNow(): string {
  const d = new Date();
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export class SignalEngine {
  settings: Settings;
  hub: SseHub;
  private _btcSrc: string;
  private _venue: string;
  twap: ChainlinkTwapFeed;
  feed: FuturesFeed;
  p3s: P3SFuturesReset;
  trader: FlipTrader;
  pm: PolymarketClient;
  history: HistoryStore;

  market: MarketInfo | null = null;
  up_ask: number | null = null;
  dn_ask: number | null = null;
  btc_open: number | null = null;
  settle_open: number | null = null;
  stats: { total: number; wins: number; losses: number; pnl: number } = {
    total: 0,
    wins: 0,
    losses: 0,
    pnl: 0,
  };

  private _running = false;
  private _slugCache = "";
  private _windowEndMs = 0;
  private _loops: Promise<void>[] = [];

  constructor(settings: Settings, hub: SseHub) {
    this.settings = settings;
    this.hub = hub;
    this._btcSrc = (settings.btc_price_source || "bybit").trim().toLowerCase();
    this._venue = (settings.futures_venue || "bybit").trim().toLowerCase();

    this.twap = new ChainlinkTwapFeed({
      symbol: settings.twap_symbol,
      twap_window_sec: settings.twap_window_sec,
      market_window_sec: settings.window_sec,
      ptb_max_late_ms: settings.twap_ptb_max_late_ms,
      settle_grace_ms: settings.twap_settle_grace_ms,
      rtds_ws_url: settings.twap_ws_url || settings.chainlink_ws_url,
    });

    this.feed = new FuturesFeed(
      this._venue === "binance"
        ? settings.binance_ws_url || settings.futures_ws_url
        : settings.bybit_ws_url || settings.futures_ws_url,
      {
        symbol: settings.bybit_symbol,
        historyWindowMs: settings.futures_history_ms,
        dualFeed: settings.dual_feed,
        venue: this._venue,
        okxInstId: settings.okx_inst_id,
        okxWsUrl: settings.okx_ws_url,
        binanceWsUrl: settings.binance_ws_url,
        binanceSymbol: settings.binance_symbol,
      },
    );

    const mode = (settings.p3s_mode || "direct").trim().toLowerCase();
    const overrides: { score_gain?: number } = {};
    if (settings.p3s_score_gain && settings.p3s_score_gain > 0) {
      overrides.score_gain = Number(settings.p3s_score_gain);
    }
    this.p3s = new P3SFuturesReset(this.feed, paramsForMode(mode, overrides));

    this.trader = new FlipTrader({
      open_up: settings.p3s_open_up,
      open_dn: settings.p3s_open_dn,
      clip_shares: settings.clip_shares,
      cooldown_ms: settings.cooldown_ms,
      min_secs_left: settings.min_secs_left,
      min_ask: settings.min_ask,
      max_ask: settings.max_ask,
      max_shares_per_side: settings.max_shares_per_side,
      max_notional_usd: settings.max_notional_usd,
    });

    this.pm = new PolymarketClient(settings.gamma_base_url, settings.clob_http_url);
    const histPath = path.isAbsolute(settings.history_path)
      ? settings.history_path
      : path.join(projectRoot(), settings.history_path);
    this.history = new HistoryStore(histPath);

    const snap = this.history.snapshot();
    const summ = snap.summary || {};
    this.stats.total = Number(summ.total || 0);
    this.stats.wins = Number(summ.wins || 0);
    this.stats.pnl = Number(summ.pnl || 0);
    this.stats.losses = Math.max(0, this.stats.total - this.stats.wins);
  }

  async start(): Promise<void> {
    if (this._running) return;
    this._running = true;
    await this.twap.start();
    await this.feed.start();
    this._loops = [
      this._marketLoop(),
      this._bookLoop(),
      this._sampleLoop(),
    ];
    for (const slug of this.history.unresolvedSlugs()) {
      try {
        const ws = Number(String(slug).split("-").pop());
        if (!Number.isFinite(ws)) continue;
        void this._settleRetryLater({
          slug,
          window_start_ts: ws,
          end_ts_ms: (ws + 300) * 1000,
          settle_open: null,
        });
      } catch {
        continue;
      }
    }
    console.info(
      `SignalEngine started btc=${this._btcSrc} venue=${this._venue} settle=chainlink_twap_${this.settings.twap_window_sec}s ` +
        `p3s_mode=${this.p3s.params.mode} k=${this.p3s.params.sigmoid_k.toFixed(2)} ema=${this.p3s.params.ema_alpha.toFixed(2)} ` +
        `sample_ms=${this.settings.tick_interval_ms} unresolved=${this.history.unresolvedSlugs().length}`,
    );
  }

  async stop(): Promise<void> {
    this._running = false;
    await this.feed.stop();
    await this.twap.stop();
    await this.pm.close();
  }

  private async _marketLoop(): Promise<void> {
    while (this._running) {
      try {
        await this._ensureMarket();
      } catch (exc) {
        console.warn("market loop:", exc);
      }
      await sleep(500);
    }
  }

  private async _ensureMarket(): Promise<void> {
    const s = this.settings;
    const ws = currentWindowStart(null, s.window_sec);
    const slug = slugForWindow(s.coin_slug_prefix, ws);
    this._slugCache = slug;
    this._windowEndMs = (ws + s.window_sec) * 1000;
    if (this.market && this.market.slug === slug) return;
    if (this.market && this.market.slug !== slug) {
      const old = this.market;
      const oldPos = this.trader.position.toDict();
      const oldBuys = [...this.trader.buys];
      const oldSettleOpen = this.settle_open;
      void this._settleCaptured(old, oldPos, oldBuys, oldSettleOpen);
    }

    const m = await this.pm.resolveCurrent(s.coin_slug_prefix, s.window_sec);
    if (!m) {
      console.warn(`no market for ${slug}`);
      return;
    }
    this.market = m;
    this._slugCache = m.slug;
    this._windowEndMs = m.end_ts_ms;
    this.trader.resetWindow();
    this.p3s.reset();
    this.btc_open = null;
    this.settle_open = null;
    this.up_ask = null;
    this.dn_ask = null;

    this.twap.setActiveWindow(m.window_start_ts);
    const gammaPtb = await this.pm.fetchPriceToBeat(m.slug);
    const twapPtb = this.twap.priceToBeat(m.window_start_ts);
    if (gammaPtb && gammaPtb > 0) this.settle_open = gammaPtb;
    else if (twapPtb && twapPtb > 0) this.settle_open = twapPtb;

    if (["chainlink", "twap", "chainlink_twap"].includes(this._btcSrc)) {
      if (this.settle_open && this.settle_open > 0) {
        this.btc_open = Math.round(this.settle_open * 10) / 10;
      } else {
        const tick = this.twap.getLatest();
        if (tick) this.btc_open = Math.round(tick.price * 10) / 10;
      }
    } else {
      const fut = this.feed.getLatest();
      if (fut) this.btc_open = Math.round(fut.price * 10) / 10;
    }

    await this.hub.publish("new_slug", { type: "new_slug", slug: m.slug });
    await this.hub.publish("position", {
      position: this.trader.position.toDict(),
    });
    console.info(
      `window ${m.slug} btc_open=${this.btc_open} settle_open=${
        this.settle_open != null ? this.settle_open.toFixed(2) : null
      } (chart=${this._btcSrc} settle=twap_${this.settings.twap_window_sec}s)`,
    );
  }

  private async _resolveWinner(args: {
    slug: string;
    window_start_ts: number;
    end_ts_ms: number;
    settle_open: number | null;
    max_wait_ms?: number | null;
    quiet?: boolean;
  }): Promise<[string | null, string, number | null]> {
    void args.end_ts_ms;
    let ptb = args.settle_open;
    this.twap.setActiveWindow(args.window_start_ts);

    let maxWaitS: number;
    if (args.max_wait_ms == null) {
      maxWaitS = Math.max(30, Number(this.settings.twap_settle_max_wait_ms) / 1000);
    } else {
      maxWaitS = Math.max(0, Number(args.max_wait_ms) / 1000);
    }
    const deadline = Date.now() + maxWaitS * 1000;
    let attempt = 0;
    while (true) {
      const twap = this.twap.settleForWindow(args.window_start_ts);
      if (twap) return [twap.winner, twap.source, twap.open_px];

      const meta = await this.pm.fetchSettlementMeta(args.slug);
      if (meta) {
        const metaPtb = meta.price_to_beat;
        if (typeof metaPtb === "number" && metaPtb > 0) ptb = metaPtb;
        const w = meta.winner;
        if (w === "UP" || w === "DN") return [String(w), "gamma_twap", ptb];
      }

      const win = await this.pm.fetchWinner(args.slug);
      if (win === "UP" || win === "DN") {
        if (ptb == null || ptb <= 0) {
          ptb = this.twap.priceToBeat(args.window_start_ts);
        }
        return [win, "gamma_outcome", ptb];
      }

      if (Date.now() >= deadline) break;
      attempt += 1;
      await sleep(attempt < 90 ? 1000 : 2000);
    }

    if (ptb == null || ptb <= 0) ptb = await this.pm.fetchPriceToBeat(args.slug);
    if (ptb == null || ptb <= 0) {
      const fresh = this.twap.priceToBeat(args.window_start_ts);
      if (fresh && this.twap.state.ptbFreshForSettle(args.window_start_ts)) ptb = fresh;
    }
    if (!args.quiet) {
      console.warn(
        `settle unresolved slug=${args.slug} ptb=${ptb} twap_age_ms=${this.twap.state.ageMs()} ` +
          `ptb_fresh=${this.twap.state.ptbFreshForSettle(args.window_start_ts)} waited=${maxWaitS.toFixed(0)}s`,
      );
    }
    return [null, "unresolved", ptb];
  }

  private async _settleCaptured(
    market: MarketInfo,
    position: Record<string, number>,
    buys: Record<string, unknown>[],
    settleOpen: number | null,
  ): Promise<void> {
    const slug = market.slug;
    const [win, src, ptb] = await this._resolveWinner({
      slug,
      window_start_ts: market.window_start_ts,
      end_ts_ms: market.end_ts_ms,
      settle_open: settleOpen,
    });
    console.info(
      `settle ${slug} winner=${win} src=${src} settle_open=${
        ptb != null ? ptb.toFixed(2) : null
      }`,
    );
    const item = this.history.appendWindow({
      slug,
      win_dir: win,
      position,
      buys,
      saved_at: savedAtNow(),
    });
    const pnl = Number(item.total_pnl || 0);
    this.stats.total += 1;
    if (item.result === "WIN" || item.result === "赢") this.stats.wins += 1;
    else if (item.result === "LOSS" || item.result === "输") this.stats.losses += 1;
    this.stats.pnl += pnl;
    await this.hub.publish("slug_result", {
      type: "slug_result",
      ts: Date.now(),
      slug,
      result: item.result || "FLAT",
      pnl,
      cost: Number(position.up_cost || 0) + Number(position.dn_cost || 0),
      fee: 0,
      buys,
      win_dir: win === "DN" ? "DN" : win || "",
      settle_src: src,
    });
    await this.hub.publish("stats", { ...this.stats });

    if (win == null) {
      void this._settleRetryLater({
        slug,
        window_start_ts: market.window_start_ts,
        end_ts_ms: market.end_ts_ms,
        settle_open: settleOpen ?? ptb,
      });
    }
  }

  private async _settleRetryLater(args: {
    slug: string;
    window_start_ts: number;
    end_ts_ms: number;
    settle_open: number | null;
  }): Promise<void> {
    const extraWaitS = Math.max(
      60,
      Number(this.settings.twap_settle_max_wait_ms) / 1000,
    );
    const deadline = Date.now() + extraWaitS * 1000;
    while (this._running && Date.now() < deadline) {
      await sleep(5000);
      const [win, src] = await this._resolveWinner({
        slug: args.slug,
        window_start_ts: args.window_start_ts,
        end_ts_ms: args.end_ts_ms,
        settle_open: args.settle_open,
        max_wait_ms: 0,
        quiet: true,
      });
      if (win !== "UP" && win !== "DN") continue;
      const item = this.history.updateWindowWinner(args.slug, win);
      if (!item) return;
      const pnl = Number(item.total_pnl || 0);
      if (item.result === "WIN") this.stats.wins += 1;
      else if (item.result === "LOSS") this.stats.losses += 1;
      this.stats.pnl += pnl;
      console.info(
        `settle-retry ${args.slug} winner=${win} src=${src} pnl=${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}`,
      );
      await this.hub.publish("slug_result", {
        type: "slug_result",
        ts: Date.now(),
        slug: args.slug,
        result: item.result || "FLAT",
        pnl,
        cost: Number(item.total_cost || 0),
        fee: 0,
        buys: item.trades || [],
        win_dir: win,
        settle_src: src,
        late: true,
      });
      await this.hub.publish("stats", { ...this.stats });
      return;
    }
    console.warn(`settle-retry gave up slug=${args.slug}`);
  }

  private async _bookLoop(): Promise<void> {
    while (this._running) {
      try {
        if (this.market) {
          const books = await this.pm.bestAsks(this.market);
          if (books.up_ask != null && books.up_ask > 0) this.up_ask = books.up_ask;
          if (books.down_ask != null && books.down_ask > 0) {
            this.dn_ask = books.down_ask;
          }
        }
      } catch (exc) {
        console.debug("book poll:", exc);
      }
      await sleep(Math.max(50, this.settings.book_poll_ms));
    }
  }

  private async _sampleLoop(): Promise<void> {
    const interval = Math.max(4, this.settings.tick_interval_ms);
    const futQ = this.feed.tradeQueue();
    while (this._running) {
      try {
        const got = await futQ.get(interval);
        if (got !== "timeout") {
          while (futQ.getNowait()) {
            /* drain */
          }
        }
        if (this.feed.getLatest() == null && this._btcDisplay()[0] == null) continue;
        await this._emit(Date.now());
      } catch (exc) {
        console.warn("sample loop:", exc);
      }
    }
  }

  private _btcDisplay(): [number | null, string] {
    if (["chainlink", "twap", "chainlink_twap"].includes(this._btcSrc)) {
      const tick = this.twap.getLatest();
      if (tick && tick.price > 0) {
        const age = this.twap.state.ageMs();
        if (age < 0 || age < 60_000) return [tick.price, tick.source];
      }
      const fut = this.feed.getLatest();
      if (fut) return [fut.price, fut.source];
      if (tick && tick.price > 0) return [tick.price, tick.source];
      return [null, "none"];
    }
    const fut = this.feed.getLatest();
    if (fut) return [fut.price, fut.source || "bybit"];
    return [null, "none"];
  }

  private async _emit(nowMs: number): Promise<void> {
    const res = this.p3s.compute(nowMs);
    if (!res) return;
    const p = res.p;
    const [price, src] = this._btcDisplay();
    if (price == null) return;
    const btc = Math.round(price * 10) / 10;

    if (this.market) {
      this.twap.setActiveWindow(this.market.window_start_ts);
      const twapPtb = this.twap.priceToBeat(this.market.window_start_ts);
      if (twapPtb && twapPtb > 0) {
        if (
          this.settle_open == null ||
          Math.abs(this.settle_open - twapPtb) >= 0.05
        ) {
          this.settle_open = twapPtb;
        }
      }
    }

    if (
      ["chainlink", "twap", "chainlink_twap"].includes(this._btcSrc) &&
      this.market
    ) {
      if (this.settle_open && this.settle_open > 0) {
        const ptbR = Math.round(this.settle_open * 10) / 10;
        if (this.btc_open == null) this.btc_open = ptbR;
        else if (Math.abs(this.btc_open - ptbR) >= 0.05) {
          console.info(`TWAP PTB upgrade open $${this.btc_open} → $${ptbR}`);
          this.btc_open = ptbR;
        }
      } else if (this.btc_open == null) {
        this.btc_open = btc;
      }
    } else if (this.btc_open == null) {
      this.btc_open = btc;
    }

    let slug = this._slugCache;
    let timeRem: number;
    if (this.market) {
      slug = this.market.slug;
      timeRem = Math.max(0, (this.market.end_ts_ms - nowMs) / 1000);
    } else if (this._windowEndMs > 0) {
      timeRem = Math.max(0, (this._windowEndMs - nowMs) / 1000);
    } else {
      const ws = currentWindowStart(null, this.settings.window_sec);
      slug = slugForWindow(this.settings.coin_slug_prefix, ws);
      timeRem = this.settings.window_sec - (Math.trunc(Date.now() / 1000) - ws);
    }

    const tick: Record<string, unknown> = {
      type: "tick",
      ts: nowMs,
      slug,
      time_rem: timeRem,
      up_ask: this.up_ask,
      dn_ask: this.dn_ask,
      btc_price: btc,
      btc_open: this.btc_open,
      yuce_prob: p,
      prob_raw: res.p_raw,
      pred_up: p,
      pred_dn: 1.0 - p,
      prob_dir_3s_futures_reset: p,
      prob_dir_3s_spot_reset: res.zero_spot ? 0.0 : res.p_raw,
      prob_dir_30s: 0.5,
      p3s_source: this.settings.p3s_source,
      ret_3s: res.ret_3s,
      z_ret: res.z_ret,
      imb: res.imb,
      feed_src: src,
      trend_dir: p >= 0.6 ? "UP" : p <= 0.4 ? "DN" : "",
      trend_bought:
        p >= 0.6
          ? this.trader.position.up_shares
          : p <= 0.4
            ? this.trader.position.dn_shares
            : 0,
    };
    await this.hub.publish("tick", tick);

    const intent = this.trader.decide({
      p,
      up_ask: this.up_ask,
      dn_ask: this.dn_ask,
      time_rem: timeRem,
      now_ms: nowMs,
    });
    if (intent) {
      const buy = this.trader.applyBuy(intent, nowMs);
      await this.hub.publish("buy", buy);
      await this.hub.publish("position", {
        position: this.trader.position.toDict(),
      });
      console.info(
        `BUY ${buy.dir} ${Number(buy.shares).toFixed(1)} @ ${Number(buy.ask).toFixed(2)} ` +
          `p=${p.toFixed(3)} raw=${res.p_raw.toFixed(3)} cross=${buy.is_cross}`,
      );
    }
  }
}
