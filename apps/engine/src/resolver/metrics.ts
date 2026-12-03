/**
 * Track-record metrics snapshot (protocol P1 §7–§8, BUILD_SPEC §7.7). Hourly: point metrics per (head, model hash)
 * and per head pooled over all hashes. Nightly: the same plus percentile bootstrap CIs (1,000 resamples, seed
 * 20261203), grouped by pool (primary) and by UTC commit day (sensitivity), and per-bin reliability CIs. The math and
 * the snapshot builder live in core (`evaluation.ts`; schema `MetricsSnapshot` in `api-types.ts`, also read by the
 * web API); this module only reads D1 / R2 and writes one validated `metrics_snapshots` row.
 *
 * Only outcomes in a confirmed resolve batch count as resolved; an outcome still in a built / in-flight batch is
 * pending. Snapshot numbers are always descriptive. The one confirmatory test (§7) runs once, after its analysis
 * time, and is stored immutably in `confirmatory_results` (`runConfirmatoryOnce`).
 */
import {
  buildMetricsSnapshot,
  CONFIRMATORY_ANALYSIS_AT,
  ConfirmatoryResult,
  type ConfirmatoryRow,
  computeModelHash,
  confirmatoryTest,
  type EvalRow,
  HEADS_H,
  type HeadH,
  MetricsSnapshot,
  type SnapshotRecord,
} from "@rug-actuary/core";
import { z } from "zod";
import type { Log } from "../committer/ports";

export type { MetricsSnapshot, MetricsSnapshotCell as MetricsCell } from "@rug-actuary/core";
export { METRICS_SNAPSHOT_VERSION, OVERDUE_AFTER_S } from "@rug-actuary/core";

const Row = z.object({
  id: z.string(),
  pool: z.string(),
  h: z.number().int(),
  model_hash: z.string(),
  p_death: z.number(),
  record_jcs: z.string(),
  block_time: z.number().int(),
  status: z.enum(["dead", "alive", "unresolvable"]).nullable(),
  reason: z.enum(["ohlcv", "reserve"]).nullable(),
  death_reason: z.enum(["price", "reserve", "delisted", "inactive"]).nullable(),
  resolved_at: z.number().int().nullable(),
  resolve_batch_id: z.string().nullable(),
  resolve_confirmed_at: z.number().int().nullable(),
  resolver_status: z.string().nullable(),
});
type Row = z.infer<typeof Row>;
const Baselines = z.object({ p_a: z.number().nullable(), p_b: z.number().nullable() });
const Skips = z.object({
  h: z.number().int(),
  model_hash: z.string(),
  reason: z.string().nullable(),
  n: z.number().int(),
});
const ModelKindJson = z.looseObject({ kind: z.enum(["rates", "lightgbm", "logistic"]), model_hash: z.string() });

/** A model hash whose kind cannot be established from its content-addressed model.json. */
export class ModelKindUnknown extends Error {
  override name = "ModelKindUnknown";
}

const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** Committed records of confirmed commit batches, with their outcome only if its resolve batch is confirmed. */
async function loadRows(db: D1Database): Promise<Row[]> {
  const res = await db
    .prepare(
      `SELECT p.id AS id, p.pool_address AS pool, p.h AS h, p.model_hash AS model_hash, p.p_death AS p_death,
              p.record_jcs AS record_jcs, b.block_time AS block_time,
              o.status AS status, o.reason AS reason, o.death_reason AS death_reason, o.resolved_at AS resolved_at,
              rb.batch_id AS resolve_batch_id, rb.block_time AS resolve_confirmed_at,
              r.status AS resolver_status
       FROM predictions p
       JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'
       LEFT JOIN outcomes o ON o.prediction_id = p.id
         AND EXISTS (SELECT 1 FROM batches x WHERE x.batch_id = o.resolve_batch_id
                     AND x.kind = 'resolve' AND x.status = 'confirmed')
       LEFT JOIN batches rb ON rb.batch_id = o.resolve_batch_id AND rb.kind = 'resolve' AND rb.status = 'confirmed'
       LEFT JOIN resolver_ohlcv r ON r.prediction_id = p.id
       WHERE p.status = 'committed' AND b.block_time IS NOT NULL`,
    )
    .all();
  return z.array(Row).parse(res.results);
}

