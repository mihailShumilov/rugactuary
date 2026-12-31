/**
 * Read-only data access for the token screen. Two implementations over the same rows: D1 + R2 (`live` / `replay`)
 * and the synthetic token pack (`fixtures`, `pnpm demo`). Route code (`../token.ts`) is shared.
 */
import { scopeReasonText, skipReasonText } from "@rug-actuary/core";
import { z } from "zod";

const Int = z.number().int();
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);

export const PoolRow = z.object({
  pool_address: z.string(),
  dex_id: z.string(),
  base_mint: z.string(),
  quote_kind: z.enum(["SOL", "USDC", "RWA_STOCK", "OTHER"]),
  created_at: Int,
  in_scope: Int.nullable(),
  scope_reason: z.string().nullable(),
  base_name: z.string().nullable().default(null),
  base_symbol: z.string().nullable().default(null),
});
export type PoolRow = z.infer<typeof PoolRow>;

/** A committed prediction row of one head, with its confirmed commit batch. */
export const CommittedRow = z.object({
  id: z.string(),
  batch_id: z.string(),
  h: z.union([z.literal(24), z.literal(72), z.literal(168)]),
  t0: Int,
  offset_h: Int,
  model_hash: Hex64,
  p_death: z.number(),
  record_jcs: z.string(),
});
export type CommittedRow = z.infer<typeof CommittedRow>;

export const BatchRow = z.object({
  batch_id: z.string(),
  merkle_root: Hex64.nullable(),
  tx_sig: z.string().nullable(),
  block_time: Int.nullable(),
  public_url: z.string().nullable(),
});
export type BatchRow = z.infer<typeof BatchRow>;

export const PointRow = z.object({ status: z.string(), reason: z.string().nullable(), offset_h: Int });
export type PointRow = z.infer<typeof PointRow>;

export const SnapshotRow = z.object({ ts: Int, raw_keys: z.array(z.string()) });
export type SnapshotRow = z.infer<typeof SnapshotRow>;

/** One resolved (dead or alive) committed head, for cohort curves. */
export const ResolvedRow = z.object({
  pool: z.string(),
  offset_h: z.union([z.literal(1), z.literal(6), z.literal(24), z.literal(72)]),
  h: Int,
  dex: z.string(),
  quote: z.enum(["SOL", "USDC", "RWA_STOCK", "OTHER"]),
  reserve_t0: z.number(),
  /** Block time of the commit batch (window start s). */
  s: Int,
  died: z.boolean(),
  death_time: Int.nullable(),
});
export type ResolvedRow = z.infer<typeof ResolvedRow>;

/** A resolved head with its committed feature vector (JSON `{name: value | null}`), for drivers. */
export const DriverRow = z.object({
  dex: z.string(),
  quote: z.enum(["SOL", "USDC", "RWA_STOCK", "OTHER"]),
  offset_h: Int,
  reserve_t0: z.number(),
  died: z.boolean(),
  features_json: z.string(),
});
export type DriverRow = z.infer<typeof DriverRow>;

/** One token's newest committed 72 h head (home board). `p_death` null = a token without a forecast (demo rows). */
export const LatestSourceRow = z.object({
  mint: z.string(),
  symbol: z.string().nullable().default(null),
  name: z.string().nullable().default(null),
  dex: z.string(),
  quote: z.string(),
  h: z.literal(72),
  p_death: z.number().nullable(),
  /** The same commit's 24 h p_death (the board shows it when the model's 72 h head is a placeholder). */
  p_24: z.number().nullable(),
  t0: Int,
  model_hash: Hex64.nullable(),
  batch_id: z.string().nullable(),
  note: z.string().nullable(),
});
export type LatestSourceRow = z.infer<typeof LatestSourceRow>;

/** A recent committed head under a probability bound (the "buyable now" list); any head, filtered by the Worker. */
export const RecentHeadRow = z.object({
  mint: z.string(),
  symbol: z.string().nullable().default(null),
  name: z.string().nullable().default(null),
  dex: z.string(),
  quote: z.string(),
  h: z.union([z.literal(24), z.literal(72), z.literal(168)]),
  p_death: z.number(),
  t0: Int,
  model_hash: Hex64,
  batch_id: z.string(),
});
export type RecentHeadRow = z.infer<typeof RecentHeadRow>;

