/**
 * Forward collector, collect cron tick (BUILD_SPEC §6.6 A, protocol P1 §2–§3, ADR 002).
 *
 * 1. discover new pools (megafilter, newest first) → pools + decision_points at created_at + {1, 6, 24, 72} h;
 * 2. due decision points: `late` without any call if now − due_at > 30 min, else one pools/multi snapshot
 *    (t0 = its fetch time), a cheap prefilter, and a PoolJob for the survivors;
 * 3. reserve observations at label window ends (`end` in [e, e + 2 h], `recheck` in [e + 24 h, e + 26 h]);
 * 4. sweep queued points whose job can no longer be committed in time.
 * Each step is isolated: a failure is logged and the next step still runs.
 */
import { AuthError, BudgetExceeded, type CoinGeckoClient } from "@rug-actuary/coingecko";
import {
  COMMIT_WINDOW_S,
  DECISION_OFFSETS_H,
  isMajor,
  isScopeDex,
  MIN_RESERVE_USD,
  type QuoteKind,
  quoteKindOf,
  type TokenLabel,
  tokenLabelsFromIncluded,
} from "@rug-actuary/core";
import type { Log } from "../committer/ports";
import { redact } from "../committer/redact";
import { PoolJob } from "../consumer/pool-job";
import { ListBody, MegafilterItem, makeClient, PoolsMultiItem, parseBody, stripNetwork } from "./cg";

export const DISCOVERY_DEXES = "pumpswap,meteora-damm-v2";
export const DISCOVERY_MAX_PAGES = 10;
export const MEGAFILTER_PAGE_SIZE = 20;
/** Protocol P1 §2: a point with t0 − due_at > 30 min is `skipped: late`. */
export const LATE_AFTER_S = 1800;
export const POOLS_MULTI_MAX = 50;
export const DUE_LIMIT = 2000;
/** Committer send margin (committer.ts SEND_MARGIN_S): a queued job older than this can no longer commit. */
export const QUEUED_STALE_S = COMMIT_WINDOW_S - 300;
export const END_WINDOW_S = 2 * 3600;
export const RECHECK_FROM_S = 24 * 3600;
export const RECHECK_TO_S = 26 * 3600;

export type CollectDeps = {
  db: D1Database;
  queue: Queue;
  cg: CoinGeckoClient;
  now: () => number;
  log: Log;
  /** MODEL_HASH (recorded on every processed point). Null: snapshot only, no PoolJobs. */
  modelHash: string | null;
};

export type CollectSummary = {
  discovered: number;
  due: number;
  late: number;
  snapshotted: number;
  notFound: number;
  prefiltered: number;
  enqueued: number;
  observed: number;
  rechecked: number;
  swept: number;
};

const errFields = (e: unknown) => ({
  error: e instanceof Error ? e.name : "unknown",
  message: e instanceof Error ? redact(e.message).slice(0, 200) : null,
});

