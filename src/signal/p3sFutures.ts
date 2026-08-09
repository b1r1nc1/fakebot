/** p3s-futures-reset — local modes including recovered HIS direct formula. */

import type { FuturesFeed } from "../data/futuresFeed.js";

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function clamp01(p: number): number {
  return Math.min(Math.max(p, 1e-6), 1 - 1e-6);
}

function quantize(p: number, den: number): number {
  if (den <= 1) return p;
  return Math.round(p * den) / den;
}

export const SAFE_HORIZONS: [number, number][] = [
  [500, 0.12],
  [1500, 0.22],
  [3000, 0.36],
  [8000, 0.3],
];

export const HISLIKE_HORIZONS: [number, number][] = [
  [350, 0.18],
  [1000, 0.27],
  [3000, 0.4],
  [6000, 0.15],
];

export const ATTACK_HORIZONS: [number, number][] = [
  [120, 0.3],
  [350, 0.28],
  [900, 0.22],
  [3000, 0.2],
];

export const DIRECT_SCORE_GAIN = 22.0;
export const DIRECT_HORIZON_WEIGHTS: [number, number][] = [
  [300, 0.25],
  [500, 0.35],
  [750, 0.25],
  [1200, 0.15],
];
export const DIRECT_LOGIT_BIAS = 0.0;
export const DIRECT_IMB_WEIGHT = 0.05;

export interface P3SParams {
  window_ms: number;
  vol_lookback_ms: number;
  vol_bin_ms: number;
  sigmoid_k: number;
  w_ret: number;
  w_imb: number;
  w_micro: number;
  ema_alpha: number;
  calib_gain: number;
  calib_bias: number;
  horizons: [number, number][];
  micro_window_ms: number;
  sigma_floor: number;
  sigma_ceil: number;
  micro_full_scale: number;
  z_clip: number;
  scale_floor_s: number;
  eps: number;
  mode: string;
  logit_bias: number;
  imb_logit_weight: number;
  score_gain: number;
  use_logit_blend: boolean;
  quantize_den: number;
  zero_spot: boolean;
}

const DEFAULT_BASE: P3SParams = {
  window_ms: 3000,
  vol_lookback_ms: 60_000,
  vol_bin_ms: 100,
  sigmoid_k: 1.0,
  w_ret: 0.85,
  w_imb: 0.15,
  w_micro: 0.12,
  ema_alpha: 1.0,
  calib_gain: 1.0,
  calib_bias: 0.0,
  horizons: SAFE_HORIZONS,
  micro_window_ms: 500,
  sigma_floor: 8e-5,
  sigma_ceil: 3.5e-4,
  micro_full_scale: 1.0e-3,
  z_clip: 8.0,
  scale_floor_s: 0.05,
  eps: 1e-8,
  mode: "direct",
  logit_bias: 0,
  imb_logit_weight: 0,
  score_gain: 1,
  use_logit_blend: false,
  quantize_den: 0,
  zero_spot: false,
};

