/**
 * Backfill one sampled pool (ADR 007): point-in-time state at t0 = backfillT0(created, offset) for offsets
 * {1, 6, 24, 72}, scope at t0, F1 features (core backfill.ts / features.ts) and L1-PI labels for 24 / 72 / 168 h.
 *
 * Call pattern (all category `backfill`):
 * 1. one `poolOhlcv` (hour, usd, base, include_empty_intervals, before = this hour): the pre-screen reads only the
 *    six candles closed by each t0; labels read the candles after t0 (never features);
 * 2. for points that pass the pre-screen, `trades/range` from created − 60 s in ascending chunks that end at
 *    each candidate t0 (≤ 24 h each; stored as JSONL segments under `backfill/trades/<pool>/`), then the exact
 *    scope per point from trades ≤ t0. The page cap stops the pass at the last fully read chunk end: points with
 *    t0 at or before it keep their rows, only later points are `trades_cap` (never decided by later activity);
 * 3. for pools with an in-scope point: `tokenInfo` (developer address only) and `liquidity_events` paged to the
 *    end (`max_liq_pages`; beyond it `liq_complete = 0` and lp features are NaN).
 * A pool whose later heads have not matured stays `featured`; a `label_only` run fetches OHLCV again later.
 */
import { AuthError, BudgetExceeded, CoinGeckoHttpError } from "@rug-actuary/coingecko";
import {
  BACKFILL_LABEL_VARIANT,
  backfillFeatures,
  backfillScope,
  backfillT0,
  type Candle,
  candleVolume6h,
  DECISION_OFFSETS_H,
  type DecisionOffsetH,
  FEATURE_VERSION,
  featuresCanonicalJson,
  featuresSha256,
  HEADS_H,
  type HeadH,
  HOUR_S,
  labelBackfillRow,
  parseOhlcvList,
  pointInTimeState,
  type QuoteKind,
  roundSig,
  type Trade,
  windowEnd,
} from "@rug-actuary/core";
import { z } from "zod";
import { parseBody, TokenInfo } from "../collector/cg";
import {
  CREATION_LEAD_S,
  fetchLiquidityEvents,
  fetchTradesRange,
  storeTrades,
  TRADE_CHUNK_S,
} from "../collector/trades";
import { redact } from "../committer/redact";
import type { BackfillDeps } from "./discover";
import { type BackfillParams, MAX_POOL_ERRORS, type OffsetRule } from "./params";

export const BACKFILL_TRADES_ROOT = "backfill/trades/";
const OhlcvBody = z.object({ data: z.object({ attributes: z.object({ ohlcv_list: z.array(z.unknown()) }) }) });

export type PoolResult =
  | { kind: "done" | "featured" | "skipped" | "noop"; reason?: string; inScope?: number; labels?: number }
  | { kind: "stop"; reason: string }
  | { kind: "error"; message: string };

type PoolRow = {
  pool_address: string;
  dex_id: string;
  base_mint: string;
  quote_kind: QuoteKind;
  created_at: number;
  status: "pending" | "featured" | "done" | "skipped";
  developer_address: string | null;
  raw_keys_json: string;
  errors: number;
};
type PointRow = { offset_h: DecisionOffsetH; t0: number; price_t0: number | null };

class OhlcvUnavailable extends Error {
  override name = "OhlcvUnavailable";
}

async function fetchOhlcv(
  d: BackfillDeps,
  pool: string,
  createdAt: number,
): Promise<{ candles: Candle[]; fetchedAt: number; rawKey: string | null }> {
  const before = Math.floor(d.now() / HOUR_S) * HOUR_S;
  const limit = Math.min(1000, Math.max(1, Math.ceil((before - createdAt) / HOUR_S) + 2));
  let res: Awaited<ReturnType<BackfillDeps["cg"]["request"]>>;
  try {
    res = await d.cg.request(
      "poolOhlcv",
      {
        address: pool,
        timeframe: "hour",
        aggregate: 1,
        currency: "usd",
        token: "base",
        include_empty_intervals: true,
        before_timestamp: before,
        limit,
      },
      { category: "backfill" },
    );
  } catch (e) {
    if (e instanceof CoinGeckoHttpError) throw new OhlcvUnavailable(`http_${e.status}`);
    throw e;
  }
  const body = OhlcvBody.safeParse(res.data);
  if (!body.success) throw new OhlcvUnavailable("schema");
  let candles: Candle[];
  try {
    candles = parseOhlcvList(body.data.data.attributes.ohlcv_list);
  } catch {
    throw new OhlcvUnavailable("schema");
  }
  return { candles, fetchedAt: res.meta.fetchedAt, rawKey: res.meta.rawKey };
}

