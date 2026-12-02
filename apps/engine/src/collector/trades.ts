/**
 * Incremental trades per pool (BUILD_SPEC §6.6 A.3c, ADR 001/002). Each fetch covers [from, to] with to = t0
 * (never beyond t0) and is stored in R2 RAW as one JSONL segment `trades/<pool>/<from>-<to>.jsonl`; the
 * union of a pool's segments (deduplicated by trade id) is its trade history up to `pools.last_trades_ts`.
 */
import type { CoinGeckoClient } from "@rug-actuary/coingecko";
import type { LiquidityEvent, Trade } from "@rug-actuary/core";
import { z } from "zod";
import { LiquidityPage, parseBody, TradesPage, toLiquidityEvent, toTrade } from "./cg";

export const TRADES_PER_PAGE = 300;
/** Per-job page cap (≈ 30k trades). Above it the point is skipped with reason `budget:trades_cap` (ADR 002). */
export const MAX_TRADE_PAGES = 100;
/** Re-fetch overlap so trades indexed late near the previous `to` are not lost (deduplicated by id). */
export const TRADES_OVERLAP_S = 600;
/** First fetch starts slightly before pool creation (ADR 001). */
export const CREATION_LEAD_S = 60;
export const MAX_LIQUIDITY_PAGES = 10;

export class TradesCapExceeded extends Error {
  override name = "TradesCapExceeded";
}

const TradeRow = z.strictObject({
  id: z.string(),
  ts: z.number().int(),
  blockNumber: z.number().int(),
  kind: z.enum(["buy", "sell"]),
  trader: z.string(),
  fromToken: z.string(),
  toToken: z.string(),
  priceFromUsd: z.number().nullable(),
  priceToUsd: z.number().nullable(),
  volumeUsd: z.number().nullable(),
  anomalous: z.boolean(),
});

const prefix = (pool: string) => `trades/${pool}/`;

export async function loadStoredTrades(raw: R2Bucket, pool: string): Promise<Trade[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const list = await raw.list({ prefix: prefix(pool), ...(cursor ? { cursor } : {}) });
    keys.push(...list.objects.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  const byId = new Map<string, Trade>();
  for (const key of keys.sort()) {
    const obj = await raw.get(key);
    if (!obj) continue;
    for (const line of (await obj.text()).split("\n")) {
      if (!line) continue;
      const t = TradeRow.parse(JSON.parse(line));
      byId.set(t.id, t);
    }
  }
  return [...byId.values()];
}

export async function storeTrades(raw: R2Bucket, pool: string, from: number, to: number, trades: readonly Trade[]) {
  const body = trades.map((t) => JSON.stringify(t)).join("\n");
  await raw.put(`${prefix(pool)}${String(from).padStart(10, "0")}-${to}.jsonl`, body, {
    httpMetadata: { contentType: "application/x-ndjson" },
  });
}

/** trades/range [from, to] (unix seconds), all pages. Throws TradesCapExceeded beyond MAX_TRADE_PAGES. */
export async function fetchTradesRange(cg: CoinGeckoClient, pool: string, from: number, to: number): Promise<Trade[]> {
  const out: Trade[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= MAX_TRADE_PAGES) throw new TradesCapExceeded(`more than ${MAX_TRADE_PAGES} trade pages`);
    const res = await cg.request(
      "poolTradesRange",
      {
        address: pool,
        from,
        to,
        include_anomalous: true,
        per_page: TRADES_PER_PAGE,
        ...(cursor ? { cursor } : {}),
      },
      { category: "collector" },
    );
    const body = parseBody(TradesPage, "poolTradesRange", res);
    out.push(...body.data.map(toTrade).filter((t) => t.ts <= to));
    const next = body.meta?.next_cursor ?? null;
    if (!next || body.data.length === 0) return out;
    cursor = next;
  }
}

/** All liquidity events of the pool (newest first, cursor paged); the caller filters to before t0. */
export async function fetchLiquidityEvents(cg: CoinGeckoClient, pool: string): Promise<LiquidityEvent[]> {
  const out: LiquidityEvent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIQUIDITY_PAGES; page++) {
    const res = await cg.request(
      "liquidityEvents",
      { address: pool, per_page: 50, ...(cursor ? { cursor } : {}) },
      { category: "collector" },
    );
    const body = parseBody(LiquidityPage, "liquidityEvents", res);
    out.push(...body.data.map(toLiquidityEvent));
    const next = body.meta?.next_cursor ?? null;
    if (!next || body.data.length === 0) break;
    cursor = next;
  }
  return out;
}
