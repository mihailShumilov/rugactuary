/**
 * Track-record metrics snapshot (protocol P1 §7–§8, BUILD_SPEC §7.7). Hourly: point metrics per (head, model hash)
 * and per head pooled over all hashes. Nightly: the same plus percentile bootstrap CIs (1,000 resamples, seed
 * 20261203), grouped by pool (primary) and by UTC commit day (sensitivity). The math lives in core
 * (`evaluation.ts`); this module only reads D1 and writes one `metrics_snapshots` row.
 *
 * All numbers are interim and descriptive until the confirmatory analysis time (protocol §7).
 */
import {
  type CellMetrics,
  type Ci,
  cellMetrics,
  type EvalRow,
  groupedBootstrapCi,
  HEADS_H,
  LABEL_VERSION,
  windowEnd,
} from "@rug-actuary/core";
import { z } from "zod";
import type { Log } from "../committer/ports";

export const METRICS_SNAPSHOT_VERSION = 1;
export const OVERDUE_AFTER_S = 27 * 3600;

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

export type MetricsCell = {
  h: number;
  /** null = pooled over every model hash of the head. */
  model_hash: string | null;
  first_commit: number | null;
  last_commit: number | null;
  committed: number;
  /** Committed records whose outcome is not final yet. */
  pending: number;
  /**
   * Pending records past e + 27 h, when every input (third OHLCV attempt, re-check window) is due: a stuck or
   * invalid row (logged as `resolver.row_failed`) shows here instead of disappearing (protocol §2: none removed).
   */
  overdue: number;
  /** Pending records the resolver marked `invalid` (permanent failure, logged); never silently dropped. */
  invalid: number;
  skipped: Record<string, number>;
  metrics: CellMetrics;
  ci_pool?: Record<string, Ci | null>;
  ci_day?: Record<string, Ci | null>;
};

export type MetricsSnapshot = {
  v: number;
  kind: "hourly" | "nightly";
  computed_at: number;
  label_version: string;
  note: string;
  cells: MetricsCell[];
};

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

  type Joined = { row: z.infer<typeof Row>; ev: EvalRow | null };
  const joined: Joined[] = rows.map((r) => {
    if (r.status === null) return { row: r, ev: null };
    const b = Baselines.parse(JSON.parse(r.record_jcs));
    return {
      row: r,
      ev: {
        id: r.id,
        pool: r.pool,
        commitDay: day(r.block_time),
        p: r.p_death,
        pA: b.p_a,
        pB: b.p_b,
        status: r.status,
        reason: r.reason,
        deathReason: r.death_reason,
      },
    };
  });

  const cells: MetricsCell[] = [];
  for (const h of HEADS_H) {
    const head = joined.filter((j) => j.row.h === h);
    const models = [...new Set(head.map((j) => j.row.model_hash))].sort();
    for (const model of [...models, null]) {
      const part = model === null ? head : head.filter((j) => j.row.model_hash === model);
      if (part.length === 0 && model !== null) continue;
      const ev = part.flatMap((j) => (j.ev ? [j.ev] : []));
      const times = part.map((j) => j.row.block_time);
      const skipped: Record<string, number> = {};
      for (const k of skips.filter((x) => x.h === h && (model === null || x.model_hash === model)))
        skipped[k.reason ?? "unknown"] = (skipped[k.reason ?? "unknown"] ?? 0) + k.n;
      const cell: MetricsCell = {
        h,
        model_hash: model,
        first_commit: times.length ? Math.min(...times) : null,
        last_commit: times.length ? Math.max(...times) : null,
        committed: part.length,
        pending: part.length - ev.length,
        invalid: part.filter((j) => j.ev === null && j.row.resolver_status === "invalid").length,
        overdue: part.filter((j) => j.ev === null && windowEnd(j.row.block_time, h) + OVERDUE_AFTER_S <= now).length,
        skipped,
        metrics: cellMetrics(ev),
      };
      if (opts.bootstrap) {
        const o = opts.resamples === undefined ? {} : { resamples: opts.resamples };
        cell.ci_pool = groupedBootstrapCi(ev, (r) => r.pool, undefined, o);
        cell.ci_day = groupedBootstrapCi(ev, (r) => r.commitDay, undefined, o);
      }
      cells.push(cell);
    }
  }
  return {
    v: METRICS_SNAPSHOT_VERSION,
    kind: opts.bootstrap ? "nightly" : "hourly",
    computed_at: now,
    label_version: LABEL_VERSION,
    note: "Rug Actuary estimate. Interim and descriptive before the confirmatory analysis time (protocol P1 §7).",
    cells,
  };
}

/** Compute and store one snapshot (`metrics_snapshots.computed_at` = now; a same-second rerun replaces it). */
export async function writeMetricsSnapshot(
  db: D1Database,
  now: number,
  log: Log,
  opts: { bootstrap: boolean; resamples?: number },
): Promise<MetricsSnapshot> {
  const snap = await computeMetricsSnapshot(db, now, opts);
  await db
    .prepare("INSERT OR REPLACE INTO metrics_snapshots (computed_at, json) VALUES (?, ?)")
    .bind(now, JSON.stringify(snap))
    .run();
  log("info", "resolver.metrics_snapshot", { kind: snap.kind, cells: snap.cells.length });
  return snap;
}
