/** Thin Polymarket Gamma + CLOB REST helpers for the local signal engine. */

export interface MarketInfo {
  slug: string;
  up_token_id: string;
  down_token_id: string;
  window_start_ts: number;
  end_ts_ms: number;
}

export function currentWindowStart(
  nowTs?: number | null,
  windowSec = 300,
): number {
  const ts = Math.trunc(nowTs ?? Date.now() / 1000);
  return ts - (ts % windowSec);
}

export function slugForWindow(prefix: string, windowStartTs: number): string {
  return `${prefix}-${windowStartTs}`;
}

function parseJsonField(v: unknown): unknown {
  if (typeof v === "string") return JSON.parse(v);
  return v;
}

function extractTokens(gm: Record<string, unknown>): [string, string] | null {
  const ids = parseJsonField(gm.clobTokenIds || "[]") as unknown[];
  const outcomes = parseJsonField(gm.outcomes || "[]") as unknown[];
  if (!ids?.length || !outcomes?.length) return null;
  const labels = outcomes.map((o) => String(o).toLowerCase());
  const upIdx = labels.findIndex((o) => o === "up" || o === "yes");
  const downIdx = labels.findIndex((o) => o === "down" || o === "no");
  if (upIdx < 0 || downIdx < 0) return null;
  return [String(ids[upIdx]), String(ids[downIdx])];
}

export class PolymarketClient {
  gammaBaseUrl: string;
  clobHttpUrl: string;

  constructor(gammaBaseUrl: string, clobHttpUrl: string) {
    this.gammaBaseUrl = gammaBaseUrl.replace(/\/$/, "");
    this.clobHttpUrl = clobHttpUrl.replace(/\/$/, "");
  }

  async close(): Promise<void> {
    /* no persistent session */
  }

  async fetchMarketBySlug(slug: string): Promise<MarketInfo | null> {
    const url = `${this.gammaBaseUrl}/markets/slug/${slug}`;
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!resp.ok) return null;
      const gm = (await resp.json()) as Record<string, unknown>;
      const tokens = extractTokens(gm);
      if (!tokens) return null;
      const [upId, downId] = tokens;
      let endTsMs: number;
      const endRaw = gm.endDate;
      if (endRaw) {
        endTsMs = Date.parse(String(endRaw).replace("Z", "+00:00"));
      } else {
        const ws = Number(slug.split("-").pop());
        endTsMs = (ws + 300) * 1000;
      }
      return {
        slug,
        up_token_id: upId,
        down_token_id: downId,
        window_start_ts: Number(slug.split("-").pop()),
        end_ts_ms: endTsMs,
      };
    } catch (exc) {
      console.debug("gamma fetch failed:", exc);
      return null;
    }
  }

  async resolveCurrent(
    prefix: string,
    windowSec = 300,
  ): Promise<MarketInfo | null> {
    const ws = currentWindowStart(null, windowSec);
    const slug = slugForWindow(prefix, ws);
    const m = await this.fetchMarketBySlug(slug);
    if (m) return m;
    return this.fetchMarketBySlug(slugForWindow(prefix, ws - windowSec));
  }

  async bestAsk(tokenId: string): Promise<number | null> {
    const url = `${this.clobHttpUrl}/book?token_id=${encodeURIComponent(tokenId)}`;
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!resp.ok) return null;
      const j = (await resp.json()) as { asks?: { price: string }[] };
      const asks = j.asks || [];
      if (!asks.length) return null;
      return Math.min(...asks.map((a) => Number(a.price)));
    } catch {
      return null;
    }
  }

  async bestAsks(
    market: MarketInfo,
  ): Promise<{ up_ask: number | null; down_ask: number | null }> {
    const [up, dn] = await Promise.all([
      this.bestAsk(market.up_token_id),
      this.bestAsk(market.down_token_id),
    ]);
    return { up_ask: up, down_ask: dn };
  }

  async fetchPriceToBeat(slug: string): Promise<number | null> {
    const url = `${this.gammaBaseUrl}/events/slug/${slug}`;
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!resp.ok) return null;
      const event = (await resp.json()) as {
        eventMetadata?: { priceToBeat?: unknown };
      };
      const raw = event.eventMetadata?.priceToBeat;
      if (raw == null) return null;
      const px = Number(raw);
      return px > 0 ? px : null;
    } catch (exc) {
      console.debug("gamma event fetch failed:", exc);
      return null;
    }
  }

  async fetchWinner(slug: string): Promise<string | null> {
    const url = `${this.gammaBaseUrl}/markets/slug/${slug}`;
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!resp.ok) return null;
      const gm = (await resp.json()) as Record<string, unknown>;
      const resolved = Boolean(
        gm.closed || gm.umaResolutionStatus || gm.resolved,
      );
      if (!resolved) return null;
      const prices = parseJsonField(gm.outcomePrices || "[]") as unknown[];
      const outcomes = parseJsonField(gm.outcomes || "[]") as unknown[];
      if (!prices?.length || !outcomes?.length || prices.length !== outcomes.length) {
        return null;
      }
      const vals = prices.map((p) => Number(p));
      if (Math.max(...vals) < 0.99) return null;
      const idx = vals.indexOf(Math.max(...vals));
      const label = String(outcomes[idx]).toUpperCase();
      if (label === "UP" || label === "YES") return "UP";
      if (label === "DOWN" || label === "NO" || label === "DN") return "DN";
      return null;
    } catch {
      return null;
    }
  }

  async fetchSettlementMeta(
    slug: string,
  ): Promise<Record<string, number | string> | null> {
    const url = `${this.gammaBaseUrl}/events/slug/${slug}`;
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!resp.ok) return null;
      const event = (await resp.json()) as {
        eventMetadata?: Record<string, unknown>;
      };
      const meta = event.eventMetadata || {};
      const out: Record<string, number | string> = {};
      for (const [key, dest] of [
        ["priceToBeat", "price_to_beat"],
        ["finalPrice", "final_price"],
      ] as const) {
        const raw = meta[key];
        if (raw == null) continue;
        const px = Number(raw);
        if (px > 0) out[dest] = px;
      }
      const ptb = out.price_to_beat;
      const fin = out.final_price;
      if (typeof ptb === "number" && typeof fin === "number") {
        if (fin > ptb) out.winner = "UP";
        else if (fin < ptb) out.winner = "DN";
      }
      return Object.keys(out).length ? out : null;
    } catch (exc) {
      console.debug("gamma settlement meta failed:", exc);
      return null;
    }
  }
}