const chunk = <T>(xs: readonly T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

async function runBatch(db: D1Database, stmts: D1PreparedStatement[]): Promise<D1Result[]> {
  const out: D1Result[] = [];
  for (const part of chunk(stmts, 100)) out.push(...(await db.batch(part)));
  return out;
}

// ---------------- 1. discovery ----------------

type Discovered = { item: MegafilterItem; rwa: boolean };

async function megafilterPass(
  d: CollectDeps,
  rwa: boolean,
  labels: Map<string, TokenLabel>,
): Promise<MegafilterItem[]> {
  const found: MegafilterItem[] = [];
  for (let page = 1; page <= DISCOVERY_MAX_PAGES; page++) {
    const res = await d.cg.request(
      "megafilterPools",
      {
        networks: "solana",
        dexes: DISCOVERY_DEXES,
        sort: "pool_created_at_desc",
        pool_created_hour_max: 2,
        include: "base_token,quote_token",
        page,
        ...(rwa ? { quote_token_preset: "rwa_stock" as const } : {}),
      },
      { category: "collector" },
    );
    const body = parseBody(ListBody, "megafilterPools", res);
    for (const [mint, label] of tokenLabelsFromIncluded((res.data as { included?: unknown }).included))
      labels.set(mint, label);
    const items: MegafilterItem[] = [];
    let invalid = 0;
    for (const raw of body.data) {
      const p = MegafilterItem.safeParse(raw);
      if (p.success) items.push(p.data);
      else invalid++;
    }
    if (invalid) d.log("warn", "collector.megafilter_invalid_items", { invalid, page, rawKey: res.meta.rawKey });
    found.push(...items);
    if (body.data.length < MEGAFILTER_PAGE_SIZE) break;
    const known = await knownPools(
      d.db,
      items.map((i) => i.attributes.address),
    );
    if (known.size > 0) break; // newest first: everything after a known pool was seen before
  }
  return found;
}

async function knownPools(db: D1Database, addrs: readonly string[]): Promise<Set<string>> {
  const known = new Set<string>();
  for (const part of chunk(addrs, 50)) {
    if (part.length === 0) continue;
    const rows = await db
      .prepare(`SELECT pool_address FROM pools WHERE pool_address IN (${part.map(() => "?").join(",")})`)
      .bind(...part)
      .all<{ pool_address: string }>();
    for (const r of rows.results) known.add(r.pool_address);
  }
  return known;
}

export async function discover(d: CollectDeps): Promise<number> {
  const now = d.now();
  // The rwa_stock pass marks tokenized-stock quotes (scope item 2); it runs first so new pools get the right kind.
  const labels = new Map<string, TokenLabel>();
  const rwaItems = await megafilterPass(d, true, labels);
  const mainItems = await megafilterPass(d, false, labels);
  const rwaSet = new Set(rwaItems.map((i) => i.attributes.address));
  const byAddr = new Map<string, Discovered>();
  for (const item of [...mainItems, ...rwaItems])
    byAddr.set(item.attributes.address, { item, rwa: rwaSet.has(item.attributes.address) });

  const stmts: D1PreparedStatement[] = [];
  for (const { item, rwa } of byAddr.values()) {
    const a = item.attributes;
    const quoteMint = stripNetwork(item.relationships.quote_token.data.id);
    const kind: QuoteKind = quoteKindOf(quoteMint, rwa);
    const baseMint = stripNetwork(item.relationships.base_token.data.id);
    const label = labels.get(baseMint);
    stmts.push(
      d.db
        .prepare(
          `INSERT INTO pools (pool_address, dex_id, base_mint, quote_mint, quote_kind, created_at, first_seen_at, source,
             base_name, base_symbol)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'forward', ?, ?)
           ON CONFLICT (pool_address) DO UPDATE SET
             quote_kind = CASE WHEN excluded.quote_kind = 'RWA_STOCK' AND pools.quote_kind = 'OTHER'
               THEN 'RWA_STOCK' ELSE pools.quote_kind END,
             base_name = COALESCE(pools.base_name, excluded.base_name),
             base_symbol = COALESCE(pools.base_symbol, excluded.base_symbol)`,
        )
        .bind(
          a.address,
          stripNetwork(item.relationships.dex.data.id),
          baseMint,
          quoteMint,
          kind,
          a.pool_created_at,
          now,
          label?.name ?? null,
          label?.symbol ?? null,
        ),
    );
    for (const off of DECISION_OFFSETS_H)
      stmts.push(
        d.db
          .prepare(
            "INSERT OR IGNORE INTO decision_points (pool_address, offset_h, due_at, status) VALUES (?, ?, ?, 'pending')",
          )
          .bind(a.address, off, a.pool_created_at + off * 3600),
      );
  }
  const before = await d.db.prepare("SELECT COUNT(*) AS n FROM pools").first<{ n: number }>();
  await runBatch(d.db, stmts);
  const after = await d.db.prepare("SELECT COUNT(*) AS n FROM pools").first<{ n: number }>();
  return (after?.n ?? 0) - (before?.n ?? 0);
}

// ---------------- 2. due decision points ----------------

type DueRow = {
  pool_address: string;
  offset_h: number;
  due_at: number;
  dex_id: string;
  base_mint: string;
  quote_kind: QuoteKind;
};

/**
 * Exact scope items decidable from the snapshot and static pool data, in protocol §2 order (1 dex, 2 quote,
 * 5 reserve, 6 majors). No activity pre-screen: item 4 is counted from trades/range in the job (ADR 002).
 * Returns the skip reason or null (enqueue).
 */
export function prefilter(
  p: { dex_id: string; base_mint: string; quote_kind: QuoteKind },
  snap: { reserve: number | null },
): string | null {
  if (!isScopeDex(p.dex_id)) return "scope:dex";
  if (p.quote_kind === "OTHER") return "scope:quote";
  if (snap.reserve === null || !(snap.reserve >= MIN_RESERVE_USD)) return "scope:reserve"; // item 5 is exact here
  if (isMajor(p.base_mint)) return "scope:major";
  return null;
}

/** Addresses present in a pools/multi body, read from the raw items (attributes.address, else id). */
export function rawAddresses(data: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const raw of data) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as { id?: unknown; attributes?: { address?: unknown } };
    if (typeof r.attributes?.address === "string") out.add(r.attributes.address);
    else if (typeof r.id === "string") out.add(r.id.replace(/^solana_/, ""));
  }
  return out;
}

