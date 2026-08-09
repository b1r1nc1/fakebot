/** BTC trade tape for P3S — Bybit linear or OKX swap (plus optional Binance merge). */

import WebSocket from "ws";

export const BYBIT_WS_LINEAR = "wss://stream.bybit.com/v5/public/linear";
export const BYBIT_REST_TICKER =
  "https://api.bybit.com/v5/market/tickers?category=linear&symbol=BTCUSDT";
export const OKX_WS_PUBLIC = "wss://ws.okx.com:8443/ws/v5/public";
export const OKX_REST_TICKER = "https://www.okx.com/api/v5/market/ticker";
export const BINANCE_FUT_WS = "wss://fstream.binance.com/ws/btcusdt@aggTrade";
export const BINANCE_FUT_REST =
  "https://fapi.binance.com/fapi/v1/ticker/price?symbol=BTCUSDT";
export const BINANCE_SPOT_REST =
  "https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT";

export function binanceAggTradeWs(symbol: string): string {
  const s = (symbol || "BTCUSDT").toLowerCase();
  return `wss://fstream.binance.com/ws/${s}@aggTrade`;
}

export interface FutTrade {
  ts_ms: number;
  price: number;
  qty: number;
  is_buyer_maker: boolean;
  source: string;
}

type Waiter = { resolve: (t: FutTrade) => void; reject: (e: Error) => void };

export class TradeQueue {
  private buf: FutTrade[] = [];
  private waiters: Waiter[] = [];
  constructor(readonly maxSize = 20_000) {}

  putNowait(t: FutTrade): void {
    if (this.waiters.length) {
      this.waiters.shift()!.resolve(t);
      return;
    }
    if (this.buf.length >= this.maxSize) this.buf.shift();
    this.buf.push(t);
  }

  getNowait(): FutTrade | undefined {
    return this.buf.shift();
  }

  async get(timeoutMs: number): Promise<FutTrade | "timeout"> {
    if (this.buf.length) return this.buf.shift()!;
    return new Promise((resolve) => {
      const w: Waiter = {
        resolve: (t) => {
          clearTimeout(timer);
          resolve(t);
        },
        reject: () => undefined,
      };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve("timeout");
      }, timeoutMs);
      this.waiters.push(w);
    });
  }
}

export interface FuturesFeedOpts {
  wsUrl?: string;
  symbol?: string;
  historyWindowMs?: number;
  quietFailoverSec?: number;
  dualFeed?: boolean;
  queueMax?: number;
  venue?: string;
  okxInstId?: string;
  okxWsUrl?: string;
  binanceWsUrl?: string;
  binanceSymbol?: string;
}

export class FuturesFeed {
  venue: string;
  wsUrl: string;
  symbol: string;
  okxInstId: string;
  okxWsUrl: string;
  binanceWsUrl: string;
  binanceSymbol: string;
  historyWindowMs: number;
  quietFailoverSec: number;
  dualFeed: boolean;
  private _primary: string;
  private _trades: FutTrade[] = [];
  private _latest: FutTrade | null = null;
  private _latestPrimary: FutTrade | null = null;
  private _recvMs = 0;
  private _running = false;
  private _abort: AbortController | null = null;
  private _queue: TradeQueue;
  connected = false;
  source = "none";

  constructor(wsUrl = BYBIT_WS_LINEAR, opts: FuturesFeedOpts = {}) {
    this.venue = (opts.venue || "bybit").trim().toLowerCase();
    this.symbol = (opts.symbol || "BTCUSDT").toUpperCase();
    this.okxInstId = opts.okxInstId || "BTC-USDT-SWAP";
    this.okxWsUrl = opts.okxWsUrl || OKX_WS_PUBLIC;
    this.binanceSymbol = (opts.binanceSymbol || "BTCUSDT").toUpperCase();
    this.binanceWsUrl =
      opts.binanceWsUrl ||
      binanceAggTradeWs(this.binanceSymbol) ||
      BINANCE_FUT_WS;
    if (this.venue === "binance") {
      this.wsUrl = opts.binanceWsUrl || wsUrl || this.binanceWsUrl;
      this._primary = "binance";
    } else if (this.venue === "okx") {
      this.wsUrl = wsUrl || OKX_WS_PUBLIC;
      this._primary = "okx";
    } else {
      this.wsUrl = wsUrl || BYBIT_WS_LINEAR;
      this._primary = "bybit";
    }
    this.historyWindowMs = opts.historyWindowMs ?? 180_000;
    this.quietFailoverSec = opts.quietFailoverSec ?? 12;
    this.dualFeed = Boolean(opts.dualFeed) && this.venue === "bybit";
    this._queue = new TradeQueue(opts.queueMax ?? 20_000);
  }

