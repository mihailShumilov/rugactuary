/**
 * Track-record metrics snapshot (protocol P1 §7–§8, BUILD_SPEC §7.7). Hourly: point metrics per (head, model hash)
 * and per head pooled over all hashes. Nightly: the same plus percentile bootstrap CIs (1,000 resamples, seed
 * 20261203), grouped by pool (primary) and by UTC commit day (sensitivity), and per-bin reliability CIs. The math and
 * the snapshot builder live in core (`evaluation.ts`; schema `MetricsSnapshot` in `api-types.ts`, also read by the
 * web API); this module only reads D1 and writes one validated `metrics_snapshots` row.
 *
 * All numbers are interim and descriptive until the confirmatory analysis time (protocol §7).
 */
import {
  buildMetricsSnapshot,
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
  resolver_status: z.string().nullable(),
});
const Baselines = z.object({ p_a: z.number().nullable(), p_b: z.number().nullable() });
const Skips = z.object({
  h: z.number().int(),
  model_hash: z.string(),
  reason: z.string().nullable(),
  n: z.number().int(),
});

const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** Read committed records (+ outcomes) and compute the snapshot. Pure apart from the D1 reads. */
export async function computeMetricsSnapshot(
  db: D1Database,
  now: number,
  opts: { bootstrap: boolean; resamples?: number },
): Promise<MetricsSnapshot> {
  const res = await db
    .prepare(
      `SELECT p.id AS id, p.pool_address AS pool, p.h AS h, p.model_hash AS model_hash, p.p_death AS p_death,
              p.record_jcs AS record_jcs, b.block_time AS block_time,
              o.status AS status, o.reason AS reason, o.death_reason AS death_reason,
              r.status AS resolver_status
       FROM predictions p
       JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'
       LEFT JOIN outcomes o ON o.prediction_id = p.id
       LEFT JOIN resolver_ohlcv r ON r.prediction_id = p.id
       WHERE p.status = 'committed' AND b.block_time IS NOT NULL`,
    )
    .all();
  const rows = z.array(Row).parse(res.results);
  const skipRes = await db
    .prepare(
      `SELECT h, model_hash, skip_reason AS reason, COUNT(*) AS n FROM predictions WHERE status = 'skipped'
       GROUP BY h, model_hash, skip_reason`,
    )
    .all();
  const skips = z.array(Skips).parse(skipRes.results);

  const records: SnapshotRecord[] = rows.flatMap((r) => {
    if (!(HEADS_H as readonly number[]).includes(r.h)) return [];
    let ev: EvalRow | null = null;
    if (r.status !== null) {
      const b = Baselines.parse(JSON.parse(r.record_jcs));
      ev = {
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
  opts: { bootstrap: boolean; resamples?: number },
): Promise<MetricsSnapshot> {
  // Validated against the single shared schema (core api-types) before it is stored.
  const snap = MetricsSnapshot.parse(await computeMetricsSnapshot(db, now, opts));
  await db
    .prepare("INSERT OR REPLACE INTO metrics_snapshots (computed_at, json) VALUES (?, ?)")
    .bind(now, JSON.stringify(snap))
    .run();
  log("info", "resolver.metrics_snapshot", { kind: snap.kind, cells: snap.cells.length });
  return snap;
}
