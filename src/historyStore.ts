/** Local history store for settled windows. */

import fs from "node:fs";
import path from "node:path";

const MARKET_CSV_FIELDS = [
  "slug",
  "saved_at",
  "winner",
  "result",
  "up_shares",
  "up_avg",
  "up_cost",
  "dn_shares",
  "dn_avg",
  "dn_cost",
  "total_cost",
  "trades_cnt",
  "total_pnl",
] as const;

function settleFields(
  winDir: string | null | undefined,
  opts: { up_sh: number; dn_sh: number; up_cost: number; dn_cost: number },
): [string, number | null] {
  const cost = opts.up_cost + opts.dn_cost;
  if (winDir === "UP") {
    const pnl = opts.up_sh * 1.0 - cost;
    const result = pnl > 0.001 ? "WIN" : pnl < -0.001 ? "LOSS" : "FLAT";
    return [result, pnl];
  }
  if (winDir === "DN") {
    const pnl = opts.dn_sh * 1.0 - cost;
    const result = pnl > 0.001 ? "WIN" : pnl < -0.001 ? "LOSS" : "FLAT";
    return [result, pnl];
  }
  if (opts.up_sh > 0 || opts.dn_sh > 0) return ["?", null];
  return ["FLAT", null];
}

function emptySummary(): Record<string, number> {
  return {
    total: 0,
    wins: 0,
    pnl: 0,
    fee: 0,
    cost: 0,
    up_shares: 0,
    dn_shares: 0,
    hedge_cnt: 0,
  };
}