function evalRow(r: Row): EvalRow | null {
  if (r.status === null) return null;
  const b = Baselines.parse(JSON.parse(r.record_jcs));
  return {
    id: r.id,
    pool: r.pool,
    commitDay: day(r.block_time),
    p: r.p_death,
    pA: b.p_a,
    pB: b.p_b,
    status: r.status,
    reason: r.reason,
    deathReason: r.death_reason,
  };
}

/**
 * The kind of a committed model hash, from R2 PUBLIC `public/models/<hash>.json`, verified by recomputing the hash
 * (sha256 of JCS without `model_hash`). The hash is content-addressed and committed on-chain in every commit batch
 * memo (and the protocol / model memos), so a verified file fixes the kind durably. Throws `ModelKindUnknown` when
 * the file is missing, unreadable, or does not hash to `hash`.
 */
export async function verifiedModelKind(bucket: R2Bucket, hash: string): Promise<"rates" | "lightgbm" | "logistic"> {
  const obj = await bucket.get(`public/models/${hash}.json`);
  if (!obj) throw new ModelKindUnknown(`model ${hash.slice(0, 12)}: model.json not found`);
  let json: unknown;
  try {
    json = JSON.parse(await obj.text());
  } catch {
    throw new ModelKindUnknown(`model ${hash.slice(0, 12)}: model.json is not JSON`);
  }
  const m = ModelKindJson.safeParse(json);
  if (!m.success) throw new ModelKindUnknown(`model ${hash.slice(0, 12)}: no known kind`);
  if (m.data.model_hash !== hash || (await computeModelHash(m.data)) !== hash)
    throw new ModelKindUnknown(`model ${hash.slice(0, 12)}: content does not hash to ${hash.slice(0, 12)}`);
  return m.data.kind;
}

/**
 * Rates hashes (baseline A itself: M0, M0.1) for the descriptive snapshots. Fail-open: a hash whose kind cannot be
 * verified is logged and treated as not rates. The confirmatory test uses `strictRatesHashes` instead.
 */
export async function loadRatesHashes(
  bucket: R2Bucket | undefined,
  hashes: Iterable<string>,
  log: Log,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!bucket) return out;
  for (const hash of new Set(hashes)) {
    try {
      if ((await verifiedModelKind(bucket, hash)) === "rates") out.add(hash);
    } catch (e) {
      log("warn", "metrics.model_kind_unknown", { hash, error: e instanceof Error ? e.message : "unknown" });
    }
  }
  return out;
}

/** Rates hashes for the confirmatory test: every hash's kind must be verified, otherwise this throws. */
export async function strictRatesHashes(bucket: R2Bucket | undefined, hashes: Iterable<string>): Promise<Set<string>> {
  if (!bucket) throw new ModelKindUnknown("no PUBLIC bucket: model kinds cannot be verified");
  const out = new Set<string>();
  for (const hash of new Set(hashes)) if ((await verifiedModelKind(bucket, hash)) === "rates") out.add(hash);
  return out;
}

/** Read committed records (+ confirmed outcomes) and compute the snapshot. Pure apart from the D1 reads. */
export async function computeMetricsSnapshot(
  db: D1Database,
  now: number,
  opts: { bootstrap: boolean; resamples?: number; ratesHashes?: ReadonlySet<string> },
): Promise<MetricsSnapshot> {
  const rows = await loadRows(db);
  const skipRes = await db
    .prepare(
      `SELECT h, model_hash, skip_reason AS reason, COUNT(*) AS n FROM predictions WHERE status = 'skipped'
       GROUP BY h, model_hash, skip_reason`,
    )
    .all();
  const skips = z.array(Skips).parse(skipRes.results);

  const records: SnapshotRecord[] = rows.flatMap((r) => {
    if (!(HEADS_H as readonly number[]).includes(r.h)) return [];
    const ev = evalRow(r);
    return [
      {
        h: r.h as HeadH,
        model_hash: r.model_hash,
        block_time: r.block_time,
        ev,
        invalid: ev === null && r.resolver_status === "invalid",
      },
    ];
  });
  return buildMetricsSnapshot(records, skips, now, opts);
}

