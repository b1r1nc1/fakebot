/** Local Signal Dashboard — generate P3S or proxy upstream. */

import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import {
  BUY_FIELDS,
  HISTORY_FIELDS,
  OBSERVED_STRATEGY_PARAMS,
  TAKERNER_ENV_MAP,
  TICK_FIELDS,
} from "./schemas.js";
import { loadSettings, projectRoot } from "./settings.js";
import { SignalEngine } from "./signal/engine.js";
import { SseHub } from "./signal/sseHub.js";

const settings = loadSettings();
const STATIC = path.join(projectRoot(), "static");
const hub = new SseHub();
let engine: SignalEngine | null = null;

const app = Fastify({ logger: false });

await app.register(fastifyStatic, {
  root: STATIC,
  prefix: "/static/",
  decorateReply: false,
});

app.get("/", async (_req, reply) => {
  const html = fs.readFileSync(path.join(STATIC, "index.html"));
  return reply.type("text/html").send(html);
});

app.get("/api/meta", async () => {
  return {
    name: "takerner-signal-dash",
    mode: settings.mode,
    upstream: settings.upstream_base_url,
    p3s_source: settings.p3s_source,
    price_feed: {
      venue: settings.btc_price_source,
      futures_venue: settings.futures_venue,
      bybit: {
        ws: settings.bybit_ws_url,
        symbol: settings.bybit_symbol,
        channel: `publicTrade.${settings.bybit_symbol}`,
      },
      okx: {
        ws: settings.okx_ws_url,
        instId: settings.okx_inst_id,
        channel: "trades",
      },
      binance: {
        ws: settings.binance_ws_url,
        symbol: settings.binance_symbol,
        channel: `${(settings.binance_symbol || "BTCUSDT").toLowerCase()}@aggTrade`,
      },
      chainlink: {
        ws: settings.chainlink_ws_url,
        symbol: settings.chainlink_symbol,
        topic: "crypto_prices_chainlink",
      },
    },
    p3s_tape: (() => {
      const v = (settings.futures_venue || "").toLowerCase();
      if (v === "okx") {
        return {
          venue: settings.futures_venue,
          ws: settings.okx_ws_url,
          symbol: settings.okx_inst_id,
        };
      }
      if (v === "binance") {
        return {
          venue: settings.futures_venue,
          ws: settings.binance_ws_url,
          symbol: settings.binance_symbol,
        };
      }
      return {
        venue: settings.futures_venue,
        ws: settings.bybit_ws_url,
        symbol: settings.bybit_symbol,
      };
    })(),
    endpoints: {
      ui: "/",
      replay_sse: "/replay",
      history: "/api/history",
      params: "/api/params",
      paper_overlay: "/api/takerner/paper",
    },
  };
});

app.get("/api/params", async () => {
  return {
    mode: settings.mode,
    local_p3s: {
      mode: settings.p3s_mode,
      window_ms: settings.p3s_window_ms,
      sigmoid_k: settings.p3s_sigmoid_k,
      ema_alpha: settings.p3s_ema_alpha,
      w_ret: settings.p3s_w_ret,
      w_imb: settings.p3s_w_imb,
      open_up: settings.p3s_open_up,
      open_dn: settings.p3s_open_dn,
      cooldown_ms: settings.cooldown_ms,
      clip_shares: settings.clip_shares,
      p3s_source: settings.p3s_source,
    },
    sse_events: [
      "tick",
      "buy",
      "position",
      "stats",
      "btc_infer",
      "new_slug",
      "slug_result",
    ],
    observed_strategy: OBSERVED_STRATEGY_PARAMS,
    takerner_env_map: TAKERNER_ENV_MAP,
    tick_fields: [...TICK_FIELDS],
    buy_fields: [...BUY_FIELDS],
    history_fields: [...HISTORY_FIELDS],
  };
});

app.get("/api/history", async (_req, reply) => {
  if (settings.mode.trim().toLowerCase() === "local" && engine) {
    return engine.history.snapshot();
  }
  const url = settings.upstream_base_url.replace(/\/$/, "") + "/api/history";
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } catch (exc) {
    console.warn("history proxy failed:", exc);
    return reply.code(502).send({
      error: "upstream_history_failed",
      detail: String(exc),
    });
  }
});