export function paramsForMode(
  mode: string,
  overrides: Partial<P3SParams> = {},
): P3SParams {
  const m = (mode || "direct").trim().toLowerCase();
  let base: P3SParams;
  if (m === "attack" || m === "attacking" || m === "aggressive") {
    base = {
      ...DEFAULT_BASE,
      window_ms: 3000,
      vol_lookback_ms: 45_000,
      vol_bin_ms: 20,
      sigmoid_k: 7.0,
      w_ret: 0.62,
      w_imb: 0.22,
      w_micro: 0.16,
      ema_alpha: 1.0,
      horizons: ATTACK_HORIZONS,
      micro_window_ms: 180,
      sigma_floor: 6e-5,
      sigma_ceil: 4e-4,
      micro_full_scale: 3e-4,
      z_clip: 6.0,
      scale_floor_s: 0.08,
      mode: "attack",
    };
  } else if (m === "hislike" || m === "his" || m === "match" || m === "mid") {
    base = {
      ...DEFAULT_BASE,
      window_ms: 3000,
      vol_lookback_ms: 60_000,
      vol_bin_ms: 50,
      sigmoid_k: 3.8,
      w_ret: 0.72,
      w_imb: 0.16,
      w_micro: 0.12,
      ema_alpha: 0.36,
      calib_gain: 0.95,
      calib_bias: 0.025,
      horizons: HISLIKE_HORIZONS,
      micro_window_ms: 350,
      sigma_floor: 8.5e-5,
      sigma_ceil: 3.2e-4,
      micro_full_scale: 6e-4,
      z_clip: 4.5,
      scale_floor_s: 0.18,
      mode: "hislike",
    };
  } else if (m === "safe") {
    base = {
      ...DEFAULT_BASE,
      window_ms: 3000,
      vol_lookback_ms: 90_000,
      vol_bin_ms: 100,
      sigmoid_k: 2.2,
      w_ret: 0.7,
      w_imb: 0.18,
      w_micro: 0.12,
      ema_alpha: 0.18,
      horizons: SAFE_HORIZONS,
      micro_window_ms: 500,
      sigma_floor: 1.0e-4,
      sigma_ceil: 3.0e-4,
      micro_full_scale: 1.0e-3,
      z_clip: 4.0,
      scale_floor_s: 0.35,
      mode: "safe",
    };
  } else {
    base = {
      ...DEFAULT_BASE,
      window_ms: 3000,
      vol_lookback_ms: 60_000,
      vol_bin_ms: 100,
      sigmoid_k: 1.0,
      w_ret: 1.0,
      w_imb: 0.0,
      w_micro: 0.0,
      ema_alpha: 1.0,
      horizons: DIRECT_HORIZON_WEIGHTS,
      micro_window_ms: 300,
      sigma_floor: 7e-5,
      sigma_ceil: 3.5e-4,
      z_clip: 8.0,
      scale_floor_s: 0.05,
      mode: "direct",
      logit_bias: DIRECT_LOGIT_BIAS,
      imb_logit_weight: DIRECT_IMB_WEIGHT,
      score_gain: DIRECT_SCORE_GAIN,
      use_logit_blend: true,
      quantize_den: 4096,
      zero_spot: true,
    };
  }
  const clean: Partial<P3SParams> = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined && v !== null && k in DEFAULT_BASE) {
      (clean as Record<string, unknown>)[k] = v;
    }
  }
  return { ...base, ...clean };
}

export interface P3SResult {
  p: number;
  p_raw: number;
  ret_3s: number;
  z_ret: number;
  imb: number;
  score: number;
  sigma: number;
  zero_spot: boolean;
}

export class P3SFuturesReset {
  feed: FuturesFeed;
  params: P3SParams;
  private _ema: number | null = null;
  private _sigmaCache = 1.2e-4;
  private _sigmaTs = 0;

  constructor(feed: FuturesFeed, params?: P3SParams) {
    this.feed = feed;
    this.params = params ?? paramsForMode("direct");
  }

  reset(): void {
    this._ema = null;
    this._sigmaCache = 1.2e-4;
    this._sigmaTs = 0;
  }

  compute(_nowMs?: number | null): P3SResult | null {
    const latest = this.feed.getLatest();
    if (!latest) return null;
    const p = this.params;
    const now = Math.trunc(latest.ts_ms);
    const pxNow = latest.price;
    if (pxNow <= 0) return null;

    const sigma = this._sigmaCached(now);
    const zc = p.z_clip;
    let ret3s = 0;
    const [imb3, imbMicro, microRet] = this._flowFeatures(now, pxNow);

    if (p.use_logit_blend) {
      let zRef = 0;
      let zPart = 0;
      let got = false;
      for (const [hMs, w] of p.horizons) {
        const pxThen = this.feed.priceAtOrBefore(now - hMs);
        if (pxThen == null || pxThen <= 0) continue;
        const ret = Math.log(pxNow / pxThen);
        if (hMs >= 3000) ret3s = ret;
        else if (ret3s === 0 && hMs >= 750) ret3s = ret;
        const scale = Math.sqrt(Math.max(hMs / 1000, p.scale_floor_s));
        const z = Math.max(-zc, Math.min(zc, ret / Math.max(sigma * scale, p.eps)));
        zPart += w * z;
        zRef = z;
        got = true;
      }
      if (!got) return null;
      zPart += p.imb_logit_weight * imb3;
      const score = p.logit_bias + Math.max(0.1, p.score_gain) * zPart;
      const pRaw = clamp01(sigmoid(score));
      const pOut = quantize(pRaw, p.quantize_den);
      return {
        p: pOut,
        p_raw: pRaw,
        ret_3s: ret3s,
        z_ret: zRef,
        imb: imb3,
        score,
        sigma,
        zero_spot: p.zero_spot,
      };
    }

    let zBlend = 0;
    let wSum = 0;
    for (const [hMs, w] of p.horizons) {
      const pxThen = this.feed.priceAtOrBefore(now - hMs);
      if (pxThen == null || pxThen <= 0) continue;
      const ret = Math.log(pxNow / pxThen);
      if (hMs >= p.window_ms) ret3s = ret;
      const scale = Math.sqrt(Math.max(hMs / 1000, p.scale_floor_s));
      const zDenom = Math.max(sigma * scale, p.eps);
      zBlend += w * Math.max(-zc, Math.min(zc, ret / zDenom));
      wSum += w;
    }
    if (wSum < p.eps) {
      const pxThen =
        this.feed.priceAtOrBefore(now - p.window_ms) ?? this.feed.oldestPrice();
      if (pxThen == null || pxThen <= 0) return null;
      ret3s = Math.log(pxNow / pxThen);
      zBlend = Math.max(
        -zc,
        Math.min(zc, ret3s / Math.max(sigma * Math.sqrt(3), p.eps)),
      );
    } else {
      zBlend /= wSum;
    }

    const score =
      p.w_ret * zBlend +
      p.w_imb * imb3 +
      p.w_micro * (0.5 * imbMicro + 0.5 * microRet);
    const pRaw = clamp01(sigmoid(p.sigmoid_k * score));
    const pCal = clamp01(p.calib_gain * pRaw + p.calib_bias);
    let pOut: number;
    if (this._ema == null || p.ema_alpha >= 0.999) {
      this._ema = pCal;
      pOut = pCal;
    } else {
      const a = Math.max(0.01, Math.min(1, p.ema_alpha));
      this._ema = a * pCal + (1 - a) * this._ema;
      pOut = clamp01(this._ema);
    }
    if (p.quantize_den > 1) pOut = quantize(pOut, p.quantize_den);

    return {
      p: pOut,
      p_raw: pRaw,
      ret_3s: ret3s,
      z_ret: zBlend,
      imb: imb3,
      score,
      sigma,
      zero_spot: p.zero_spot,
    };
  }