const skipPoint = (
  d: CollectDeps,
  pool: string,
  off: number,
  reason: string,
  t0: number | null,
  snapId: number | null,
) =>
  d.db
    .prepare(
      "UPDATE decision_points SET status = 'skipped', reason = ?, t0 = ?, snapshot_id = ?, model_hash = ? WHERE pool_address = ? AND offset_h = ? AND status = 'pending'",
    )
    .bind(reason, t0, snapId, d.modelHash, pool, off);

export async function processDuePoints(d: CollectDeps, s: CollectSummary): Promise<void> {
  const now = d.now();
  const due = (
    await d.db
      .prepare(
        `SELECT dp.pool_address, dp.offset_h, dp.due_at, p.dex_id, p.base_mint, p.quote_kind
         FROM decision_points dp JOIN pools p ON p.pool_address = dp.pool_address
         WHERE dp.status = 'pending' AND dp.due_at <= ? ORDER BY dp.due_at LIMIT ?`,
      )
      .bind(now, DUE_LIMIT)
      .all<DueRow>()
  ).results;
  s.due += due.length;
  const late = due.filter((r) => now - r.due_at > LATE_AFTER_S);
  const live = due.filter((r) => now - r.due_at <= LATE_AFTER_S);
  if (late.length) {
    await runBatch(
      d.db,
      late.map((r) => skipPoint(d, r.pool_address, r.offset_h, "late", null, null)),
    );
    s.late += late.length;
  }

  const addrs = [...new Set(live.map((r) => r.pool_address))];
  for (const part of chunk(addrs, POOLS_MULTI_MAX)) {
    let res: Awaited<ReturnType<CoinGeckoClient["request"]>>;
    try {
      res = await d.cg.request("poolsMulti", { addresses: part }, { category: "collector" });
    } catch (e) {
      // Points stay pending; the next tick retries them until they turn late.
      d.log("error", "collector.snapshot_failed", { n: part.length, ...errFields(e) });
      if (e instanceof BudgetExceeded || e instanceof AuthError) return; // the rest of the step would fail alike
      continue;
    }
    const t0 = res.meta.fetchedAt;
    const body = parseBody(ListBody, "poolsMulti", res);
    const present = rawAddresses(body.data);
    const items = new Map<string, PoolsMultiItem>();
    for (const raw of body.data) {
      const p = PoolsMultiItem.safeParse(raw);
      if (p.success) items.set(p.data.attributes.address, p.data);
    }
    const rows = live.filter((r) => part.includes(r.pool_address));
    const jobs: PoolJob[] = [];
    for (const r of rows) {
      const item = items.get(r.pool_address);
      if (!item) {
        // Absent only if the raw body does not list it; a parse problem is never "not found".
        const invalid = present.has(r.pool_address);
        if (invalid)
          d.log("error", "collector.snapshot_item_invalid", { pool: r.pool_address, rawKey: res.meta.rawKey });
        await skipPoint(d, r.pool_address, r.offset_h, invalid ? "snapshot_invalid" : "not_found", t0, null).run();
        if (invalid) s.prefiltered++;
        else s.notFound++;
        continue;
      }
      const a = item.attributes;
      const txH6 = a.transactions?.h6 ? a.transactions.h6.buys + a.transactions.h6.sells : null;
      const txH1 = a.transactions?.h1 ? a.transactions.h1.buys + a.transactions.h1.sells : null;
      const snap = await d.db
        .prepare(
          `INSERT INTO snapshots (pool_address, ts, price_usd, reserve_usd, vol_h1, vol_h24, tx_h1, locked_liq_pct,
             offset_h, vol_h6, tx_h6, raw_keys)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .bind(
          r.pool_address,
          t0,
          a.base_token_price_usd,
          a.reserve_in_usd,
          a.volume_usd?.h1 ?? null,
          a.volume_usd?.h24 ?? null,
          txH1,
          a.locked_liquidity_percentage,
          r.offset_h,
          a.volume_usd?.h6 ?? null,
          txH6,
          JSON.stringify(res.meta.rawKey ? [res.meta.rawKey] : []),
        )
        .first<{ id: number }>();
      const snapId = snap?.id ?? null;
      s.snapshotted++;
      // Protocol P1 §2 uses t0 (the snapshot time), not the tick time, for the late rule.
      const reason =
        t0 - r.due_at > LATE_AFTER_S
          ? "late"
          : (prefilter(r, { reserve: a.reserve_in_usd }) ?? (d.modelHash ? null : "no_model"));
      if (reason !== null || snapId === null) {
        await skipPoint(d, r.pool_address, r.offset_h, reason ?? "snapshot_error", t0, snapId).run();
        if (reason === "late") s.late++;
        else s.prefiltered++;
        continue;
      }
      await d.db
        .prepare(
          "UPDATE decision_points SET status = 'queued', t0 = ?, snapshot_id = ?, model_hash = ? WHERE pool_address = ? AND offset_h = ? AND status = 'pending'",
        )
        .bind(t0, snapId, d.modelHash, r.pool_address, r.offset_h)
        .run();
      jobs.push(
        PoolJob.parse({ pool: r.pool_address, offset_h: r.offset_h, t0, snapshot_id: snapId, mode: "forward" }),
      );
    }
    for (const msgs of chunk(jobs, 100)) {
      if (msgs.length) await d.queue.sendBatch(msgs.map((body) => ({ body, contentType: "json" as const })));
    }
    s.enqueued += jobs.length;
  }
}

// ---------------- 3. reserve observations ----------------

/** e = floor_to_hour(s + h·3600) in SQL, for committed predictions of confirmed batches. */
const E_SQL = "((b.block_time + p.h * 3600) / 3600) * 3600";

export async function observeReserves(d: CollectDeps, s: CollectSummary): Promise<void> {
  const now = d.now();
  const endRows = (
    await d.db
      .prepare(
        `SELECT DISTINCT p.pool_address AS pool, ${E_SQL} AS e
         FROM predictions p JOIN batches b ON b.batch_id = p.batch_id
         WHERE p.status = 'committed' AND b.status = 'confirmed' AND b.block_time IS NOT NULL
           AND ${E_SQL} <= ?1 AND ${E_SQL} + ${END_WINDOW_S} >= ?1
           AND NOT EXISTS (SELECT 1 FROM reserve_observations o
                           WHERE o.pool_address = p.pool_address AND o.e = ${E_SQL} AND o.kind = 'end')`,
      )
      .bind(now)
      .all<{ pool: string; e: number }>()
  ).results;
  const recheckRows = (
    await d.db
      .prepare(
        `SELECT o.pool_address AS pool, o.e AS e FROM reserve_observations o
         WHERE o.kind = 'end' AND o.present = 0 AND o.e + ${RECHECK_FROM_S} <= ?1 AND o.e + ${RECHECK_TO_S} >= ?1
           AND NOT EXISTS (SELECT 1 FROM reserve_observations r
                           WHERE r.pool_address = o.pool_address AND r.e = o.e AND r.kind = 'recheck')`,
      )
      .bind(now)
      .all<{ pool: string; e: number }>()
  ).results;
  s.observed += await observe(d, endRows, "end");
  s.rechecked += await observe(d, recheckRows, "recheck");
}

async function observe(d: CollectDeps, rows: { pool: string; e: number }[], kind: "end" | "recheck"): Promise<number> {
  const [from, to] = kind === "end" ? [0, END_WINDOW_S] : [RECHECK_FROM_S, RECHECK_TO_S];
  let n = 0;
  const addrs = [...new Set(rows.map((r) => r.pool))];
  for (const part of chunk(addrs, POOLS_MULTI_MAX)) {
    let res: Awaited<ReturnType<CoinGeckoClient["request"]>>;
    try {
      res = await d.cg.request("poolsMulti", { addresses: part }, { category: "collector" });
    } catch (e) {
      // No row is written: the next tick retries while the window is open.
      d.log("error", "collector.observation_failed", { kind, n: part.length, ...errFields(e) });
      if (e instanceof BudgetExceeded || e instanceof AuthError) return n;
      continue;
    }
    const at = res.meta.fetchedAt;
    const body = parseBody(ListBody, "poolsMulti", res);
    // Presence comes from the raw body; an item that fails to parse is present with reserve null (logged).
    const present = rawAddresses(body.data);
    const reserves = new Map<string, number | null>();
    for (const raw of body.data) {
      const p = PoolsMultiItem.safeParse(raw);
      if (p.success) reserves.set(p.data.attributes.address, p.data.attributes.reserve_in_usd);
    }
    for (const a of present)
      if (!reserves.has(a)) d.log("error", "collector.observation_item_invalid", { pool: a, rawKey: res.meta.rawKey });
    const stmts: D1PreparedStatement[] = [];
    for (const r of rows.filter((x) => part.includes(x.pool))) {
      // Never record outside the protocol window (the fetch itself may have taken time).
      if (at < r.e + from || at > r.e + to) continue;
      const isPresent = present.has(r.pool);
      // INSERT OR IGNORE: the first successful response in the window is the observation; never overwritten.
      stmts.push(
        d.db
          .prepare(
            `INSERT OR IGNORE INTO reserve_observations (pool_address, e, kind, observed_at, present, reserve_usd, raw_key)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            r.pool,
            r.e,
            kind,
            at,
            isPresent ? 1 : 0,
            isPresent ? (reserves.get(r.pool) ?? null) : null,
            res.meta.rawKey,
          ),
      );
    }
    await runBatch(d.db, stmts);
    n += stmts.length;
  }
  return n;
}

