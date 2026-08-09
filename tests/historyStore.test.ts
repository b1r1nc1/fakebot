import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HistoryStore } from "../src/historyStore.js";

describe("HistoryStore", () => {
  it("append writes csv and market json", () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), "hist-"));
    try {
      const store = new HistoryStore(path.join(td, "local_history.json"));
      const item = store.appendWindow({
        slug: "btc-updown-5m-1",
        win_dir: "UP",
        position: {
          up_shares: 40,
          up_cost: 20,
          dn_shares: 20,
          dn_cost: 8,
        },
        buys: [
          { dir: "UP", ask: 0.5, shares: 40 },
          { dir: "DN", ask: 0.4, shares: 20 },
        ],
        saved_at: "07-27 12:00",
      });
      expect(item.winner).toBe("UP");
      expect(item.up_avg).toBeCloseTo(0.5);
      expect(item.dn_avg).toBeCloseTo(0.4);
      expect(item.total_cost).toBeCloseTo(28);

      const marketPath = path.join(td, "markets", "btc-updown-5m-1.json");
      expect(fs.existsSync(marketPath)).toBe(true);
      const payload = JSON.parse(fs.readFileSync(marketPath, "utf8")) as {
        winner: string;
        trading_log: unknown[];
        total_cost: number;
      };
      expect(payload.winner).toBe("UP");
      expect(payload.trading_log).toHaveLength(2);
      expect(payload.total_cost).toBeCloseTo(28);

      const csv = fs.readFileSync(path.join(td, "market_results.csv"), "utf8");
      const rows = csv.trim().split(/\r?\n/);
      expect(rows).toHaveLength(2);
      expect(rows[1]).toContain("UP");
      expect(rows[1]).toContain("40.0000");
    } finally {
      fs.rmSync(td, { recursive: true, force: true });
    }
  });
});