  private _flowFeatures(
    nowMs: number,
    pxNow: number,
  ): [number, number, number] {
    const p = this.params;
    const start3 = nowMs - p.window_ms;
    const startM = nowMs - p.micro_window_ms;
    let buy3 = 0,
      sell3 = 0,
      buyM = 0,
      sellM = 0;
    let pxMicro: number | null = null;
    for (const t of this.feed.iterSince(start3)) {
      if (t.is_buyer_maker) sell3 += t.qty;
      else buy3 += t.qty;
      if (t.ts_ms >= startM) {
        if (pxMicro == null) pxMicro = t.price;
        if (t.is_buyer_maker) sellM += t.qty;
        else buyM += t.qty;
      }
    }
    const tot3 = buy3 + sell3;
    const totM = buyM + sellM;
    const imb3 = tot3 > p.eps ? (buy3 - sell3) / tot3 : 0;
    const imbM = totM > p.eps ? (buyM - sellM) / totM : 0;
    let microRet = 0;
    if (pxMicro != null && pxMicro > 0 && pxNow > 0) {
      microRet = Math.max(
        -1,
        Math.min(1, Math.log(pxNow / pxMicro) / Math.max(p.micro_full_scale, p.eps)),
      );
    }
    return [
      Math.max(-1, Math.min(1, imb3)),
      Math.max(-1, Math.min(1, imbM)),
      microRet,
    ];
  }

  private _sigmaCached(nowMs: number): number {
    if (nowMs - this._sigmaTs < 40 && this._sigmaCache > 0) return this._sigmaCache;
    this._sigmaCache = this._sigma(nowMs);
    this._sigmaTs = nowMs;
    return this._sigmaCache;
  }

  private _sigma(nowMs: number): number {
    const p = this.params;
    const binMs = Math.max(1, p.vol_bin_ms);
    const lookback = Math.max(binMs * 4, p.vol_lookback_ms);
    const start = nowMs - lookback;
    const bins = new Map<number, number>();
    for (const t of this.feed.iterSince(start)) {
      bins.set(Math.floor(t.ts_ms / binMs), t.price);
    }
    const keys = [...bins.keys()].sort((a, b) => a - b);
    if (keys.length < 8) return Math.max(p.sigma_floor, 1e-4);
    const rets: number[] = [];
    for (let i = 1; i < keys.length; i++) {
      const a = bins.get(keys[i - 1]!)!;
      const bpx = bins.get(keys[i]!)!;
      if (a > 0 && bpx > 0) rets.push(Math.log(bpx / a));
    }
    if (rets.length < 5) return Math.max(p.sigma_floor, 1e-4);
    const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
    const variance =
      rets.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1);
    const raw = Math.sqrt(variance) * Math.sqrt(Math.max(1000 / binMs, 1));
    return Math.min(Math.max(raw, p.sigma_floor), p.sigma_ceil);
  }
}

/** Alias matching Python naming for tests that construct P3SParams-like objects. */
export type P3SParamsInput = Partial<P3SParams>;

export function makeP3SParams(partial: Partial<P3SParams> = {}): P3SParams {
  return { ...DEFAULT_BASE, ...partial };
}