export type LatestSnapshot = { rows: LatestSourceRow[]; committed_forecasts: number; commit_batches: number };

export interface TokenSource {
  /** Newest committed in-scope 72 h forecasts, one per token, newest first, plus the live committed counts. */
  latest(limit: number): Promise<LatestSnapshot>;
  /** Resolved (dead or alive, confirmed resolve batch) committed records of one hash and head with p in [lo, hi]. */
  levelCounts(modelHash: string, h: number, lo: number, hi: number): Promise<{ n: number; dead: number }>;
  /** Committed in-scope heads with t0 ≥ `since` and p_death < `maxP`, newest first (bounded read). */
  recentBelow(since: number, maxP: number, limit: number): Promise<RecentHeadRow[]>;
  /** Pools whose base token is `mint`, newest first. */
  poolsForMint(mint: string): Promise<PoolRow[]>;
  /** The subset of `mints` that is the base token of at least one pool we discovered (wallet view). */
  knownMints(mints: readonly string[]): Promise<Set<string>>;
  /** Committed rows of the pool's latest committed t0 (up to 3 heads), ordered by h. */
  latestCommitted(pool: string): Promise<CommittedRow[]>;
  /** Latest decision point of the pool (by due time). */
  lastPoint(pool: string): Promise<PointRow | null>;
  featuresJson(pool: string, t0: number): Promise<string | null>;
  snapshot(pool: string, t0: number): Promise<SnapshotRow | null>;
  batch(batchId: string): Promise<BatchRow | null>;
  /** Raw `public/models/<hash>.json`. */
  modelJson(hash: string): Promise<string | null>;
  /** Every resolved (dead or alive) committed head. */
  resolved(): Promise<ResolvedRow[]>;
  /** Resolved (dead or alive) committed records of head `h` made at decision point `offsetH`: count and dead. */
  resolvedCount(offsetH: number, h: number): Promise<{ n: number; dead: number }>;
  /** Resolved heads of one DEX and quote with their feature vectors, newest first, bounded. */
  driverRows(head: number, dex: string, quote: string): Promise<DriverRow[]>;
}

export class SourceUnavailable extends Error {
  override name = "SourceUnavailable";
}

export const modelKey = (hash: string) => `public/models/${hash}.json`;
export const batchFileKey = (batchId: string) => `public/batches/${batchId}.jsonl`;

/** Resolved rows are read in pages of this size until there are no more. */
export const RESOLVED_PAGE = 10_000;
/** Newest feature vectors read for the drivers of one token (keeps one request bounded). */
export const DRIVER_ROWS_LIMIT = 20_000;

function parseRows<T>(schema: z.ZodType<T>, rows: unknown[]): T[] {
  return rows.map((r) => schema.parse(r));
}

