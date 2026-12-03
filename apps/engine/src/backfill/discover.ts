/**
 * Backfill discovery for one creation-hour slice and DEX (ADR 007).
 *
 * megafilter (sort pool_created_at_desc, no reserve / volume / tx filter: nothing observed after t0 selects pools)
 * with pool_created_hour_min/max bracketing [slice_start, slice_start + 1 h) at call time; every page is read up to
 * `max_slice_pages`. Items are kept when created inside the slice hour and statically in scope (DEX, quote wSOL /
 * USDC by mint, base mint not a major) and not already in the forward `pools` table. The sample is the first `per_slice` candidates ranked by
 * sha256(seed|slice|dex|pool), so it does not depend on listing order. A `done` slice is never listed again.
 *
 * Errors: a budget refusal or a 401 stops the run; a gate rate wait is rethrown so the workflow step retries.
 * Loss probe: a reference hour is listed the same way, nothing is sampled, and the reference pools created in that
 * hour that megafilter no longer returns are counted (megafilter loss, ADR 007). The pilot gate uses the frozen
 * ADR 001 baseline; the forward table is a diagnostic reference.
 */
import { AuthError, BudgetExceeded, type CoinGeckoClient, CoinGeckoHttpError } from "@rug-actuary/coingecko";
import { isMajor, quoteKindOf, sampleBySeed, sha256Hex } from "@rug-actuary/core";
import { ListBody, MegafilterItem, parseBody, stripNetwork } from "../collector/cg";
import type { Log } from "../committer/ports";
import { baselinePools } from "./baseline";
import { type BackfillParams, HOUR } from "./params";

export const MEGAFILTER_PAGE_SIZE = 20;

export type BackfillDeps = {
  db: D1Database;
  raw: R2Bucket;
  cg: CoinGeckoClient;
  now: () => number;
  log: Log;
};

export type SliceResult =
  | { kind: "done"; listed: number; candidates: number; sampled: number; pages: number; truncated: boolean }
  | { kind: "probe"; listed: number; forwardN: number; forwardMissing: number; truncated: boolean }
  | { kind: "skipped_done" }
  | { kind: "stop"; reason: string };

type Listing = {
  seen: Map<string, MegafilterItem>;
  listed: number;
  pages: number;
  truncated: boolean;
  invalid: number;
};

const round3 = (x: number) => Math.round(x * 1000) / 1000;

async function listPage(
  d: BackfillDeps,
  dex: string,
  hourMin: number,
  hourMax: number,
  page: number,
): Promise<{ items: MegafilterItem[]; rawLen: number; invalid: number }> {
  const res = await d.cg.request(
    "megafilterPools",
    {
      networks: "solana",
      dexes: dex,
      sort: "pool_created_at_desc",
      pool_created_hour_min: hourMin,
      pool_created_hour_max: hourMax,
      include: "base_token,quote_token",
      page,
    },
    { category: "backfill" },
  );
  const body = parseBody(ListBody, "megafilterPools", res);
  const items: MegafilterItem[] = [];
  let invalid = 0;
  for (const raw of body.data) {
    const p = MegafilterItem.safeParse(raw);
    if (p.success) items.push(p.data);
    else invalid++;
  }
  return { items, rawLen: body.data.length, invalid };
}

