/** Polymarket RTDS Chainlink TWAP feed for BTC 5m settlement. */

import WebSocket from "ws";

export const RTDS_WS = "wss://ws-live-data.polymarket.com";
export const PING_INTERVAL_SEC = 5.0;
export const RECONNECT_DELAY_SEC = 2.0;
export const TOPIC_TWAP_30 = "crypto_prices_twap_thirty";
export const TOPIC_TWAP_60 = "crypto_prices_twap_sixty";

export function topicForWindow(windowSeconds: number): string {
  if (Math.trunc(windowSeconds) === 60) return TOPIC_TWAP_60;
  return TOPIC_TWAP_30;
}

function normalizeTsMs(ts: number): number {
  if (ts > 0 && ts < 1_000_000_000_000) return ts * 1000;
  return ts;
}

export function parseValue(payload: Record<string, unknown>): number | null {
  const raw = payload.full_accuracy_value;
  if (typeof raw === "string" && raw.trim()) {
    try {
      return Number(BigInt(raw)) / 1e18;
    } catch {
      /* fall through */
    }
  }
  const val = payload.value;
  if (val == null) return null;
  const px = Number(val);
  if (!Number.isFinite(px) || px <= 0) return null;
  return px;
}

export interface TwapTick {
  ts_ms: number;
  price: number;
  received_at_ms: number;
  source: string;
}

export interface TwapSettle {
  winner: string;
  open_px: number;
  close_px: number;
  open_ts_ms: number;
  close_ts_ms: number;
  source: string;
}

export class TwapState {
  price = 0;
  last_ts_ms = 0;
  received_at_ms = 0;
  ptb: number | null = null;
  ptb_tick_ms = 0;
  ptb_window_start = 0;
  ptb_max_late_ms: number;
  market_window_sec: number;
  settle_grace_ms: number;
  recent: [number, number][] = [];
  private readonly recentMax = 2400;

  constructor(opts: {
    ptb_max_late_ms?: number;
    market_window_sec?: number;
    settle_grace_ms?: number;
  } = {}) {
    this.ptb_max_late_ms = opts.ptb_max_late_ms ?? 30_000;
    this.market_window_sec = opts.market_window_sec ?? 300;
    this.settle_grace_ms = opts.settle_grace_ms ?? 60_000;
  }

  ageMs(): number {
    if (this.received_at_ms <= 0) return -1;
    return Date.now() - this.received_at_ms;
  }

  setActiveWindow(windowStart: number): void {
    if (windowStart <= 0) return;
    if (this.ptb_window_start !== windowStart) {
      this.ptb_window_start = windowStart;
      this.ptb = null;
      this.ptb_tick_ms = 0;
    }
    this._tryLockPtb();
  }

  capturePtb(windowStart: number): number | null {
    this.setActiveWindow(windowStart);
    if (this.ptb && this.ptb > 0 && this.ptb_tick_ms >= windowStart * 1000) {
      return this.ptb;
    }
    return null;
  }

  private _firstAtOrAfter(
    targetMs: number,
    maxLateMs: number,
  ): [number, number] | null {
    for (const [tsMs, value] of this.recent) {
      if (tsMs < targetMs) continue;
      if (tsMs - targetMs > maxLateMs) return null;
      return [tsMs, value];
    }
    return null;
  }

  ptbLateMs(windowStart: number): number | null {
    if (this.ptb == null || this.ptb_window_start !== windowStart) return null;
    return Math.max(0, this.ptb_tick_ms - windowStart * 1000);
  }

  ptbFreshForSettle(windowStart: number): boolean {
    const late = this.ptbLateMs(windowStart);
    return late != null && late <= this.ptb_max_late_ms;
  }

  private _tryLockPtb(): void {
    if (this.ptb != null || this.ptb_window_start <= 0) return;
    const openMs = this.ptb_window_start * 1000;
    const hit = this._firstAtOrAfter(openMs, this.ptb_max_late_ms);
    if (!hit) return;
    const [tsMs, value] = hit;
    this.ptb = value;
    this.ptb_tick_ms = tsMs;
    console.info(
      `TWAP PTB locked $${value.toFixed(4)} (tick +${tsMs - openMs}ms from open)`,
    );
  }

  closeForWindow(windowStart: number): [number, number] | null {
    if (windowStart <= 0) return null;
    const endMs = (windowStart + this.market_window_sec) * 1000;
    return this._firstAtOrAfter(endMs, this.settle_grace_ms);
  }

  settleForWindow(windowStart: number): TwapSettle | null {
    const openPx = this.capturePtb(windowStart);
    if (openPx == null || !this.ptbFreshForSettle(windowStart)) return null;
    const close = this.closeForWindow(windowStart);
    if (!close) return null;
    const [closeTs, closePx] = close;
    const winner = closePx >= openPx ? "UP" : "DN";
    return {
      winner,
      open_px: openPx,
      close_px: closePx,
      open_ts_ms: this.ptb_tick_ms,
      close_ts_ms: closeTs,
      source: "rtds_twap",
    };
  }