export function d1TokenSource(db: D1Database, bucket: R2Bucket): TokenSource {
  const all = async <T>(schema: z.ZodType<T>, sql: string, ...args: unknown[]): Promise<T[]> =>
    parseRows(
      schema,
      (
        await db
          .prepare(sql)
          .bind(...args)
          .all()
      ).results,
    );
  const first = async <T>(schema: z.ZodType<T>, sql: string, ...args: unknown[]): Promise<T | null> => {
    const r = await db
      .prepare(sql)
      .bind(...args)
      .first();
    return r === null ? null : schema.parse(r);
  };
  const committedJoin = `FROM predictions p JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'`;
  return {
    async latest(limit) {
      // A pool has up to four decision points per t0; read a bounded multiple, then keep the newest per token.
      const rows = await all(
        LatestSourceRow,
        `SELECT pl.base_mint AS mint, pl.base_symbol AS symbol, pl.base_name AS name, pl.dex_id AS dex,
           pl.quote_kind AS quote, p.h, p.p_death, p.t0, p.model_hash, p.batch_id, NULL AS note,
           (SELECT q.p_death FROM predictions q WHERE q.batch_id = p.batch_id AND q.pool_address = p.pool_address
              AND q.t0 = p.t0 AND q.h = 24 AND q.status = 'committed') AS p_24
         FROM predictions p
         JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'
         JOIN pools pl ON pl.pool_address = p.pool_address AND pl.in_scope = 1
         WHERE p.status = 'committed' AND p.h = 72
         ORDER BY p.t0 DESC, p.offset_h DESC LIMIT ?`,
        limit * 4,
      );
      const seen = new Set<string>();
      const newest = rows.filter((r) => !seen.has(r.mint) && seen.add(r.mint)).slice(0, limit);
      const totals = await first(
        z.object({ batches: Int, records: Int }),
        `SELECT COUNT(*) AS batches, COALESCE(SUM(n), 0) AS records FROM batches WHERE kind = 'commit' AND status = 'confirmed'`,
      );
      return { rows: newest, committed_forecasts: totals?.records ?? 0, commit_batches: totals?.batches ?? 0 };
    },
    async levelCounts(modelHash, h, lo, hi) {
      const r = await first(
        z.object({ n: Int, dead: Int.nullable() }),
        `SELECT COUNT(*) AS n, SUM(o.status = 'dead') AS dead
         FROM predictions p
         JOIN outcomes o ON o.prediction_id = p.id AND o.status IN ('dead', 'alive')
         JOIN batches rb ON rb.batch_id = o.resolve_batch_id AND rb.kind = 'resolve' AND rb.status = 'confirmed'
         WHERE p.model_hash = ? AND p.h = ? AND p.status = 'committed' AND p.p_death BETWEEN ? AND ?`,
        modelHash,
        h,
        lo,
        hi,
      );
      return { n: r?.n ?? 0, dead: r?.dead ?? 0 };
    },
    recentBelow: (since, maxP, limit) =>
      all(
        RecentHeadRow,
        `SELECT pl.base_mint AS mint, pl.base_symbol AS symbol, pl.base_name AS name, pl.dex_id AS dex,
           pl.quote_kind AS quote, p.h, p.p_death, p.t0, p.model_hash, p.batch_id
         FROM predictions p
         JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'
         JOIN pools pl ON pl.pool_address = p.pool_address AND pl.in_scope = 1
         WHERE p.status = 'committed' AND p.t0 >= ? AND p.p_death < ?
         ORDER BY p.t0 DESC, p.offset_h DESC LIMIT ?`,
        since,
        maxP,
        limit,
      ),
    async knownMints(mints) {
      const out = new Set<string>();
      for (let i = 0; i < mints.length; i += 50) {
        const part = mints.slice(i, i + 50);
        if (part.length === 0) continue;
        const rows = await all(
          z.object({ base_mint: z.string() }),
          `SELECT DISTINCT base_mint FROM pools WHERE base_mint IN (${part.map(() => "?").join(",")})`,
          ...part,
        );
        for (const r of rows) out.add(r.base_mint);
      }
      return out;
    },
    poolsForMint: (mint) =>
      all(
        PoolRow,
        `SELECT pool_address, dex_id, base_mint, quote_kind, created_at, in_scope, scope_reason, base_name, base_symbol
         FROM pools WHERE base_mint = ? ORDER BY created_at DESC LIMIT 10`,
        mint,
      ),
    async latestCommitted(pool) {
      const rows = await all(
        CommittedRow,
        `SELECT p.id, p.batch_id, p.h, p.t0, p.offset_h, p.model_hash, p.p_death, p.record_jcs ${committedJoin}
         WHERE p.pool_address = ? AND p.status = 'committed' ORDER BY p.t0 DESC, p.h ASC LIMIT 12`,
        pool,
      );
      const t0 = rows[0]?.t0;
      return rows.filter((r) => r.t0 === t0).sort((a, b) => a.h - b.h);
    },
    lastPoint: (pool) =>
      first(
        PointRow,
        "SELECT status, reason, offset_h FROM decision_points WHERE pool_address = ? ORDER BY due_at DESC LIMIT 1",
        pool,
      ),
    async featuresJson(pool, t0) {
      const r = await first(
        z.object({ json: z.string() }),
        "SELECT json FROM features WHERE pool_address = ? AND t0 = ? AND feature_version = 'F1'",
        pool,
        t0,
      );
      return r?.json ?? null;
    },
    async snapshot(pool, t0) {
      const r = await first(
        z.object({ ts: Int, raw_keys: z.string() }),
        "SELECT ts, raw_keys FROM snapshots WHERE pool_address = ? AND ts = ? ORDER BY id DESC LIMIT 1",
        pool,
        t0,
      );
      if (r === null) return null;
      const keys = z.array(z.string()).safeParse(JSON.parse(r.raw_keys));
      return { ts: r.ts, raw_keys: keys.success ? keys.data : [] };
    },
    batch: (id) =>
      first(
        BatchRow,
        `SELECT batch_id, merkle_root, tx_sig, block_time, public_url FROM batches
         WHERE batch_id = ? AND kind = 'commit' AND status = 'confirmed'`,
        id,
      ),
    async modelJson(hash) {
      const obj = await bucket.get(modelKey(hash));
      return obj ? obj.text() : null;
    },
    async resolved() {
      const page = (after: string) =>
        all(
          z.object({
            id: z.string(),
            pool: z.string(),
            offset_h: Int,
            h: Int,
            dex: z.string(),
            quote: z.string(),
            reserve_t0: z.number(),
            s: Int,
            died: Int,
            death_time: Int.nullable(),
          }),
          `SELECT p.id, p.pool_address AS pool, p.offset_h, p.h, pl.dex_id AS dex, pl.quote_kind AS quote, p.reserve_t0,
           b.block_time AS s, o.died AS died, o.death_time
         FROM predictions p
         JOIN outcomes o ON o.prediction_id = p.id AND o.status IN ('dead', 'alive')
         JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed' AND b.block_time IS NOT NULL
         JOIN pools pl ON pl.pool_address = p.pool_address
         WHERE p.status = 'committed' AND p.id > ? ORDER BY p.id LIMIT ${RESOLVED_PAGE}`,
          after,
        );
      const out: ResolvedRow[] = [];
      let after = "";
      for (;;) {
        const rows = await page(after);
        for (const { id: _, ...r } of rows) out.push(ResolvedRow.parse({ ...r, died: r.died === 1 }));
        const last = rows.at(-1);
        if (!last || rows.length < RESOLVED_PAGE) return out;
        after = last.id;
      }
    },
    async resolvedCount(offsetH, h) {
      const r = await first(
        z.object({ n: Int, dead: Int }),
        `SELECT COUNT(*) AS n, COALESCE(SUM(o.died), 0) AS dead
         FROM predictions p
         JOIN outcomes o ON o.prediction_id = p.id AND o.status IN ('dead', 'alive')
         JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'
         WHERE p.status = 'committed' AND p.offset_h = ? AND p.h = ?`,
        offsetH,
        h,
      );
      return { n: r?.n ?? 0, dead: r?.dead ?? 0 };
    },
    async driverRows(head, dex, quote) {
      const rows = await all(
        z.object({
          dex: z.string(),
          quote: z.string(),
          offset_h: Int,
          reserve_t0: z.number(),
          died: Int,
          features_json: z.string(),
        }),
        `SELECT pl.dex_id AS dex, pl.quote_kind AS quote, p.offset_h, p.reserve_t0, o.died AS died, f.json AS features_json
         FROM predictions p
         JOIN outcomes o ON o.prediction_id = p.id AND o.status IN ('dead', 'alive')
         JOIN features f ON f.pool_address = p.pool_address AND f.t0 = p.t0 AND f.feature_version = 'F1'
         JOIN pools pl ON pl.pool_address = p.pool_address
         WHERE p.status = 'committed' AND p.h = ? AND pl.dex_id = ? AND pl.quote_kind = ?
         ORDER BY p.t0 DESC, p.id LIMIT ${DRIVER_ROWS_LIMIT}`,
        head,
        dex,
        quote,
      );
      return parseRows(
        DriverRow,
        rows.map((r) => ({ ...r, died: r.died === 1 })),
      );
    },
  };
}