app.get<{ Querystring: { limit?: string } }>(
  "/api/takerner/paper",
  async (req) => {
    const limit = Math.max(
      1,
      Math.min(500, Number(req.query.limit || 100) || 100),
    );
    let filePath = settings.takerner_paper_csv
      ? path.resolve(settings.takerner_paper_csv)
      : "";
    if (!filePath || !fs.existsSync(filePath)) {
      const cand = path.join(
        projectRoot(),
        "..",
        "takerner-bot",
        "takerner_paper_trades.csv",
      );
      if (fs.existsSync(cand)) filePath = cand;
    }
    if (!filePath || !fs.existsSync(filePath)) {
      return { rows: [], path: filePath, note: "csv not found" };
    }
    const text = fs.readFileSync(filePath, "utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
    if (lines.length < 2) return { path: filePath, rows: [] };
    const headers = lines[0]!.split(",");
    const rows: Record<string, string>[] = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i]!.split(",");
      const row: Record<string, string> = {};
      for (let j = 0; j < headers.length; j++) {
        row[headers[j]!] = cols[j] ?? "";
      }
      rows.push(row);
    }
    return { path: filePath, rows: rows.slice(-limit) };
  },
);

app.get("/replay", async (req, reply) => {
  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  const isLocal = settings.mode.trim().toLowerCase() === "local";
  if (isLocal) {
    await localEventStream(req.raw, reply.raw);
  } else {
    await proxyEventStream(req.raw, reply.raw);
  }
});

async function localEventStream(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
): Promise<void> {
  const q = hub.subscribe();
  const write = (chunk: string) => {
    if (!res.writableEnded) res.write(chunk);
  };
  try {
    if (hub.latestSlug) {
      write(
        SseHub.format("new_slug", {
          type: "new_slug",
          slug: hub.latestSlug,
        }),
      );
    }
    if (engine) {
      write(
        SseHub.format("position", {
          position: engine.trader.position.toDict(),
        }),
      );
      write(SseHub.format("stats", { ...engine.stats }));
    }
    if (hub.latestTick) write(SseHub.format("tick", hub.latestTick));

    let closed = false;
    req.on("close", () => {
      closed = true;
    });

    while (!closed && !res.writableEnded) {
      const msg = await q.get(15_000);
      if (closed) break;
      if (msg === "timeout") {
        write(": keepalive\n\n");
        continue;
      }
      write(SseHub.format(msg.event, msg.data));
    }
  } finally {
    hub.unsubscribe(q);
    if (!res.writableEnded) res.end();
  }
}

async function proxyEventStream(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
): Promise<void> {
  const upstream =
    settings.upstream_base_url.replace(/\/$/, "") + "/replay";
  try {
    const abort = new AbortController();
    req.on("close", () => abort.abort());
    const resp = await fetch(upstream, {
      headers: {
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      },
      signal: abort.signal,
    });
    if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
    const reader = resp.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded) break;
      res.write(Buffer.from(value));
    }
  } catch (exc) {
    console.warn("SSE proxy error:", exc);
    const name = exc instanceof Error ? exc.constructor.name : "Error";
    if (!res.writableEnded) {
      res.write(`event: error\ndata: {"error":"${name}"}\n\n`);
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
}

async function main(): Promise<void> {
  const shutdown = async (code = 0) => {
    if (engine) {
      await engine.stop();
      engine = null;
    }
    try {
      await app.close();
    } catch {
      /* ignore */
    }
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));

  try {
    await app.listen({ host: settings.host, port: settings.port });
  } catch (err) {
    console.error(err);
    await shutdown(1);
    return;
  }

  if (settings.mode.trim().toLowerCase() === "local") {
    engine = new SignalEngine(settings, hub);
    await engine.start();
    await hub.publish("stats", { ...engine.stats });
  }

  console.info(
    `takerner-signal-dash listening on http://${settings.host}:${settings.port}/`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
