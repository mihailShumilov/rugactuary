/**
 * Incremental trades per pool (BUILD_SPEC §6.6 A.3c, ADR 001/002). Trades are fetched in ascending time chunks
 * [from, to] (to ≤ t0, never beyond t0); each chunk is stored in R2 RAW as one JSONL segment
 * `trades/<pool>/<fetchedAt>-<from>-<to>.jsonl` and `pools.last_trades_ts` advances per chunk, so a retried job resumes.
 * The union of a pool's segments, read in key (= fetch time) order with later segments overriding earlier copies of the same
 * trade id, is its trade history (the most recently fetched copy wins, protocol §4).
 */
import type { CgCategory, CoinGeckoClient } from "@rug-actuary/coingecko";
import type { LiquidityEvent, Trade } from "@rug-actuary/core";
import { z } from "zod";
import { LiquidityPage, parseBody, TradesPage, toLiquidityEvent, toTrade } from "./cg";

export const TRADES_PER_PAGE = 300;
/** Per-job page cap (≈ 30k trades). Above it the point is skipped with reason `budget:trades_cap` (ADR 002). */
export const MAX_TRADE_PAGES = 100;
/**
 * Chunk length for ascending fetches. Each chunk costs ≥ 1 page, so shorter chunks cost credits on every pool;
 * 24 h keeps the overhead at ~1 page per pool lifetime while a failed job loses at most one chunk (ADR 002).
 */
export const TRADE_CHUNK_S = 24 * 3600;
/** Re-fetch overlap so trades indexed late near the previous `to` are not lost (deduplicated by id). */
export const TRADES_OVERLAP_S = 600;
/** First fetch starts slightly before pool creation (ADR 001; protocol §4). */
export const CREATION_LEAD_S = 60;
export const MAX_LIQUIDITY_PAGES = 10;
/**
 * Cap on a pool's stored trade history read into memory (features need the full history since creation, so old
 * segments are never dropped). Above it the point is skipped with `budget:trades_cap`.
 */
export const MAX_STORED_TRADES = 150_000;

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

/** Forward trade segments live under `trades/`; backfill segments under `backfill/trades/` (ADR 007). */
export const FORWARD_TRADES_ROOT = "trades/";
const prefix = (pool: string, root: string) => `${root}${pool}/`;
const pad = (t: number) => String(t).padStart(10, "0");

/** All stored trades of a pool, deduplicated by id (later segments win). */
export async function loadStoredTrades(raw: R2Bucket, pool: string, root = FORWARD_TRADES_ROOT): Promise<Trade[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const list = await raw.list({ prefix: prefix(pool, root), ...(cursor ? { cursor } : {}) });
    keys.push(...list.objects.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  const byId = new Map<string, Trade>();
  let lines = 0;
  for (const key of keys.sort()) {
    const obj = await raw.get(key);
    if (!obj) continue;
    for (const line of (await obj.text()).split("\n")) {
      if (!line) continue;
      if (++lines > MAX_STORED_TRADES) throw new TradesCapExceeded(`more than ${MAX_STORED_TRADES} stored trades`);
      const t = TradeRow.parse(JSON.parse(line));
      byId.delete(t.id); // re-insert so iteration order is "most recently fetched last"
      byId.set(t.id, t);
    }
  }
  // Most recently fetched first: computeFeatures keeps the first copy of an id.
  return [...byId.values()].reverse();
}

/**
 * One segment per fetched chunk. The key starts with the fetch time (unix s) so key order is fetch order and the
 * most recently fetched copy of a trade wins on reload (protocol §4); `from`/`to` keep same-second keys unique.
 */
export async function storeTrades(
  raw: R2Bucket,
  pool: string,
  fetchedAt: number,
  from: number,
  to: number,
  trades: readonly Trade[],
  root = FORWARD_TRADES_ROOT,
): Promise<string> {
  const key = `${prefix(pool, root)}${pad(fetchedAt)}-${pad(from)}-${pad(to)}.jsonl`;
  const body = trades.map((t) => JSON.stringify(t)).join("\n");
  await raw.put(key, body, { httpMetadata: { contentType: "application/x-ndjson" } });
  return key;
}

/**
 * trades/range [from, to] (unix seconds), all pages up to `maxPages`. `complete` is false when the page budget ran
 * out with a cursor still set (the trades fetched so far are returned, so they can be stored).
 */
export async function fetchTradesRange(
  cg: CoinGeckoClient,
  pool: string,
  from: number,
  to: number,
  maxPages: number,
  category: CgCategory = "collector",
): Promise<{ trades: Trade[]; pages: number; complete: boolean; rawKeys: string[] }> {
  const rawKeys: string[] = [];
  const out: Trade[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= maxPages) return { trades: out, pages: page, complete: false, rawKeys };
    const res = await cg.request(
      "poolTradesRange",
      { address: pool, from, to, include_anomalous: true, per_page: TRADES_PER_PAGE, ...(cursor ? { cursor } : {}) },
      { category },
    );
    if (res.meta.rawKey) rawKeys.push(res.meta.rawKey);
    const body = parseBody(TradesPage, "poolTradesRange", res);
    out.push(...body.data.map(toTrade).filter((t) => t.ts <= to));
    const next = body.meta?.next_cursor ?? null;
    if (!next || body.data.length === 0) return { trades: out, pages: page + 1, complete: true, rawKeys };
    cursor = next;
  }
}