  pushTick(tsMs: number, value: number): void {
    if (tsMs <= 0 || value <= 0) return;
    this.recent.push([tsMs, value]);
    if (this.recent.length > this.recentMax) this.recent.shift();
    this.price = value;
    this.last_ts_ms = tsMs;
    this.received_at_ms = Date.now();
    if (this.ptb == null && this.ptb_window_start > 0) this._tryLockPtb();
  }
}

export class ChainlinkTwapFeed {
  symbol: string;
  twapWindowSec: number;
  topic: string;
  rtdsWsUrl: string;
  state: TwapState;
  private _source: string;
  private _running = false;
  private _ws: WebSocket | null = null;
  private _pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: {
    symbol?: string;
    twap_window_sec?: number;
    market_window_sec?: number;
    ptb_max_late_ms?: number;
    settle_grace_ms?: number;
    rtds_ws_url?: string;
  } = {}) {
    this.symbol = (opts.symbol || "btc/usd").toLowerCase();
    this.twapWindowSec = Math.trunc(opts.twap_window_sec ?? 30);
    this.topic = topicForWindow(this.twapWindowSec);
    this.rtdsWsUrl = opts.rtds_ws_url || RTDS_WS;
    this.state = new TwapState({
      ptb_max_late_ms: opts.ptb_max_late_ms ?? 30_000,
      market_window_sec: opts.market_window_sec ?? 300,
      settle_grace_ms: opts.settle_grace_ms ?? 60_000,
    });
    this._source = `rtds_twap_${this.twapWindowSec}`;
  }

  getLatest(): TwapTick | null {
    if (this.state.price <= 0) return null;
    return {
      ts_ms: this.state.last_ts_ms || this.state.received_at_ms,
      price: this.state.price,
      received_at_ms: this.state.received_at_ms,
      source: this._source,
    };
  }

  setActiveWindow(windowStart: number): void {
    this.state.setActiveWindow(windowStart);
  }

  priceToBeat(windowStart: number): number | null {
    return this.state.capturePtb(windowStart);
  }

  settleForWindow(windowStart: number): TwapSettle | null {
    const info = this.state.settleForWindow(windowStart);
    if (info) info.source = this._source;
    return info;
  }

  async start(): Promise<void> {
    if (this._running) return;
    this._running = true;
    console.info(
      `Chainlink TWAP feed started topic=${this.topic} symbol=${this.symbol}`,
    );
    void this._runLoop();
  }

  async stop(): Promise<void> {
    this._running = false;
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._ws) {
      this._ws.close();
      this._ws = null;
    }
  }

  private _ingest(text: string): void {
    if (!text || text === "PONG" || text === "pong") return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg !== "object" || msg == null) return;
    const err = msg.message;
    if (typeof err === "string" && err.toLowerCase().includes("topic not found")) {
      console.warn(`RTDS TWAP topic not found yet: ${this.topic}`);
      return;
    }
    const topic = String(msg.topic || "");
    if (topic && topic !== this.topic) return;
    const payload = msg.payload;
    if (typeof payload !== "object" || payload == null) return;
    const p = payload as Record<string, unknown>;
    const sym = String(p.symbol || "").toLowerCase();
    if (sym && sym !== this.symbol) return;
    const value = parseValue(p);
    if (value == null) return;
    let tsRaw = p.timestamp ?? msg.timestamp;
    if (tsRaw == null) return;
    let tsMs: number;
    try {
      tsMs = normalizeTsMs(Number(tsRaw));
    } catch {
      return;
    }
    this.state.pushTick(tsMs, value);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  private async _runLoop(): Promise<void> {
    const filters = JSON.stringify({ symbol: this.symbol });
    const subMsg = JSON.stringify({
      action: "subscribe",
      subscriptions: [
        {
          topic: this.topic,
          type: "update",
          filters,
        },
      ],
    });

    while (this._running) {
      try {
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(this.rtdsWsUrl);
          this._ws = ws;
          ws.on("open", () => {
            ws.send(subMsg);
            console.info(
              `Chainlink TWAP RTDS connected topic=${this.topic} symbol=${this.symbol}`,
            );
            this._pingTimer = setInterval(() => {
              try {
                ws.send("PING");
              } catch {
                /* ignore */
              }
            }, PING_INTERVAL_SEC * 1000);
          });
          ws.on("message", (data) => {
            const text = typeof data === "string" ? data : data.toString("utf8");
            this._ingest(text);
          });
          ws.on("error", (err) => {
            reject(err);
          });
          ws.on("close", () => {
            if (this._pingTimer) {
              clearInterval(this._pingTimer);
              this._pingTimer = null;
            }
            this._ws = null;
            resolve();
          });
        });
      } catch (exc) {
        console.warn(
          `Chainlink TWAP WS error: ${exc} — reconnect in ${RECONNECT_DELAY_SEC}s`,
        );
      }
      if (!this._running) break;
      await this.sleep(RECONNECT_DELAY_SEC * 1000);
    }
  }
}