// ---------------- 4. sweep ----------------

/** Queued points whose job never finished: past the send deadline they can never be committed. */
export async function sweepStale(d: Pick<CollectDeps, "db" | "now">): Promise<number> {
  const res = await d.db
    .prepare(
      "UPDATE decision_points SET status = 'skipped', reason = 'job_timeout' WHERE status = 'queued' AND t0 + ? < ?",
    )
    .bind(QUEUED_STALE_S, d.now())
    .run();
  return res.meta.changes ?? 0;
}

/**
 * Tick while the CoinGecko key is rejected: no call, but overdue points are still closed as `late` (protocol P1 §2), as
 * the normal tick would. Otherwise they would pile up and, being oldest first, block live points after the key is back.
 */
export async function outageTick(
  d: Pick<CollectDeps, "db" | "now" | "modelHash">,
): Promise<{ late: number; swept: number }> {
  const late = await d.db
    .prepare(
      `UPDATE decision_points SET status = 'skipped', reason = 'late', model_hash = ?1
       WHERE status = 'pending' AND rowid IN (
         SELECT rowid FROM decision_points WHERE status = 'pending' AND due_at < ?2 ORDER BY due_at LIMIT ${DUE_LIMIT})`,
    )
    .bind(d.modelHash, d.now() - LATE_AFTER_S)
    .run();
  return { late: late.meta.changes ?? 0, swept: await sweepStale(d) };
}