/** Compute and store one snapshot (`metrics_snapshots.computed_at` = now; a same-second rerun replaces it). */
export async function writeMetricsSnapshot(
  db: D1Database,
  now: number,
  log: Log,
  opts: { bootstrap: boolean; resamples?: number; bucket?: R2Bucket },
): Promise<MetricsSnapshot> {
  const hashes = await db.prepare("SELECT DISTINCT model_hash FROM predictions WHERE status = 'committed'").all();
  const ratesHashes = await loadRatesHashes(
    opts.bucket,
    z
      .array(z.object({ model_hash: z.string() }))
      .parse(hashes.results)
      .map((r) => r.model_hash),
    log,
  );
  const { bucket: _bucket, ...rest } = opts;
  // Validated against the single shared schema (core api-types) before it is stored.
  const snap = MetricsSnapshot.parse(await computeMetricsSnapshot(db, now, { ...rest, ratesHashes }));
  await db
    .prepare("INSERT OR REPLACE INTO metrics_snapshots (computed_at, json) VALUES (?, ?)")
    .bind(now, JSON.stringify(snap))
    .run();
  log("info", "resolver.metrics_snapshot", { kind: snap.kind, cells: snap.cells.length });
  return snap;
}

/**
 * The protocol P1 §7 confirmatory test, run once: a no-op before `analysisAt` or when a result for it is stored.
 * Rows: committed 72 h records whose outcome is in a resolve batch confirmed on-chain (block time) at or before
 * analysisAt. Every committed hash's kind must be verified (`strictRatesHashes`); otherwise this throws and stores
 * nothing, so the next nightly run retries. The row is inserted with `INSERT OR IGNORE`; triggers (migration 0006)
 * forbid any later UPDATE / DELETE.
 */
export async function runConfirmatoryOnce(
  db: D1Database,
  now: number,
  log: Log,
  opts: { bucket?: R2Bucket; analysisAt?: number; resamples?: number } = {},
): Promise<ConfirmatoryResult | null> {
  const analysisAt = opts.analysisAt ?? CONFIRMATORY_ANALYSIS_AT;
  if (now < analysisAt) return null;
  const existing = await db
    .prepare("SELECT 1 AS x FROM confirmatory_results WHERE analysis_at = ?")
    .bind(analysisAt)
    .first();
  if (existing) return null;
  const rows: ConfirmatoryRow[] = (await loadRows(db)).flatMap((r) => {
    const ev = evalRow(r);
    return ev && r.resolve_batch_id !== null && r.resolve_confirmed_at !== null
      ? [
          {
            h: r.h,
            model_hash: r.model_hash,
            resolveBatchId: r.resolve_batch_id,
            resolveConfirmedAt: r.resolve_confirmed_at,
            ev,
          },
        ]
      : [];
  });
  const rates = await strictRatesHashes(
    opts.bucket,
    rows.filter((r) => r.h === 72).map((r) => r.model_hash),
  );
  const outcome = await confirmatoryTest(rows, rates, {
    analysisAt,
    ...(opts.resamples === undefined ? {} : { resamples: opts.resamples }),
  });
  const result = ConfirmatoryResult.parse({ v: 1, computed_at: now, ...outcome });
  await db
    .prepare("INSERT OR IGNORE INTO confirmatory_results (analysis_at, computed_at, json) VALUES (?, ?, ?)")
    .bind(analysisAt, now, JSON.stringify(result))
    .run();
  log("info", "confirmatory.stored", {
    status: result.status,
    n: result.n,
    pools: result.pools,
    dropped_no_pa: result.dropped_no_pa,
    resolve_batches: result.resolve_batches.length,
  });
  return result;
}