/** Labels for every (point, head) not yet labelled whose window matured before the OHLCV fetch. */
function labelStatements(
  d: BackfillDeps,
  pool: string,
  points: readonly PointRow[],
  have: ReadonlySet<string>,
  ohlcv: { candles: Candle[] | null; fetchedAt: number; rawKey: string | null },
): { stmts: D1PreparedStatement[]; pending: number; written: number } {
  const stmts: D1PreparedStatement[] = [];
  let pending = 0;
  let written = 0;
  for (const p of points) {
    if (p.price_t0 === null) continue;
    for (const h of HEADS_H) {
      if (have.has(`${p.offset_h}:${h}`)) continue;
      const l = labelBackfillRow({
        h,
        t0: p.t0,
        priceRef: p.price_t0,
        candles: ohlcv.candles,
        fetchedAt: ohlcv.fetchedAt,
      });
      if (l.kind === "pending") {
        pending++;
        continue;
      }
      written++;
      const o = l.outcome;
      stmts.push(
        d.db
          .prepare(
            `INSERT OR IGNORE INTO backfill_labels (pool_address, offset_h, h, t0, e, label_version, status, strict_l1,
               death_reason, death_time, end_price_ratio, loss_frac, tail_volume_usd, ohlcv_raw_key, ohlcv_fetched_at,
               labelled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            pool,
            p.offset_h,
            h,
            p.t0,
            l.e,
            BACKFILL_LABEL_VARIANT,
            l.status,
            l.strictL1,
            o.deathReason,
            o.deathTime,
            o.endPriceRatio,
            o.lossFrac,
            o.tailVolumeUsd,
            ohlcv.rawKey,
            ohlcv.fetchedAt,
            d.now(),
          ),
      );
    }
  }
  return { stmts, pending, written };
}

const appendKeys = (json: string, keys: readonly (string | null)[]) =>
  JSON.stringify([...(JSON.parse(json) as string[]), ...keys.filter((k): k is string => k !== null)]);

export async function processBackfillPool(
  d: BackfillDeps,
  runId: string,
  p: BackfillParams,
  rules: ReadonlyMap<number, OffsetRule>,
  address: string,
): Promise<PoolResult> {
  const pool = await d.db
    .prepare(
      `SELECT pool_address, dex_id, base_mint, quote_kind, created_at, status, developer_address, raw_keys_json, errors
       FROM backfill_pools WHERE pool_address = ?`,
    )
    .bind(address)
    .first<PoolRow>();
  if (!pool || pool.status === "done" || pool.status === "skipped") return { kind: "noop" };
  const run = await d.db
    .prepare("SELECT status FROM backfill_runs WHERE run_id = ?")
    .bind(runId)
    .first<{ status: string }>();
  if (run?.status !== "running") return { kind: "stop", reason: "stop_requested" };
  try {
    return pool.status === "pending" ? await firstPass(d, p, rules, pool) : await labelPass(d, pool);
  } catch (e) {
    if (e instanceof BudgetExceeded) {
      if (e.scope === "rate_wait") return { kind: "error", message: "rate_wait" };
      return { kind: "stop", reason: `budget:${e.scope}` };
    }
    if (e instanceof AuthError) return { kind: "stop", reason: "auth" };
    const message = e instanceof Error ? redact(e.message).slice(0, 200) : "unknown";
    const row = await d.db
      .prepare("UPDATE backfill_pools SET errors = errors + 1, updated_at = ? WHERE pool_address = ? RETURNING errors")
      .bind(d.now(), address)
      .first<{ errors: number }>();
    d.log("error", "backfill.pool_error", { pool: address, error: e instanceof Error ? e.name : "unknown", message });
    if ((row?.errors ?? MAX_POOL_ERRORS) >= MAX_POOL_ERRORS) {
      const reason = e instanceof OhlcvUnavailable ? `ohlcv:${e.message}` : "job_error";
      await skipPool(d, address, reason);
      return { kind: "skipped", reason };
    }
    return { kind: "error", message };
  }
}

async function skipPool(d: BackfillDeps, address: string, reason: string) {
  await d.db
    .prepare("UPDATE backfill_pools SET status = 'skipped', reason = ?, updated_at = ? WHERE pool_address = ?")
    .bind(reason, d.now(), address)
    .run();
}

async function firstPass(
  d: BackfillDeps,
  p: BackfillParams,
  rules: ReadonlyMap<number, OffsetRule>,
  pool: PoolRow,
): Promise<PoolResult> {
  const addr = pool.pool_address;
  const ohlcv = await fetchOhlcv(d, addr, pool.created_at);
  const rawKeys: Array<string | null> = [ohlcv.rawKey];

  // Points whose 24 h head matured before the OHLCV fetch; younger ones are recorded as not_matured.
  const offsets = DECISION_OFFSETS_H.map((o) => ({ o, t0: backfillT0(pool.created_at, o) }));
  const matured = (t0: number) => windowEnd(t0, 24) + HOUR_S <= ohlcv.fetchedAt;
  const pre = offsets.map(({ o, t0 }) => {
    const rule = rules.get(o) ?? { available: false, minVol6hUsd: null, json: "null" };
    const cv = candleVolume6h(ohlcv.candles, t0);
    const prescreenMin = rule.minVol6hUsd === null ? 0 : p.prescreen_frac * rule.minVol6hUsd;
    const reason = !matured(t0)
      ? "not_matured"
      : ohlcv.candles.length === 0
        ? "ohlcv_empty"
        : !rule.available
          ? "proxy_unavailable"
          : cv > 0 && cv >= prescreenMin
            ? null
            : "prescreen";
    return { o, t0, cv, rule, reason: reason as string | null };
  });
  const candidates = pre.filter((x) => x.reason === null);

  // Trades: ascending chunks from created − 60 s that end at each candidate t0 (≤ 24 h each), page-capped per
  // pool. `coveredTo` is the end of the last fully read chunk: every trade ≤ coveredTo is in hand.
  let trades: Trade[] = [];
  let pages = 0;
  let coveredTo = pool.created_at - CREATION_LEAD_S;
  let capped = false;
  const ends = [...new Set(candidates.map((c) => c.t0))].sort((a, b) => a - b);
  chunks: for (const end of ends) {
    while (coveredTo < end) {
      const to = Math.min(coveredTo + TRADE_CHUNK_S, end);
      const r = await fetchTradesRange(d.cg, addr, coveredTo, to, p.max_trade_pages - pages, "backfill");
      pages += r.pages;
      rawKeys.push(...r.rawKeys);
      if (!r.complete) {
        // Newest-first paging stopped inside this chunk: its oldest trades are unread, so nothing after
        // coveredTo is used (the partial pages stay in R2 RAW through their raw keys only).
        capped = true;
        break chunks;
      }
      rawKeys.push(await storeTrades(d.raw, addr, d.now(), coveredTo, to, r.trades, BACKFILL_TRADES_ROOT));
      trades = trades.concat(r.trades);
      coveredTo = to;
    }
  }
  // Chunks share their boundary second: keep one copy per trade id (the most recently fetched one).
  const ids = new Set<string>();
  trades = trades.reverse().filter((t) => !ids.has(t.id) && ids.add(t.id) !== undefined);
  for (const c of candidates) if (c.t0 > coveredTo) c.reason = "trades_cap";
  if (capped) d.log("warn", "backfill.trades_cap", { pool: addr, pages, covered_to: coveredTo });

  const scoped = candidates
    .filter((c) => c.reason === null)
    .map((c) => {
      const state = pointInTimeState(trades, pool.base_mint, c.t0);
      const scope = backfillScope({
        dex: pool.dex_id,
        quote: pool.quote_kind,
        baseMint: pool.base_mint,
        createdAt: pool.created_at,
        state,
        minVol6hUsd: c.rule.minVol6hUsd,
      });
      return { ...c, state, scope };
    });
  const inScope = scoped.filter((s) => s.scope.inScope);

  let developer: string | null = pool.developer_address;
  let liq: Awaited<ReturnType<typeof fetchLiquidityEvents>> = { events: [], complete: true, rawKeys: [] };
  if (inScope.length) {
    try {
      const res = await d.cg.request("tokenInfo", { mint: pool.base_mint }, { category: "backfill" });
      rawKeys.push(res.meta.rawKey);
      // Only the deployer address (immutable) is used; category / launchpad fields are current state (ADR 007).
      developer = parseBody(TokenInfo, "tokenInfo", res).data.attributes.developer_address ?? null;
    } catch (e) {
      if (!(e instanceof CoinGeckoHttpError && e.status === 404)) throw e;
    }
    liq = await fetchLiquidityEvents(d.cg, addr, "backfill", p.max_liq_pages);
    rawKeys.push(...liq.rawKeys);
    if (!liq.complete) d.log("warn", "backfill.liq_capped", { pool: addr, pages: p.max_liq_pages });
  }

  const now = d.now();
  const stmts: D1PreparedStatement[] = [];
  const points: PointRow[] = [];
  for (const x of pre) {
    const s = scoped.find((y) => y.o === x.o);
    let fJson: string | null = null;
    let fSha: string | null = null;
    let price: number | null = null;
    if (s?.scope.inScope && s.state.priceT0 !== null) {
      const v = backfillFeatures({
        t0: x.t0,
        offsetH: x.o,
        createdAt: pool.created_at,
        dex: pool.dex_id,
        quote: pool.quote_kind,
        baseMint: pool.base_mint,
        developer,
        trades,
        liquidityEvents: liq.events,
        liquidityComplete: liq.complete,
      });
      fJson = featuresCanonicalJson(v);
      fSha = await featuresSha256(v);
      price = roundSig(s.state.priceT0);
      points.push({ offset_h: x.o, t0: x.t0, price_t0: price });
    }
    stmts.push(
      d.db
        .prepare(
          `INSERT OR REPLACE INTO backfill_points (pool_address, offset_h, t0, in_scope, scope_reason, trades_6h,
             vol_6h_usd, candle_vol_6h_usd, price_t0, feature_version, features_json, features_sha256, proxy_json,
             computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          addr,
          x.o,
          x.t0,
          fJson ? 1 : 0,
          x.reason ?? s?.scope.reason ?? null,
          s?.state.trades6h ?? null,
          s ? Math.round(s.state.vol6hUsd * 1e6) / 1e6 : null,
          Math.round(x.cv * 1e6) / 1e6,
          price,
          fJson ? FEATURE_VERSION : null,
          fJson,
          fSha,
          x.rule.json,
          now,
        ),
    );
  }
  const labels = labelStatements(d, addr, points, new Set(), ohlcv);
  const status = labels.pending > 0 ? "featured" : "done";
  stmts.push(...labels.stmts);
  stmts.push(
    d.db
      .prepare(
        `UPDATE backfill_pools SET status = ?, reason = ?, developer_address = ?, trades_pages = ?, liq_complete = ?,
           raw_keys_json = ?, updated_at = ? WHERE pool_address = ? AND status = 'pending'`,
      )
      .bind(
        status,
        capped ? "trades_cap_partial" : null,
        developer,
        pages,
        inScope.length ? (liq.complete ? 1 : 0) : null,
        appendKeys(pool.raw_keys_json, rawKeys),
        now,
        addr,
      ),
  );
  await d.db.batch(stmts);
  return { kind: status, inScope: points.length, labels: labels.written };
}

/** Later run: label heads that matured since the first pass (one OHLCV call). */
async function labelPass(d: BackfillDeps, pool: PoolRow): Promise<PoolResult> {
  const addr = pool.pool_address;
  const points = (
    await d.db
      .prepare(
        "SELECT offset_h, t0, price_t0 FROM backfill_points WHERE pool_address = ? AND in_scope = 1 ORDER BY offset_h",
      )
      .bind(addr)
      .all<PointRow>()
  ).results;
  const have = new Set(
    (
      await d.db
        .prepare("SELECT offset_h, h FROM backfill_labels WHERE pool_address = ?")
        .bind(addr)
        .all<{ offset_h: number; h: HeadH }>()
    ).results.map((r) => `${r.offset_h}:${r.h}`),
  );
  const due = points.some((pt) =>
    HEADS_H.some((h) => !have.has(`${pt.offset_h}:${h}`) && windowEnd(pt.t0, h) + HOUR_S <= d.now()),
  );
  if (!due) return { kind: "featured", reason: "not_matured" };
  let ohlcv: { candles: Candle[] | null; fetchedAt: number; rawKey: string | null };
  try {
    ohlcv = await fetchOhlcv(d, addr, pool.created_at);
  } catch (e) {
    if (!(e instanceof OhlcvUnavailable)) throw e;
    // One attempt per head (ADR 007): a failed series makes the matured heads `unresolvable: ohlcv`.
    ohlcv = { candles: null, fetchedAt: d.now(), rawKey: null };
  }
  const labels = labelStatements(d, addr, points, have, ohlcv);
  const status = labels.pending > 0 ? "featured" : "done";
  await d.db.batch([
    ...labels.stmts,
    d.db
      .prepare("UPDATE backfill_pools SET status = ?, raw_keys_json = ?, updated_at = ? WHERE pool_address = ?")
      .bind(status, appendKeys(pool.raw_keys_json, [ohlcv.rawKey]), d.now(), addr),
  ]);
  return { kind: status, labels: labels.written };
}