/**
 * Fetch [start, t0] in ascending chunks, persisting each chunk and advancing `last_trades_ts` after it.
 * Returns the pages spent. When the job would exceed MAX_TRADE_PAGES, the pages already fetched are stored as a
 * partial segment, `last_trades_ts` advances, and TradesCapExceeded is thrown (the caller marks the pool capped,
 * so its later decision points skip without any call and the gap is never used).
 */
export async function fetchTradesIncremental(
  d: { cg: CoinGeckoClient; raw: R2Bucket; db: D1Database; now: () => number },
  pool: string,
  start: number,
  t0: number,
): Promise<number> {
  let pages = 0;
  for (let from = start; from < t0; ) {
    const to = Math.min(from + TRADE_CHUNK_S, t0);
    const r = await fetchTradesRange(d.cg, pool, from, to, MAX_TRADE_PAGES - pages);
    pages += r.pages;
    await storeTrades(d.raw, pool, d.now(), from, to, r.trades);
    await d.db
      .prepare("UPDATE pools SET last_trades_ts = MAX(COALESCE(last_trades_ts, 0), ?) WHERE pool_address = ?")
      .bind(to, pool)
      .run();
    if (!r.complete) throw new TradesCapExceeded(`more than ${MAX_TRADE_PAGES} trade pages in one job`);
    from = to;
  }
  return pages;
}

/**
 * All liquidity events (newest first, cursor paged). `complete` is false when the page cap stopped paging with a
 * cursor still set (older events unread): lp features are then NaN (protocol §4).
 */
export async function fetchLiquidityEvents(
  cg: CoinGeckoClient,
  pool: string,
  category: CgCategory = "collector",
  maxPages = MAX_LIQUIDITY_PAGES,
): Promise<{ events: LiquidityEvent[]; complete: boolean; rawKeys: string[] }> {
  const events: LiquidityEvent[] = [];
  const rawKeys: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await cg.request(
      "liquidityEvents",
      { address: pool, per_page: 50, ...(cursor ? { cursor } : {}) },
      { category },
    );
    if (res.meta.rawKey) rawKeys.push(res.meta.rawKey);
    const body = parseBody(LiquidityPage, "liquidityEvents", res);
    events.push(...body.data.map(toLiquidityEvent));
    const next = body.meta?.next_cursor ?? null;
    if (!next || body.data.length === 0) return { events, complete: true, rawKeys };
    cursor = next;
  }
  return { events, complete: false, rawKeys };
}
