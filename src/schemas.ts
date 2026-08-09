/** Documented payload shapes for SSE + history API. */

export type Side = "UP" | "DN" | "DOWN";
export type WinDir = "UP" | "DN" | "BOTH" | "NONE" | "";
export type ResultCN = "WIN" | "LOSS" | "FLAT" | "赢" | "输" | "平" | "?" | "";

export interface TickEvent {
  ts: number;
  slug?: string;
  time_rem?: number | null;
  up_ask?: number | null;
  dn_ask?: number | null;
  btc_price?: number | null;
  btc_open?: number | null;
  yuce_prob?: number | null;
  prob_dir_3s_futures_reset?: number | null;
  prob_dir_3s_spot_reset?: number | null;
  prob_dir_30s?: number | null;
  p3s_source?: string;
  trend_dir?: string;
  trend_bought?: number;
}

export interface BuyEvent {
  ts: number;
  dir: Side;
  ask: number;
  shares: number;
  ev?: number | null;
  note?: string;
  is_hedge?: boolean;
  is_cross?: boolean;
  is_stoploss?: boolean;
}

export interface PositionInner {
  up_shares: number;
  up_avg: number;
  up_cost?: number | null;
  dn_shares: number;
  dn_avg: number;
  dn_cost?: number | null;
  net_pos?: number | null;
}

export interface StatsEvent {
  total: number;
  wins: number;
  losses: number;
  pnl: number;
}

export interface HistoryItem {
  slug: string;
  saved_at?: string;
  result?: ResultCN | string;
  win_dir?: WinDir | string;
  up_shares?: number;
  up_avg?: number | null;
  up_cost?: number | null;
  up_trigger_avg?: number | null;
  dn_shares?: number;
  dn_avg?: number | null;
  dn_cost?: number | null;
  dn_trigger_avg?: number | null;
  hedge_cnt?: number;
  trades_cnt?: number;
  trades?: unknown[];
  fee?: number;
  total_pnl?: number | null;
  trigger_pnl?: number | null;
  trigger_fee?: number | null;
}

export const TICK_FIELDS = [
  "ts",
  "slug",
  "time_rem",
  "up_ask",
  "dn_ask",
  "btc_price",
  "btc_open",
  "yuce_prob",
  "prob_dir_3s_futures_reset",
  "prob_dir_3s_spot_reset",
  "prob_dir_30s",
  "p3s_source",
  "trend_dir",
  "trend_bought",
] as const;

export const BUY_FIELDS = [
  "ts",
  "dir",
  "ask",
  "shares",
  "ev",
  "note",
  "is_hedge",
  "is_cross",
  "is_stoploss",
] as const;

export const HISTORY_FIELDS = [
  "slug",
  "saved_at",
  "result",
  "win_dir",
  "up_shares",
  "up_avg",
  "up_cost",
  "up_trigger_avg",
  "dn_shares",
  "dn_avg",
  "dn_cost",
  "dn_trigger_avg",
  "hedge_cnt",
  "trades_cnt",
  "trades",
  "fee",
  "total_pnl",
  "trigger_pnl",
  "trigger_fee",
] as const;

export const OBSERVED_STRATEGY_PARAMS: Record<string, unknown> = {
  window_sec: 300,
  open_up_threshold: 0.85,
  open_dn_threshold: 0.15,
  alt_thresholds_10_90: [0.1, 0.9],
  clip_shares_common: [20.0, 40.0],
  hedge_pair_target: 0.99,
  latency_variants_ms: [0, 100],
  p3s_combine: "mean(futures_reset, spot_reset) when dual_reset",
  min_secs_left_likely: 5,
  asset: "btc-updown-5m (ETH/SOL prefixes also labeled in UI)",
};

export const TAKERNER_ENV_MAP: Record<string, string> = {
  SIGNAL_SSE_URL: "Upstream /replay (default http://52.199.70.224:5002/replay)",
  "SIGNAL_MODE=mirror": "Copy buy events (dir + shares + hedge flags)",
  "SIGNAL_MODE=autonomous": "Trade locally on yuce_prob vs SIGNAL_OPEN_UP/DN",
  SIGNAL_OPEN_UP: "Maps to open_up_threshold (0.85)",
  SIGNAL_OPEN_DN: "Maps to open_dn_threshold (0.15)",
  SIGNAL_CLIP_SHARES: "Our size when SIGNAL_MIRROR_SIZE_MODE=clip",
  "SIGNAL_MIRROR_SIZE_MODE=exact": "Copy his shares (20/40…)",
  SIGNAL_HEDGE_PAIR_MAX: "Pair-cost ceiling for autonomous hedge (0.99)",
  SIGNAL_MAX_PAIR_ASK_OPEN: "Reject opens when up_ask+dn_ask too wide",
  SIGNAL_MIN_SECS_LEFT: "No new orders near expiry",
  SIGNAL_COOLDOWN_SEC: "Min gap between autonomous orders",
  SIGNAL_MAX_SHARES_PER_SIDE: "Inventory cap per side",
  SIGNAL_MAX_NOTIONAL_USD: "Spend cap per window",
};
