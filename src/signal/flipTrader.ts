/** Strict alternating flip trader: UP→DN→UP… or DN→UP→DN… only. */

export type Side = "UP" | "DN";
export type NextSide = "ANY" | "UP" | "DN";

export interface FlipParams {
  open_up: number;
  open_dn: number;
  clip_shares: number;
  cooldown_ms: number;
  min_secs_left: number;
  min_ask: number;
  max_ask: number;
  max_shares_per_side: number;
  max_notional_usd: number;
}

export function defaultFlipParams(partial?: Partial<FlipParams>): FlipParams {
  return {
    open_up: 0.85,
    open_dn: 0.15,
    clip_shares: 20,
    cooldown_ms: 0,
    min_secs_left: 5,
    min_ask: 0.15,
    max_ask: 0.9,
    max_shares_per_side: 800,
    max_notional_usd: 2500,
    ...partial,
  };
}

export class Position {
  up_shares = 0;
  up_cost = 0;
  dn_shares = 0;
  dn_cost = 0;

  get up_avg(): number {
    return this.up_shares > 1e-9 ? this.up_cost / this.up_shares : 0;
  }
  get dn_avg(): number {
    return this.dn_shares > 1e-9 ? this.dn_cost / this.dn_shares : 0;
  }
  get net_pos(): number {
    return this.up_shares - this.dn_shares;
  }
  get spent_usd(): number {
    return this.up_cost + this.dn_cost;
  }

  reset(): void {
    this.up_shares = 0;
    this.up_cost = 0;
    this.dn_shares = 0;
    this.dn_cost = 0;
  }

  apply(side: Side, shares: number, ask: number): void {
    const cost = shares * ask;
    if (side === "UP") {
      this.up_shares += shares;
      this.up_cost += cost;
    } else {
      this.dn_shares += shares;
      this.dn_cost += cost;
    }
  }

  toDict(): Record<string, number> {
    return {
      up_shares: this.up_shares,
      up_avg: this.up_avg,
      up_cost: this.up_cost,
      dn_shares: this.dn_shares,
      dn_avg: this.dn_avg,
      dn_cost: this.dn_cost,
      net_pos: this.net_pos,
    };
  }
}

export interface BuyIntent {
  dir: Side;
  ask: number;
  shares: number;
  ev: number;
  is_cross: boolean;
  note: string;
}

export class FlipTrader {
  params: FlipParams;
  position = new Position();
  next_side: NextSide = "ANY";
  last_order_ts_ms = 0;
  trades_cnt = 0;
  buys: Record<string, unknown>[] = [];
  private _was_ext_up = false;
  private _was_ext_dn = false;
  private _pending: Side | null = null;

  constructor(params?: Partial<FlipParams>) {
    this.params = defaultFlipParams(params);
  }

  resetWindow(): void {
    this.position.reset();
    this.next_side = "ANY";
    this.last_order_ts_ms = 0;
    this.trades_cnt = 0;
    this.buys = [];
    this._was_ext_up = false;
    this._was_ext_dn = false;
    this._pending = null;
  }

  private askOk(ask: number | null | undefined): ask is number {
    return ask != null && this.params.min_ask <= ask && ask <= this.params.max_ask;
  }

  decide(args: {
    p: number;
    up_ask: number | null | undefined;
    dn_ask: number | null | undefined;
    time_rem: number;
    now_ms: number;
  }): BuyIntent | null {
    const pr = this.params;
    const { p, up_ask, dn_ask, time_rem, now_ms } = args;
    if (time_rem < pr.min_secs_left) return null;
    if (now_ms - this.last_order_ts_ms < pr.cooldown_ms) return null;
    if (this.position.spent_usd >= pr.max_notional_usd - 1e-9) return null;

    const in_up = p >= pr.open_up;
    const in_dn = p <= pr.open_dn;
    const cross_up = in_up && !this._was_ext_up;
    const cross_dn = in_dn && !this._was_ext_dn;
    this._was_ext_up = in_up;
    this._was_ext_dn = in_dn;

    if (cross_up && (this.next_side === "ANY" || this.next_side === "UP")) {
      this._pending = "UP";
    } else if (cross_dn && (this.next_side === "ANY" || this.next_side === "DN")) {
      this._pending = "DN";
    }
    if (this._pending === "UP" && !in_up) this._pending = null;
    if (this._pending === "DN" && !in_dn) this._pending = null;
    if (this._pending == null) return null;

    const side = this._pending;
    const ask = side === "UP" ? up_ask : dn_ask;
    if (!this.askOk(ask)) return null;

    const held = side === "UP" ? this.position.up_shares : this.position.dn_shares;
    let shares = Math.min(pr.clip_shares, Math.max(0, pr.max_shares_per_side - held));
    const remaining = pr.max_notional_usd - this.position.spent_usd;
    if (ask > 0) shares = Math.min(shares, remaining / ask);
    if (shares < 1.0 - 1e-9) return null;

    const is_cross = this.next_side !== "ANY";
    const tag = is_cross ? "flip" : "open";
    return {
      dir: side,
      ask,
      shares,
      ev: p,
      is_cross,
      note: `LOCAL ${tag} p=${p.toFixed(4)} trigger_ask=${ask.toFixed(2)}`,
    };
  }

  applyBuy(intent: BuyIntent, now_ms: number): Record<string, unknown> {
    this.position.apply(intent.dir, intent.shares, intent.ask);
    this.last_order_ts_ms = now_ms;
    this.trades_cnt += 1;
    this._pending = null;
    this.next_side = intent.dir === "UP" ? "DN" : "UP";
    const row = {
      ts: now_ms,
      dir: intent.dir,
      ask: intent.ask,
      shares: intent.shares,
      ev: intent.ev,
      note: intent.note,
      is_hedge: false,
      is_cross: intent.is_cross,
      is_stoploss: false,
    };
    this.buys.push(row);
    return row;
  }

  applyExternalBuy(
    buy: Record<string, unknown>,
    now_ms?: number | null,
  ): Record<string, unknown> {
    const side = String(buy.dir ?? "").toUpperCase();
    if (side !== "UP" && side !== "DN") return buy;
    const ask = Number(buy.ask ?? 0);
    const shares = Number(buy.shares ?? 0);
    if (ask <= 0 || shares <= 0) return buy;
    const ts = Math.trunc(now_ms ?? Number(buy.ts ?? 0));
    this.position.apply(side, shares, ask);
    this.last_order_ts_ms = ts;
    this.trades_cnt += 1;
    if (!buy.is_hedge) this.next_side = side === "UP" ? "DN" : "UP";
    const row = {
      ts,
      dir: side,
      ask,
      shares,
      ev: Number(buy.ev ?? 0),
      note: String(buy.note ?? "UPSTREAM buy"),
      is_hedge: Boolean(buy.is_hedge),
      is_cross: Boolean(buy.is_cross),
      is_stoploss: Boolean(buy.is_stoploss),
    };
    this.buys.push(row);
    return row;
  }
}
