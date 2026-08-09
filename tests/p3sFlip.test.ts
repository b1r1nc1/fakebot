import { describe, expect, it } from "vitest";
import { FuturesFeed, type FutTrade } from "../src/data/futuresFeed.js";
import { FlipTrader } from "../src/signal/flipTrader.js";
import { makeP3SParams, P3SFuturesReset } from "../src/signal/p3sFutures.js";

function feedWith(
  prices: [number, number][],
  qty = 1.0,
): FuturesFeed {
  const feed = new FuturesFeed("ws://test", { historyWindowMs: 120_000 });
  for (let i = 0; i < prices.length; i++) {
    const [ts, px] = prices[i]!;
    const prev = prices[Math.max(0, i - 1)]![1];
    const ibm = !(px >= prev);
    const trade: FutTrade = {
      ts_ms: ts,
      price: px,
      qty,
      is_buyer_maker: ibm,
      source: "bybit",
    };
    feed.onTrade(trade);
  }
  return feed;
}

describe("P3S", () => {
  it("up spike raises prob", () => {
    const t0 = 1_000_000;
    const prices: [number, number][] = [];
    for (let i = 0; i < 40; i++) prices.push([t0 + i * 100, 50_000]);
    for (let i = 0; i < 30; i++) {
      prices.push([t0 + 4000 + i * 100, 50_000 + i * 40]);
    }
    const feed = feedWith(prices);
    const p3s = new P3SFuturesReset(
      feed,
      makeP3SParams({
        window_ms: 3000,
        sigmoid_k: 6.0,
        w_ret: 0.8,
        w_imb: 0.2,
        ema_alpha: 1.0,
        calib_gain: 1.0,
        calib_bias: 0.0,
      }),
    );
    const res = p3s.compute(t0 + 4000 + 29 * 100);
    expect(res).not.toBeNull();
    expect(res!.p).toBeGreaterThan(0.85);
  });

  it("down spike lowers prob", () => {
    const t0 = 2_000_000;
    const prices: [number, number][] = [];
    for (let i = 0; i < 40; i++) prices.push([t0 + i * 100, 50_000]);
    for (let i = 0; i < 30; i++) {
      prices.push([t0 + 4000 + i * 100, 50_000 - i * 40]);
    }
    const feed = feedWith(prices);
    const p3s = new P3SFuturesReset(
      feed,
      makeP3SParams({
        window_ms: 3000,
        sigmoid_k: 6.0,
        w_ret: 0.8,
        w_imb: 0.2,
        ema_alpha: 1.0,
        calib_gain: 1.0,
        calib_bias: 0.0,
      }),
    );
    const res = p3s.compute(t0 + 4000 + 29 * 100);
    expect(res).not.toBeNull();
    expect(res!.p).toBeLessThan(0.15);
  });

  it("sigmoid bounds", () => {
    const feed = feedWith([
      [1000, 100],
      [2000, 100.1],
      [4000, 100.2],
    ]);
    const p3s = new P3SFuturesReset(feed, makeP3SParams());
    const res = p3s.compute(4000);
    expect(res).not.toBeNull();
    expect(res!.p).toBeGreaterThan(0);
    expect(res!.p).toBeLessThan(1);
    expect(Number.isFinite(res!.p)).toBe(true);
  });
});

describe("FlipTrader", () => {
  it("alternating sides", () => {
    const tr = new FlipTrader({ cooldown_ms: 0, clip_shares: 20 });
    const up = tr.decide({
      p: 0.9,
      up_ask: 0.4,
      dn_ask: 0.6,
      time_rem: 200,
      now_ms: 1000,
    });
    expect(up).not.toBeNull();
    expect(up!.dir).toBe("UP");
    tr.applyBuy(up!, 1000);

    const again = tr.decide({
      p: 0.95,
      up_ask: 0.4,
      dn_ask: 0.6,
      time_rem: 200,
      now_ms: 1100,
    });
    expect(again).toBeNull();

    const dn = tr.decide({
      p: 0.1,
      up_ask: 0.4,
      dn_ask: 0.55,
      time_rem: 200,
      now_ms: 1200,
    });
    expect(dn).not.toBeNull();
    expect(dn!.dir).toBe("DN");
    expect(dn!.is_cross).toBe(true);
    tr.applyBuy(dn!, 1200);

    const up2 = tr.decide({
      p: 0.9,
      up_ask: 0.45,
      dn_ask: 0.55,
      time_rem: 200,
      now_ms: 1300,
    });
    expect(up2).not.toBeNull();
    expect(up2!.dir).toBe("UP");
  });

  it("first can be DN", () => {
    const tr = new FlipTrader();
    const dn = tr.decide({
      p: 0.05,
      up_ask: 0.5,
      dn_ask: 0.4,
      time_rem: 100,
      now_ms: 1,
    });
    expect(dn).not.toBeNull();
    expect(dn!.dir).toBe("DN");
    expect(dn!.is_cross).toBe(false);
  });

  it("min secs left", () => {
    const tr = new FlipTrader({ min_secs_left: 5 });
    expect(
      tr.decide({
        p: 0.9,
        up_ask: 0.4,
        dn_ask: 0.6,
        time_rem: 3,
        now_ms: 1,
      }),
    ).toBeNull();
  });

  it("never same side twice", () => {
    const tr = new FlipTrader({ cooldown_ms: 0, clip_shares: 20 });
    const up = tr.decide({
      p: 0.9,
      up_ask: 0.4,
      dn_ask: 0.6,
      time_rem: 200,
      now_ms: 1000,
    });
    expect(up?.dir).toBe("UP");
    tr.applyBuy(up!, 1000);
    expect(
      tr.decide({
        p: 0.5,
        up_ask: 0.4,
        dn_ask: 0.6,
        time_rem: 200,
        now_ms: 1100,
      }),
    ).toBeNull();
    expect(
      tr.decide({
        p: 0.95,
        up_ask: 0.4,
        dn_ask: 0.6,
        time_rem: 200,
        now_ms: 1200,
      }),
    ).toBeNull();
    const dn = tr.decide({
      p: 0.1,
      up_ask: 0.4,
      dn_ask: 0.55,
      time_rem: 200,
      now_ms: 1300,
    });
    expect(dn?.dir).toBe("DN");
    tr.applyBuy(dn!, 1300);
    expect(
      tr.decide({
        p: 0.05,
        up_ask: 0.4,
        dn_ask: 0.55,
        time_rem: 200,
        now_ms: 1400,
      }),
    ).toBeNull();
    const up2 = tr.decide({
      p: 0.9,
      up_ask: 0.45,
      dn_ask: 0.55,
      time_rem: 200,
      now_ms: 1500,
    });
    expect(up2?.dir).toBe("UP");
  });
});