export async function collectTick(d: CollectDeps): Promise<CollectSummary> {
  const s: CollectSummary = {
    discovered: 0,
    due: 0,
    late: 0,
    snapshotted: 0,
    notFound: 0,
    prefiltered: 0,
    enqueued: 0,
    observed: 0,
    rechecked: 0,
    swept: 0,
  };
  const step = async (name: string, f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      d.log("error", `collector.${name}_failed`, errFields(e));
    }
  };
  // Observations first: their windows are the tightest and they are cheap.
  await step("observe", () => observeReserves(d, s));
  await step("discover", async () => {
    s.discovered = await discover(d);
  });
  await step("due", () => processDuePoints(d, s));
  await step("sweep", async () => {
    s.swept = await sweepStale(d);
  });
  return s;
}

export type CollectEnvOptions = { fetchImpl?: typeof fetch; now?: () => number; log?: Log };

/** Wires Worker env → collector deps. The cron may wait on the gate (≤ 60 s), unlike the queue consumer. */
export function collectDeps(env: Env, log: Log, opts: CollectEnvOptions = {}): CollectDeps {
  const gate = env.CG_GATE.get(env.CG_GATE.idFromName("global"));
  return {
    db: env.DB,
    queue: env.POOL_JOBS,
    cg: makeClient({
      apiKey: env.COINGECKO_API_KEY ?? "",
      gate,
      raw: env.RAW,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    }),
    now: opts.now ?? (() => Math.floor(Date.now() / 1000)),
    log: opts.log ?? log,
    modelHash: env.MODEL_HASH ?? null,
  };
}