// ---------- fixtures ----------

/** `fixtures/web/token-pack.json`: synthetic tokens, never real data (generator: fixtures/scripts/gen-token.ts). */
export const TokenPack = z.object({
  v: z.literal(1),
  note: z.string(),
  now: Int,
  pools: z.array(PoolRow),
  committed: z.array(CommittedRow.extend({ pool: z.string() })),
  points: z.array(PointRow.extend({ pool: z.string() })),
  features: z.array(z.object({ pool: z.string(), t0: Int, json: z.string() })),
  snapshots: z.array(SnapshotRow.extend({ pool: z.string() })),
  batches: z.array(BatchRow),
  models: z.record(z.string(), z.record(z.string(), z.unknown())),
  resolved: z.array(ResolvedRow),
  driver_rows: z.array(DriverRow),
});
export type TokenPack = z.infer<typeof TokenPack>;

export function packTokenSource(pack: TokenPack): TokenSource {
  return {
    async latest(limit) {
      // The pack lists its four demo tokens: two with committed forecasts, two showing the no-number states.
      const rows = pack.pools
        .map((pool): LatestSourceRow => {
          const c = pack.committed.find((r) => r.pool === pool.pool_address && r.h === 72);
          const c24 = c
            ? pack.committed.find(
                (r) => r.pool === pool.pool_address && r.h === 24 && r.batch_id === c.batch_id && r.t0 === c.t0,
              )
            : undefined;
          const point = pack.points.find((p) => p.pool === pool.pool_address);
          const note = c
            ? null
            : pool.in_scope === 0
              ? scopeReasonText(pool.scope_reason)
              : skipReasonText(point?.reason ?? null);
          return {
            mint: pool.base_mint,
            symbol: pool.base_symbol,
            name: pool.base_name,
            dex: pool.dex_id,
            quote: pool.quote_kind,
            h: 72,
            p_death: c?.p_death ?? null,
            p_24: c24?.p_death ?? null,
            t0: c?.t0 ?? pool.created_at,
            model_hash: c?.model_hash ?? null,
            batch_id: c?.batch_id ?? null,
            note,
          };
        })
        .sort((a, b) => Number(b.p_death !== null) - Number(a.p_death !== null) || b.t0 - a.t0)
        .slice(0, limit);
      return { rows, committed_forecasts: pack.committed.length, commit_batches: pack.batches.length };
    },
    // The pack's resolved rows are cohort rows without prediction ids: no level record in fixtures mode.
    levelCounts: async () => ({ n: 0, dead: 0 }),
    recentBelow: async (since, maxP, limit) =>
      pack.committed
        .filter((c) => c.t0 >= since && c.p_death < maxP)
        .flatMap((c) => {
          const pool = pack.pools.find((p) => p.pool_address === c.pool && p.in_scope === 1);
          return pool
            ? [
                RecentHeadRow.parse({
                  mint: pool.base_mint,
                  symbol: pool.base_symbol,
                  name: pool.base_name,
                  dex: pool.dex_id,
                  quote: pool.quote_kind,
                  h: c.h,
                  p_death: c.p_death,
                  t0: c.t0,
                  model_hash: c.model_hash,
                  batch_id: c.batch_id,
                }),
              ]
            : [];
        })
        .sort((a, b) => b.t0 - a.t0)
        .slice(0, limit),
    knownMints: async (mints) => new Set(mints.filter((m) => pack.pools.some((p) => p.base_mint === m))),
    poolsForMint: async (mint) =>
      pack.pools.filter((p) => p.base_mint === mint).sort((a, b) => b.created_at - a.created_at),
    async latestCommitted(pool) {
      const rows = pack.committed.filter((r) => r.pool === pool).sort((a, b) => b.t0 - a.t0 || a.h - b.h);
      const t0 = rows[0]?.t0;
      return rows.filter((r) => r.t0 === t0);
    },
    lastPoint: async (pool) => pack.points.find((p) => p.pool === pool) ?? null,
    featuresJson: async (pool, t0) => pack.features.find((f) => f.pool === pool && f.t0 === t0)?.json ?? null,
    snapshot: async (pool, t0) => pack.snapshots.find((s) => s.pool === pool && s.ts === t0) ?? null,
    batch: async (id) => pack.batches.find((b) => b.batch_id === id) ?? null,
    modelJson: async (hash) => (pack.models[hash] ? JSON.stringify(pack.models[hash]) : null),
    resolved: async () => pack.resolved,
    async resolvedCount(offsetH, h) {
      const rows = pack.resolved.filter((r) => r.offset_h === offsetH && r.h === h);
      return { n: rows.length, dead: rows.filter((r) => r.died).length };
    },
    driverRows: async () => pack.driver_rows,
  };
}
