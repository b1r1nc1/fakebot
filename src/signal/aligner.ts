/** Online aligner: follow upstream ticks/buys for chart + activity match. */

export type HisTickHandler = () => void | Promise<void>;
export type HisBuyHandler = (d: Record<string, unknown>) => void | Promise<void>;

export class UpstreamAligner {
  url: string;
  maxPairs: number;
  refitEvery: number;
  onHisTick: HisTickHandler | null;
  onHisBuy: HisBuyHandler | null;
  his_p: number | null = null;
  his_fut: number | null = null;
  his_spot: number | null = null;
  his_p30: number | null = null;
  his_btc: number | null = null;
  his_source: string | null = null;
  his_ts = 0;
  his_tick_ts_ms: number | null = null;
  gain = 1;
  bias = 0;
  corr = 0;
  private _pairs: [number, number][] = [];
  private _sinceFit = 0;
  private _running = false;
  private _abort: AbortController | null = null;
  tickListeners: Array<() => void> = [];

  constructor(
    url: string,
    opts: {
      maxPairs?: number;
      refitEvery?: number;
      onHisTick?: HisTickHandler | null;
      onHisBuy?: HisBuyHandler | null;
    } = {},
  ) {
    this.url = url;
    this.maxPairs = opts.maxPairs ?? 2000;
    this.refitEvery = opts.refitEvery ?? 120;
    this.onHisTick = opts.onHisTick ?? null;
    this.onHisBuy = opts.onHisBuy ?? null;
  }

  fresh(maxAge = 1.5): boolean {
    return this.his_p != null && Date.now() / 1000 - this.his_ts <= maxAge;
  }

  async start(): Promise<void> {
    if (this._running) return;
    this._running = true;
    this._abort = new AbortController();
    void this._run();
  }

  async stop(): Promise<void> {
    this._running = false;
    this._abort?.abort();
    this._abort = null;
  }

  noteOurs(pOurs: number): void {
    if (this.his_p == null || Date.now() / 1000 - this.his_ts > 2) return;
    this._pairs.push([pOurs, this.his_p]);
    if (this._pairs.length > this.maxPairs) this._pairs.shift();
    this._sinceFit += 1;
    if (this._sinceFit >= this.refitEvery && this._pairs.length >= 60) {
      this._sinceFit = 0;
      this._refit();
    }
  }

  mapLocal(pOurs: number): number {
    return Math.min(Math.max(this.gain * pOurs + this.bias, 1e-6), 1 - 1e-6);
  }

  blend(pLocalSmooth: number, towardHis = 0.85): number {
    const mapped = this.mapLocal(pLocalSmooth);
    if (!this.fresh(1.5)) return mapped;
    const w = Math.max(0, Math.min(1, towardHis));
    return Math.min(
      Math.max((1 - w) * mapped + w * Number(this.his_p), 1e-6),
      1 - 1e-6,
    );
  }

  private _refit(): void {
    const xs = this._pairs.map(([o]) => o);
    const ys = this._pairs.map(([, h]) => h);
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    const varx = xs.reduce((s, x) => s + (x - mx) ** 2, 0) / n;
    if (varx < 1e-8) return;
    const cov =
      this._pairs.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0) / n;
    const vary = ys.reduce((s, y) => s + (y - my) ** 2, 0) / n;
    const corr = vary > 1e-12 ? cov / Math.sqrt(varx * vary) : 0;
    if (corr < 0.25) return;
    const a = Math.max(0.25, Math.min(1.4, cov / varx));
    const b = Math.max(-0.25, Math.min(0.25, my - a * mx));
    this.gain = a;
    this.bias = b;
    this.corr = corr;
    console.info(
      `P3S align refit gain=${a.toFixed(3)} bias=${b.toFixed(3)} corr=${corr.toFixed(3)} n=${n}`,
    );
  }

  private async _handleEvent(name: string, raw: string): Promise<void> {
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(raw);
    } catch {
      return;
    }
    const typ = name && name !== "message" ? name : String(d.type || "");
    if (typ === "tick") {
      if (d.prob_dir_3s_futures_reset != null) {
        this.his_fut = Number(d.prob_dir_3s_futures_reset);
      }
      if (d.prob_dir_3s_spot_reset != null) {
        this.his_spot = Number(d.prob_dir_3s_spot_reset);
      }
      if (d.yuce_prob != null) this.his_p = Number(d.yuce_prob);
      else if (this.his_fut != null) this.his_p = this.his_fut;
      if (d.prob_dir_30s != null) this.his_p30 = Number(d.prob_dir_30s);
      if (d.btc_price != null) this.his_btc = Number(d.btc_price);
      if (d.p3s_source != null) this.his_source = String(d.p3s_source);
      if (d.ts != null) {
        try {
          this.his_tick_ts_ms = Number(d.ts);
        } catch {
          /* ignore */
        }
      }
      this.his_ts = Date.now() / 1000;
      for (const fn of this.tickListeners) fn();
      if (this.onHisTick) await this.onHisTick();
    } else if (typ === "buy" && this.onHisBuy) {
      await this.onHisBuy(d);
    }
  }

  private async _run(): Promise<void> {
    while (this._running) {
      try {
        const resp = await fetch(this.url, {
          headers: {
            Accept: "text/event-stream",
            "Cache-Control": "no-cache",
          },
          signal: this._abort?.signal,
        });
        if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
        console.info(`Upstream align SSE connected ${this.url}`);
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let name = "message";
        let dataLines: string[] = [];
        while (this._running) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() || "";
          for (const line of parts) {
            if (line.startsWith("event:")) {
              name = line.slice(6).trim();
              continue;
            }
            if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).replace(/^\s/, ""));
              continue;
            }
            if (line === "" && dataLines.length) {
              const raw = dataLines.join("\n");
              dataLines = [];
              const ev = name;
              name = "message";
              await this._handleEvent(ev, raw);
            }
          }
        }
      } catch (exc) {
        if (!this._running) return;
        console.warn(`Upstream align SSE error: ${exc} — retry 3s`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
}
