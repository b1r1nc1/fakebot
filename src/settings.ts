import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => {
    if (typeof v === "boolean") return v;
    const s = v.trim().toLowerCase();
    return s === "1" || s === "true" || s === "yes" || s === "on";
  });

const num = (def: number) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return def;
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) ? n : def;
    });

const str = (def: string) =>
  z
    .union([z.string(), z.number()])
    .optional()
    .transform((v) => (v === undefined || v === null ? def : String(v)));

const SettingsSchema = z.object({
  mode: str("local"),
  upstream_base_url: str(""),
  host: str("127.0.0.1"),
  port: num(5002),
  takerner_paper_csv: str(""),

  btc_price_source: str("binance"), // bybit | okx | binance | chainlink | twap

  chainlink_ws_url: str("wss://ws-live-data.polymarket.com"),
  chainlink_symbol: str("btc/usd"),
  chainlink_snapshot_poll_ms: num(1000),
  chainlink_ptb_max_late_ms: num(30_000),

  twap_ws_url: str("wss://ws-live-data.polymarket.com"),
  twap_symbol: str("btc/usd"),
  twap_window_sec: num(30),
  twap_ptb_max_late_ms: num(30_000),
  twap_settle_grace_ms: num(60_000),
  twap_settle_max_wait_ms: num(600_000),

  futures_venue: str("binance"), // bybit | okx | binance
  bybit_ws_url: str("wss://stream.bybit.com/v5/public/linear"),
  bybit_symbol: str("BTCUSDT"),
  okx_ws_url: str("wss://ws.okx.com:8443/ws/v5/public"),
  okx_inst_id: str("BTC-USDT-SWAP"),
  binance_ws_url: str("wss://fstream.binance.com/ws/btcusdt@aggTrade"),
  binance_symbol: str("BTCUSDT"),
  futures_ws_url: str("wss://fstream.binance.com/ws/btcusdt@aggTrade"),
  futures_history_ms: num(180_000),
  dual_feed: bool.optional().transform((v) => v ?? false),

  p3s_mode: str("direct"),
  p3s_window_ms: num(3000),
  p3s_vol_lookback_ms: num(60_000),
  p3s_vol_bin_ms: num(100),
  p3s_sigmoid_k: num(1.0),
  p3s_w_ret: num(1.0),
  p3s_w_imb: num(0.0),
  p3s_w_micro: num(0.0),
  p3s_ema_alpha: num(1.0),
  p3s_calib_gain: num(1.0),
  p3s_calib_bias: num(0.0),
  p3s_score_gain: num(22.0),
  p3s_source: str("futures_reset_0ms_direct"),

  p3s_open_up: num(0.85),
  p3s_open_dn: num(0.15),
  clip_shares: num(20.0),
  cooldown_ms: num(0),
  min_secs_left: num(3.0),
  min_ask: num(0.15),
  max_ask: num(0.9),
  max_shares_per_side: num(1600.0),
  max_notional_usd: num(5000.0),

  gamma_base_url: str("https://gamma-api.polymarket.com"),
  clob_http_url: str("https://clob.polymarket.com"),
  coin_slug_prefix: str("btc-updown-5m"),
  window_sec: num(300),
  book_poll_ms: num(100),
  tick_interval_ms: num(5),

  history_path: str("data/local_history.json"),
});

export type Settings = z.infer<typeof SettingsSchema>;

export function projectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..");
}

function envObject(): Record<string, string | undefined> {
  const keys = [
    "MODE",
    "UPSTREAM_BASE_URL",
    "HOST",
    "PORT",
    "TAKERNER_PAPER_CSV",
    "BTC_PRICE_SOURCE",
    "CHAINLINK_WS_URL",
    "CHAINLINK_SYMBOL",
    "CHAINLINK_SNAPSHOT_POLL_MS",
    "CHAINLINK_PTB_MAX_LATE_MS",
    "TWAP_WS_URL",
    "TWAP_SYMBOL",
    "TWAP_WINDOW_SEC",
    "TWAP_PTB_MAX_LATE_MS",
    "TWAP_SETTLE_GRACE_MS",
    "TWAP_SETTLE_MAX_WAIT_MS",
    "FUTURES_VENUE",
    "BYBIT_WS_URL",
    "BYBIT_SYMBOL",
    "OKX_WS_URL",
    "OKX_INST_ID",
    "BINANCE_WS_URL",
    "BINANCE_SYMBOL",
    "FUTURES_WS_URL",
    "FUTURES_HISTORY_MS",
    "DUAL_FEED",
    "P3S_MODE",
    "P3S_WINDOW_MS",
    "P3S_VOL_LOOKBACK_MS",
    "P3S_VOL_BIN_MS",
    "P3S_SIGMOID_K",
    "P3S_W_RET",
    "P3S_W_IMB",
    "P3S_W_MICRO",
    "P3S_EMA_ALPHA",
    "P3S_CALIB_GAIN",
    "P3S_CALIB_BIAS",
    "P3S_SCORE_GAIN",
    "P3S_SOURCE",
    "P3S_OPEN_UP",
    "P3S_OPEN_DN",
    "CLIP_SHARES",
    "COOLDOWN_MS",
    "MIN_SECS_LEFT",
    "MIN_ASK",
    "MAX_ASK",
    "MAX_SHARES_PER_SIDE",
    "MAX_NOTIONAL_USD",
    "GAMMA_BASE_URL",
    "CLOB_HTTP_URL",
    "COIN_SLUG_PREFIX",
    "WINDOW_SEC",
    "BOOK_POLL_MS",
    "TICK_INTERVAL_MS",
    "HISTORY_PATH",
  ] as const;

  const out: Record<string, string | undefined> = {};
  for (const k of keys) {
    out[k.toLowerCase()] = process.env[k];
  }
  return out;
}

export function loadSettings(): Settings {
  dotenv.config({ path: path.join(projectRoot(), ".env") });
  return SettingsSchema.parse(envObject());
}