function csvEscape(v: string): string {
  if (/[",\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

export class HistoryStore {
  path: string;
  marketsDir: string;
  csvPath: string;
  private _data: { list: Record<string, unknown>[]; summary: Record<string, number> };

  constructor(filePath: string) {
    this.path = filePath;
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    this.marketsDir = path.join(path.dirname(this.path), "markets");
    fs.mkdirSync(this.marketsDir, { recursive: true });
    this.csvPath = path.join(path.dirname(this.path), "market_results.csv");
    this._data = { list: [], summary: emptySummary() };
    this._load();
    this._ensureCsvHeader();
  }

  private _load(): void {
    if (!fs.existsSync(this.path)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.path, "utf8")) as {
        list?: Record<string, unknown>[];
        summary?: Record<string, number>;
      };
      if (!raw.list) {
        this._data = { list: [], summary: emptySummary() };
        return;
      }
      this._data = {
        list: raw.list,
        summary: { ...emptySummary(), ...(raw.summary || {}) },
      };
    } catch (exc) {
      console.warn("history load failed:", exc);
      this._data = { list: [], summary: emptySummary() };
    }
  }

  private _save(): void {
    try {
      fs.writeFileSync(this.path, JSON.stringify(this._data, null, 2), "utf8");
    } catch (exc) {
      console.warn("history save failed:", exc);
    }
  }

  snapshot(): { list: Record<string, unknown>[]; summary: Record<string, number> } {
    return {
      list: [...(this._data.list || [])],
      summary: { ...(this._data.summary || emptySummary()) },
    };
  }

  unresolvedSlugs(): string[] {
    const out: string[] = [];
    for (const item of this._data.list || []) {
      if (
        (item.result || "") === "?" ||
        (!(item.win_dir || item.winner) && Number(item.trades_cnt || 0) > 0)
      ) {
        const slug = String(item.slug || "");
        if (slug) out.push(slug);
      }
    }
    return out;
  }

  private _ensureCsvHeader(): void {
    if (fs.existsSync(this.csvPath)) return;
    fs.writeFileSync(this.csvPath, MARKET_CSV_FIELDS.join(",") + "\n", "utf8");
  }

  private _csvRow(item: Record<string, unknown>): string[] {
    const upAvg = item.up_avg;
    const dnAvg = item.dn_avg;
    const totalCost = Number(item.up_cost || 0) + Number(item.dn_cost || 0);
    const winner = String(item.win_dir || item.winner || "");
    return [
      String(item.slug || "unknown"),
      String(item.saved_at || ""),
      winner,
      String(item.result || ""),
      Number(item.up_shares || 0).toFixed(4),
      upAvg == null ? "" : Number(upAvg).toFixed(6),
      Number(item.up_cost || 0).toFixed(4),
      Number(item.dn_shares || 0).toFixed(4),
      dnAvg == null ? "" : Number(dnAvg).toFixed(6),
      Number(item.dn_cost || 0).toFixed(4),
      totalCost.toFixed(4),
      String(Math.trunc(Number(item.trades_cnt || 0))),
      item.total_pnl == null ? "" : Number(item.total_pnl).toFixed(4),
    ];
  }

  private _writeMarketJson(item: Record<string, unknown>): void {
    const slug = String(item.slug || "unknown");
    const winner = String(item.win_dir || item.winner || "");
    const totalCost = Number(item.up_cost || 0) + Number(item.dn_cost || 0);
    const payload = {
      slug,
      saved_at: item.saved_at,
      winner,
      result: item.result,
      up_shares: item.up_shares,
      up_avg: item.up_avg,
      up_cost: item.up_cost,
      dn_shares: item.dn_shares,
      dn_avg: item.dn_avg,
      dn_cost: item.dn_cost,
      total_cost: totalCost,
      trades_cnt: item.trades_cnt,
      total_pnl: item.total_pnl,
      trading_log: item.trades || [],
    };
    try {
      fs.writeFileSync(
        path.join(this.marketsDir, `${slug}.json`),
        JSON.stringify(payload, null, 2),
        "utf8",
      );
    } catch (exc) {
      console.warn("market json save failed:", exc);
    }
  }

  private _appendCsvRow(item: Record<string, unknown>): void {
    try {
      const line = this._csvRow(item).map(csvEscape).join(",") + "\n";
      fs.appendFileSync(this.csvPath, line, "utf8");
    } catch (exc) {
      console.warn("market csv save failed:", exc);
    }
  }

  private _patchCsvRow(item: Record<string, unknown>): void {
    const slug = String(item.slug || "");
    if (!slug || !fs.existsSync(this.csvPath)) {
      this._appendCsvRow(item);
      return;
    }
    try {
      const text = fs.readFileSync(this.csvPath, "utf8");
      const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
      if (lines.length < 1) {
        this._appendCsvRow(item);
        return;
      }
      const header = lines[0]!.split(",");
      const mapped = this._csvRow(item);
      let found = false;
      const newLines = [lines[0]!];
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i]!.split(",");
        const slugIdx = header.indexOf("slug");
        if (slugIdx >= 0 && cols[slugIdx] === slug) {
          newLines.push(mapped.map(csvEscape).join(","));
          found = true;
        } else {
          newLines.push(lines[i]!);
        }
      }
      if (!found) {
        this._appendCsvRow(item);
        return;
      }
      fs.writeFileSync(this.csvPath, newLines.join("\n") + "\n", "utf8");
    } catch (exc) {
      console.warn("market csv patch failed:", exc);
    }
  }

  appendWindow(args: {
    slug: string;
    win_dir: string | null;
    position: Record<string, number>;
    buys: Record<string, unknown>[];
    saved_at: string;
  }): Record<string, unknown> {
    const { slug, win_dir, position, buys, saved_at } = args;
    const up_sh = Number(position.up_shares || 0);
    const dn_sh = Number(position.dn_shares || 0);
    const up_cost = Number(position.up_cost || 0);
    const dn_cost = Number(position.dn_cost || 0);
    const up_avg = up_sh > 1e-9 ? up_cost / up_sh : null;
    const dn_avg = dn_sh > 1e-9 ? dn_cost / dn_sh : null;
    const cost = up_cost + dn_cost;
    const [result, pnl] = settleFields(win_dir, { up_sh, dn_sh, up_cost, dn_cost });

    const item: Record<string, unknown> = {
      slug,
      saved_at,
      result,
      win_dir: win_dir || "",
      up_shares: up_sh,
      up_avg,
      up_cost,
      up_trigger_avg: up_avg,
      dn_shares: dn_sh,
      dn_avg,
      dn_cost,
      dn_trigger_avg: dn_avg,
      hedge_cnt: 0,
      trades_cnt: buys.length,
      trades: buys,
      fee: 0,
      total_pnl: pnl,
      trigger_pnl: pnl,
      trigger_fee: 0,
      total_cost: cost,
      winner: win_dir || "",
    };
    this._data.list.unshift(item);
    this._data.list = this._data.list.slice(0, 2000);
    const s = this._data.summary;
    s.total = Number(s.total || 0) + 1;
    if (result === "WIN") s.wins = Number(s.wins || 0) + 1;
    if (item.total_pnl != null) s.pnl = Number(s.pnl || 0) + Number(item.total_pnl);
    s.cost = Number(s.cost || 0) + cost;
    s.up_shares = Number(s.up_shares || 0) + up_sh;
    s.dn_shares = Number(s.dn_shares || 0) + dn_sh;
    this._save();
    this._writeMarketJson(item);
    this._appendCsvRow(item);
    return item;
  }

  updateWindowWinner(slug: string, winDir: string): Record<string, unknown> | null {
    if (winDir !== "UP" && winDir !== "DN") return null;
    let item: Record<string, unknown> | undefined;
    for (const cand of this._data.list || []) {
      if (cand.slug === slug) {
        item = cand;
        break;
      }
    }
    if (!item) return null;
    const prevResult = String(item.result || "");
    const prevPnl = item.total_pnl;
    if (prevResult !== "?" && prevResult !== "" && (item.win_dir || item.winner)) {
      return null;
    }

    const [result, pnl] = settleFields(winDir, {
      up_sh: Number(item.up_shares || 0),
      dn_sh: Number(item.dn_shares || 0),
      up_cost: Number(item.up_cost || 0),
      dn_cost: Number(item.dn_cost || 0),
    });
    item.win_dir = winDir;
    item.winner = winDir;
    item.result = result;
    item.total_pnl = pnl;
    item.trigger_pnl = pnl;

    const s = this._data.summary;
    if (prevPnl != null) s.pnl = Number(s.pnl || 0) - Number(prevPnl);
    if (pnl != null) s.pnl = Number(s.pnl || 0) + Number(pnl);
    if (result === "WIN" && prevResult !== "WIN") {
      s.wins = Number(s.wins || 0) + 1;
    }

    this._save();
    this._writeMarketJson(item);
    this._patchCsvRow(item);
    console.info(
      `history late-settle ${slug} winner=${winDir} result=${result} pnl=${pnl}`,
    );
    return item;
  }
}