/** List every page of one (hour, DEX) bracket. Budget refusal / 401 → stop; a rate wait is rethrown (step retry). */
async function listSlice(
  d: BackfillDeps,
  p: BackfillParams,
  sliceStart: number,
  dex: string,
  key: string,
): Promise<Listing | { stop: string }> {
  const now = d.now();
  // Fractional ages bracket exactly the slice hour; an API that rejects fractions (HTTP 400) gets an integer
  // bracket instead (wider; the local created_at filter keeps only the slice hour).
  let hourMin = round3(Math.max(0, (now - (sliceStart + HOUR)) / HOUR));
  let hourMax = round3((now - sliceStart) / HOUR);
  const seen = new Map<string, MegafilterItem>();
  let listed = 0;
  let pages = 0;
  let truncated = false;
  let invalid = 0;
  try {
    for (let page = 1; page <= p.max_slice_pages; page++) {
      let r: Awaited<ReturnType<typeof listPage>>;
      try {
        r = await listPage(d, dex, hourMin, hourMax, page);
      } catch (e) {
        if (page === 1 && e instanceof CoinGeckoHttpError && e.status === 400 && !Number.isInteger(hourMin)) {
          hourMin = Math.floor(hourMin);
          hourMax = Math.ceil(hourMax);
          d.log("warn", "backfill.megafilter_fractional_rejected", { slice: key });
          r = await listPage(d, dex, hourMin, hourMax, page);
          pages++;
        } else throw e;
      }
      pages++;
      listed += r.rawLen;
      invalid += r.invalid;
      for (const it of r.items) seen.set(it.attributes.address, it);
      if (r.rawLen < MEGAFILTER_PAGE_SIZE) break;
      if (page === p.max_slice_pages) truncated = true;
    }
  } catch (e) {
    if (e instanceof BudgetExceeded) {
      if (e.scope === "rate_wait") throw e; // the workflow step retries with backoff
      return { stop: `budget:${e.scope}` };
    }
    if (e instanceof AuthError) return { stop: "auth" };
    throw e;
  }
  if (invalid) d.log("warn", "backfill.megafilter_invalid_items", { slice: key, invalid });
  if (truncated) d.log("warn", "backfill.slice_truncated", { slice: key, pages });
  return { seen, listed, pages, truncated, invalid };
}

async function runIsActive(d: BackfillDeps, runId: string): Promise<boolean> {
  const run = await d.db
    .prepare("SELECT status FROM backfill_runs WHERE run_id = ?")
    .bind(runId)
    .first<{ status: string }>();
  return run?.status === "running";
}

