import { describe, expect, it } from "vitest";
import {
  parseValue,
  topicForWindow,
  TwapState,
} from "../src/data/chainlinkTwap.js";

describe("chainlink twap settle", () => {
  it("topic for 5m is thirty", () => {
    expect(topicForWindow(30)).toBe("crypto_prices_twap_thirty");
    expect(topicForWindow(60)).toBe("crypto_prices_twap_sixty");
  });

  it("parse full accuracy e18", () => {
    expect(parseValue({ full_accuracy_value: "65000500000000000000000" })).toBe(
      65000.5,
    );
    expect(parseValue({ value: 64123.45 })).toBe(64123.45);
  });

  it("ptb locks first tick at or after open", () => {
    const ws = 1_786_076_700;
    const openMs = ws * 1000;
    const st = new TwapState({ market_window_sec: 300, ptb_max_late_ms: 30_000 });
    st.pushTick(openMs - 1000, 64000);
    st.pushTick(openMs + 800, 64251.5);
    st.pushTick(openMs + 5000, 64260);
    expect(st.capturePtb(ws)).toBe(64251.5);
    expect(st.ptb_tick_ms).toBe(openMs + 800);
  });

  it("settle DN when close below PTB", () => {
    const ws = 1_786_076_700;
    const openMs = ws * 1000;
    const endMs = (ws + 300) * 1000;
    const st = new TwapState({
      market_window_sec: 300,
      ptb_max_late_ms: 30_000,
      settle_grace_ms: 60_000,
    });
    st.pushTick(openMs + 200, 64251.501);
    st.pushTick(endMs - 1000, 64280);
    st.pushTick(endMs + 400, 64241.4241);
    const info = st.settleForWindow(ws);
    expect(info).not.toBeNull();
    expect(info!.winner).toBe("DN");
    expect(info!.open_px).toBe(64251.501);
    expect(info!.close_px).toBe(64241.4241);
  });

  it("settle UP when close at or above PTB", () => {
    const ws = 1_786_081_200;
    const openMs = ws * 1000;
    const endMs = (ws + 300) * 1000;
    const st = new TwapState({ market_window_sec: 300, settle_grace_ms: 60_000 });
    st.pushTick(openMs, 64190.12);
    st.pushTick(endMs + 50, 64190.12);
    const info = st.settleForWindow(ws);
    expect(info).not.toBeNull();
    expect(info!.winner).toBe("UP");
  });

  it("settle waits for close tick", () => {
    const ws = 1_786_081_200;
    const openMs = ws * 1000;
    const st = new TwapState({ market_window_sec: 300, settle_grace_ms: 60_000 });
    st.pushTick(openMs + 10, 64100);
    expect(st.capturePtb(ws)).toBe(64100);
    expect(st.settleForWindow(ws)).toBeNull();
  });

  it("ptb rejects mid-window first tick", () => {
    const ws = 1_786_123_800;
    const openMs = ws * 1000;
    const st = new TwapState({ market_window_sec: 300, ptb_max_late_ms: 30_000 });
    st.setActiveWindow(ws);
    st.pushTick(openMs + 203_000, 65000);
    expect(st.capturePtb(ws)).toBeNull();
    expect(st.settleForWindow(ws)).toBeNull();
  });
});