  get trades(): FutTrade[] {
    return this._trades;
  }

  getLatest(): FutTrade | null {
    if (this._latestPrimary) {
      const age = Date.now() - this._latestPrimary.ts_ms;
      if (age < 1500) return this._latestPrimary;
    }
    return this._latest;
  }

  getAgeMs(): number {
    const latest = this.getLatest();
    if (!latest || this._recvMs <= 0) return 999_999;
    return Date.now() - this._recvMs;
  }

  priceAtOrBefore(targetMs: number): number | null {
    const trades = this._trades;
    if (!trades.length) return null;
    let lo = 0;
    let hi = trades.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (trades[mid]!.ts_ms <= targetMs) lo = mid + 1;
      else hi = mid - 1;
    }
    let idx = hi;
    if (idx < 0) return null;
    let bestAny: number | null = null;
    let bestPrimary: number | null = null;
    for (let i = idx; i > Math.max(-1, idx - 40); i--) {
      const t = trades[i]!;
      if (t.ts_ms > targetMs) continue;
      if (bestAny == null) bestAny = t.price;
      if (t.source === this._primary) {
        bestPrimary = t.price;
        break;
      }
    }
    return bestPrimary ?? bestAny;
  }

  oldestPrice(): number | null {
    return this._trades.length ? this._trades[0]!.price : null;
  }

  private indexAtOrAfter(startMs: number): number {
    const trades = this._trades;
    let lo = 0;
    let hi = trades.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (trades[mid]!.ts_ms < startMs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  *iterSince(startMs: number): Generator<FutTrade> {
    const trades = this._trades;
    if (!trades.length) return;
    for (let i = this.indexAtOrAfter(startMs); i < trades.length; i++) {
      yield trades[i]!;
    }
  }

  tradeQueue(): TradeQueue {
    return this._queue;
  }

  /** Test/helper: inject a trade without WS. */
  onTrade(trade: FutTrade): void {
    this._onTrade(trade);
  }

  private _onTrade(trade: FutTrade): void {
    this._latest = trade;
    if (trade.source === this._primary) this._latestPrimary = trade;
    this._recvMs = Date.now();
    const last = this._trades[this._trades.length - 1];
    if (!(last && trade.ts_ms < last.ts_ms - 5)) {
      this._trades.push(trade);
      const cutoff = trade.ts_ms - this.historyWindowMs;
      while (this._trades.length && this._trades[0]!.ts_ms < cutoff) {
        this._trades.shift();
      }
    }
    this._queue.putNowait(trade);
  }

  async start(): Promise<void> {
    if (this._running) return;
    this._running = true;
    this._abort = new AbortController();
    if (this.venue === "binance") {
      void this._binanceFutLoop();
    } else if (this.venue === "okx") {
      void this._okxLoop();
    } else {
      void this._bybitLoop();
      if (this.dualFeed) void this._binanceFutLoop();
    }
    void this._restLoop();
  }

  async stop(): Promise<void> {
    this._running = false;
    this._abort?.abort();
    this._abort = null;
    this.connected = false;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  private async _bybitLoop(): Promise<void> {
    while (this._running) {
      try {
        await this._bybitOnce();
      } catch (exc) {
        this.connected = false;
        console.warn("Bybit WS error:", exc, "— retry 1s");
        await this.sleep(1000);
      }
    }
  }

  private async _okxLoop(): Promise<void> {
    while (this._running) {
      try {
        await this._okxOnce();
      } catch (exc) {
        this.connected = false;
        console.warn("OKX WS error:", exc, "— retry 1s");
        await this.sleep(1000);
      }
    }
  }

  private async _binanceFutLoop(): Promise<void> {
    while (this._running) {
      try {
        await this._binanceFutOnce();
      } catch (exc) {
        console.warn("Binance fut WS error:", exc, "— retry 2s");
        await this.sleep(2000);
      }
    }
  }

  private wsRecv(
    ws: WebSocket,
    timeoutMs: number,
  ): Promise<WebSocket.RawData | "timeout" | "close"> {
    return new Promise((resolve) => {
      const onMsg = (data: WebSocket.RawData) => {
        cleanup();
        resolve(data);
      };
      const onClose = () => {
        cleanup();
        resolve("close");
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve("timeout");
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        ws.off("message", onMsg);
        ws.off("close", onClose);
      };
      ws.on("message", onMsg);
      ws.on("close", onClose);
    });
  }

  private connectWs(url: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const onOpen = () => {
        cleanup();
        resolve(ws);
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        ws.off("open", onOpen);
        ws.off("error", onErr);
      };
      ws.on("open", onOpen);
      ws.on("error", onErr);
    });
  }

  private async _bybitOnce(): Promise<void> {
    const topic = `publicTrade.${this.symbol}`;
    const ws = await this.connectWs(this.wsUrl);
    ws.send(JSON.stringify({ op: "subscribe", args: [topic] }));
    this.connected = true;
    this.source = "bybit";
    console.info(`Bybit trade WS connected ${this.wsUrl} ${topic}`);
    const timeoutMs = this.quietFailoverSec * 1000;
    while (this._running) {
      const raw = await this.wsRecv(ws, timeoutMs);
      if (raw === "timeout") {
        console.warn(`No Bybit trades for ${this.quietFailoverSec}s`);
        this.connected = false;
        ws.close();
        return;
      }
      if (raw === "close") {
        this.connected = false;
        return;
      }
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      if (!text || text === "pong") continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text);
      } catch {
        continue;
      }
      if ((msg.op === "subscribe" || msg.success === true) && !("topic" in msg)) continue;
      if ((msg.topic || "") !== topic) continue;
      for (const tr of (msg.data as Record<string, unknown>[]) || []) {
        try {
          const px = Number(tr.p);
          const qty = Number(tr.v || 0);
          const ts = Number(tr.T || msg.ts || Date.now());
          const side = String(tr.S || "").toLowerCase();
          const ibm = side === "sell";
          if (!Number.isFinite(px) || px <= 0) continue;
          this._onTrade({
            ts_ms: ts,
            price: px,
            qty,
            is_buyer_maker: ibm,
            source: "bybit",
          });
        } catch {
          continue;
        }
      }
    }
    ws.close();
  }

  private async _okxOnce(): Promise<void> {
    const sub = {
      op: "subscribe",
      args: [{ channel: "trades", instId: this.okxInstId }],
    };
    const ws = await this.connectWs(this.okxWsUrl);
    ws.send(JSON.stringify(sub));
    this.connected = true;
    this.source = "okx";
    console.info(`OKX trade WS connected ${this.okxWsUrl} inst=${this.okxInstId}`);
    const timeoutMs = this.quietFailoverSec * 1000;
    while (this._running) {
      const raw = await this.wsRecv(ws, timeoutMs);
      if (raw === "timeout") {
        console.warn(`No OKX trades for ${this.quietFailoverSec}s`);
        this.connected = false;
        ws.close();
        return;
      }
      if (raw === "close") {
        this.connected = false;
        return;
      }
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      if (!text || text === "pong") continue;
      if (text === "ping") {
        ws.send("pong");
        continue;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text);
      } catch {
        continue;
      }
      if (msg.event === "subscribe" || msg.event === "error") {
        if (msg.event === "error") console.warn("OKX WS event error:", msg);
        continue;
      }
      const arg = (msg.arg as Record<string, string>) || {};
      if (arg.channel !== "trades") continue;
      if (arg.instId && arg.instId !== this.okxInstId) continue;
      for (const tr of (msg.data as Record<string, unknown>[]) || []) {
        try {
          const px = Number(tr.px);
          const qty = Number(tr.sz || 0);
          const ts = Number(tr.ts || Date.now());
          const side = String(tr.side || "").toLowerCase();
          const ibm = side === "sell";
          if (!Number.isFinite(px) || px <= 0) continue;
          this._onTrade({
            ts_ms: ts,
            price: px,
            qty,
            is_buyer_maker: ibm,
            source: "okx",
          });
        } catch {
          continue;
        }
      }
    }
    ws.close();
  }

  private async _binanceFutOnce(): Promise<void> {
    const url =
      this.venue === "binance"
        ? this.wsUrl || this.binanceWsUrl
        : this.binanceWsUrl || BINANCE_FUT_WS;
    const ws = await this.connectWs(url);
    this.connected = true;
    this.source = "binance";
    console.info(`Binance futures aggTrade WS connected ${url}`);
    const timeoutMs = this.quietFailoverSec * 1000;
    while (this._running) {
      const raw = await this.wsRecv(ws, timeoutMs);
      if (raw === "timeout") {
        console.warn(`No Binance trades for ${this.quietFailoverSec}s`);
        this.connected = false;
        ws.close();
        return;
      }
      if (raw === "close") {
        this.connected = false;
        return;
      }
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text);
      } catch {
        continue;
      }
      try {
        const ts = Number(msg.T || msg.E || Date.now());
        const px = Number(msg.p);
        const qty = Number(msg.q || 0);
        const ibm = Boolean(msg.m);
        if (!Number.isFinite(px) || px <= 0) continue;
        this._onTrade({
          ts_ms: ts,
          price: px,
          qty,
          is_buyer_maker: ibm,
          source: "binance",
        });
      } catch {
        continue;
      }
    }
    ws.close();
  }

  private async _restLoop(): Promise<void> {
    while (this._running) {
      try {
        if (this.getAgeMs() < 2000) {
          await this.sleep(500);
          continue;
        }
        const px = await this._restPrice();
        if (px == null) {
          await this.sleep(1000);
          continue;
        }
        this.source = "rest";
        this._onTrade({
          ts_ms: Date.now(),
          price: px,
          qty: 0,
          is_buyer_maker: true,
          source: "rest",
        });
        this.connected = true;
      } catch (exc) {
        console.debug("REST ticker:", exc);
      }
      await this.sleep(250);
    }
  }

  private async _restPrice(): Promise<number | null> {
    try {
      if (this.venue === "binance") {
        const sym = encodeURIComponent(this.binanceSymbol || "BTCUSDT");
        const resp = await fetch(
          `https://fapi.binance.com/fapi/v1/ticker/price?symbol=${sym}`,
        );
        if (resp.ok) {
          const j = (await resp.json()) as { price: string };
          return Number(j.price);
        }
        return null;
      }
      if (this.venue === "okx") {
        const url = `${OKX_REST_TICKER}?instId=${encodeURIComponent(this.okxInstId)}`;
        const resp = await fetch(url);
        if (resp.ok) {
          const j = (await resp.json()) as { data?: { last: string }[] };
          const rows = j.data || [];
          if (rows.length) return Number(rows[0]!.last);
        }
        return null;
      }
      const resp = await fetch(BYBIT_REST_TICKER);
      if (resp.ok) {
        const j = (await resp.json()) as {
          result?: { list?: { lastPrice: string }[] };
        };
        const rows = j.result?.list || [];
        if (rows.length) return Number(rows[0]!.lastPrice);
      }
    } catch {
      /* fall through */
    }
    try {
      const resp = await fetch(BINANCE_FUT_REST);
      if (resp.ok) {
        const j = (await resp.json()) as { price: string };
        return Number(j.price);
      }
    } catch {
      /* ignore */
    }
    try {
      const resp = await fetch(BINANCE_SPOT_REST);
      if (resp.ok) {
        const j = (await resp.json()) as { price: string };
        return Number(j.price);
      }
    } catch {
      /* ignore */
    }
    return null;
  }
}