export async function discoverSlice(
  d: BackfillDeps,
  runId: string,
  p: BackfillParams,
  sliceStart: number,
  dex: string,
): Promise<SliceResult> {
  const key = `${sliceStart}:${dex}`;
  const prev = await d.db
    .prepare("SELECT status FROM backfill_progress WHERE slice_key = ?")
    .bind(key)
    .first<{ status: string }>();
  if (prev?.status === "done") return { kind: "skipped_done" };
  if (!(await runIsActive(d, runId))) return { kind: "stop", reason: "stop_requested" };
  const now = d.now();
  const l = await listSlice(d, p, sliceStart, dex, key);
  if ("stop" in l) return { kind: "stop", reason: l.stop };
  const { seen, listed, pages, truncated, invalid } = l;

  const candidates: Array<{ item: MegafilterItem; base: string; quote: string; kind: "SOL" | "USDC" }> = [];
  for (const it of seen.values()) {
    const created = it.attributes.pool_created_at;
    if (created < sliceStart || created >= sliceStart + HOUR) continue;
    if (it.relationships.dex.data.id !== dex) continue;
    const base = stripNetwork(it.relationships.base_token.data.id);
    const quote = stripNetwork(it.relationships.quote_token.data.id);
    const kind = quoteKindOf(quote, false); // no rwa_stock pass in the backfill (ADR 007)
    if ((kind !== "SOL" && kind !== "USDC") || isMajor(base)) continue;
    candidates.push({ item: it, base, quote, kind });
  }
  // Pools the forward collector already tracks are never backfilled: the two populations stay disjoint, so no
  // pool can be in a forward fold and a backfill row at once.
  const forward = new Set<string>();
  const addrs = candidates.map((c) => c.item.attributes.address);
  for (let i = 0; i < addrs.length; i += 50) {
    const part = addrs.slice(i, i + 50);
    const rows = await d.db
      .prepare(`SELECT pool_address FROM pools WHERE pool_address IN (${part.map(() => "?").join(",")})`)
      .bind(...part)
      .all<{ pool_address: string }>();
    for (const r of rows.results) forward.add(r.pool_address);
  }
  const chosen = new Set(
    await sampleBySeed(
      addrs.filter((a) => !forward.has(a)),
      `${p.seed}|${sliceStart}|${dex}`,
      p.per_slice,
      sha256Hex,
    ),
  );
  const stmts: D1PreparedStatement[] = [];
  for (const c of candidates) {
    if (!chosen.has(c.item.attributes.address)) continue;
    stmts.push(
      d.db
        .prepare(
          `INSERT OR IGNORE INTO backfill_pools (pool_address, slice_start, dex_id, base_mint, quote_mint, quote_kind,
             created_at, discovered_at, run_id, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .bind(
          c.item.attributes.address,
          sliceStart,
          dex,
          c.base,
          c.quote,
          c.kind,
          c.item.attributes.pool_created_at,
          now,
          runId,
          now,
        ),
    );
  }
  stmts.push(
    d.db
      .prepare(
        `INSERT INTO backfill_progress (slice_key, status, pools, updated_at, run_id, listed, candidates, pages, truncated,
           invalid, kind) VALUES (?, 'done', ?, ?, ?, ?, ?, ?, ?, ?, 'sample')
         ON CONFLICT(slice_key) DO UPDATE SET status = 'done', pools = excluded.pools, updated_at = excluded.updated_at,
           run_id = excluded.run_id, listed = excluded.listed, candidates = excluded.candidates, pages = excluded.pages,
           truncated = excluded.truncated, invalid = excluded.invalid, kind = excluded.kind`,
      )
      .bind(key, chosen.size, now, runId, listed, candidates.length, pages, truncated ? 1 : 0, invalid),
  );
  await d.db.batch(stmts);
  return { kind: "done", listed, candidates: candidates.length, sampled: chosen.size, pages, truncated };
}

/** A probe hour listing more than this is flagged truncated and excluded from the loss gate (pages may be cut). */
export const PROBE_MAX_LISTED = 200;

/**
 * Megafilter-loss probe for one (hour, DEX): list it like a slice, sample nothing, and count the reference pools
 * created in the hour that the listing no longer returns. Reference: the forward `pools` table (`forward`) or the
 * frozen ADR 001 baseline file (`baseline`). Keyed by run, so every run probes again (loss grows with age).
 */
export async function probeSlice(
  d: BackfillDeps,
  runId: string,
  p: BackfillParams,
  sliceStart: number,
  dex: string,
  mode: "forward" | "baseline" = "forward",
): Promise<SliceResult> {
  const key = `probe:${runId}:${mode}:${sliceStart}:${dex}`;
  const prev = await d.db
    .prepare("SELECT status FROM backfill_progress WHERE slice_key = ?")
    .bind(key)
    .first<{ status: string }>();
  if (prev?.status === "done") return { kind: "skipped_done" };
  if (!(await runIsActive(d, runId))) return { kind: "stop", reason: "stop_requested" };
  const l = await listSlice(d, p, sliceStart, dex, key);
  if ("stop" in l) return { kind: "stop", reason: l.stop };
  const reference =
    mode === "baseline"
      ? baselinePools(dex, sliceStart)
      : (
          await d.db
            .prepare("SELECT pool_address FROM pools WHERE dex_id = ? AND created_at >= ? AND created_at < ?")
            .bind(dex, sliceStart, sliceStart + HOUR)
            .all<{ pool_address: string }>()
        ).results.map((r) => r.pool_address);
  const missing = reference.filter((a) => !l.seen.has(a)).length;
  const truncated = l.truncated || l.listed > PROBE_MAX_LISTED;
  const kind = mode === "baseline" ? "probe_baseline" : "probe";
  await d.db
    .prepare(
      `INSERT INTO backfill_progress (slice_key, status, pools, updated_at, run_id, listed, candidates, pages, truncated,
         invalid, kind, forward_n, forward_missing) VALUES (?, 'done', 0, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(slice_key) DO UPDATE SET status = 'done', updated_at = excluded.updated_at, run_id = excluded.run_id,
         listed = excluded.listed, pages = excluded.pages, truncated = excluded.truncated, invalid = excluded.invalid,
         kind = excluded.kind, forward_n = excluded.forward_n, forward_missing = excluded.forward_missing`,
    )
    .bind(key, d.now(), runId, l.listed, l.pages, truncated ? 1 : 0, l.invalid, kind, reference.length, missing)
    .run();
  return { kind: "probe", listed: l.listed, forwardN: reference.length, forwardMissing: missing, truncated };
}
