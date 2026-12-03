/**
 * Pilot report for a backfill run (ADR 007 "Pilot success thresholds"). D1 only, no CoinGecko call. A full run is
 * scaled up only if every gate passes; a metric that was not measured fails its gate.
 */
import { z } from "zod";

export const PILOT_THRESHOLDS = {
  /** Sampled pools with at least one in-scope point. */
  scope_share_min: 0.03,
  /** Candidate points (passed the OHLCV pre-screen) lost to the trades page cap. */
  trades_cap_max: 0.05,
  /** Lowest precision among the offsets the run applied (auto proxy only). */
  proxy_precision_min: 0.5,
  /** Labels that are unresolvable: ohlcv. */
  unresolvable_ohlcv_max: 0.05,
  /** Forward pools of the probe hours that megafilter no longer returns. */
  megafilter_loss_max: 0.05,
} as const;

/** Reasons a point never became a trades candidate (decided before any trades call). */
const PRE_TRADES = ["not_matured", "ohlcv_empty", "proxy_unavailable", "prescreen"];

const ProxyJson = z.looseObject({
  mode: z.string(),
  offsets: z.array(z.looseObject({ ok: z.boolean(), precision: z.number().nullable() })).optional(),
});

type Gate = { value: number | null; threshold: number; pass: boolean; n: number };
const share = (k: number, n: number) => (n > 0 ? k / n : null);
const atLeast = (value: number | null, threshold: number, n: number): Gate => ({
  value,
  threshold,
  n,
  pass: value !== null && value >= threshold,
});
const below = (value: number | null, threshold: number, n: number): Gate => ({
  value,
  threshold,
  n,
  pass: value !== null && value < threshold,
});

export async function pilotReport(db: D1Database, runId: string) {
  const run = await db
    .prepare("SELECT proxy_json FROM backfill_runs WHERE run_id = ?")
    .bind(runId)
    .first<{ proxy_json: string | null }>();
  if (!run) return null;
  const n = async (sql: string, ...binds: unknown[]) =>
    (
      await db
        .prepare(sql)
        .bind(...binds)
        .first<{ n: number }>()
    )?.n ?? 0;

  const poolsDone = await n(
    "SELECT COUNT(*) AS n FROM backfill_pools WHERE run_id = ? AND status IN ('featured', 'done')",
    runId,
  );
  const poolsInScope = await n(
    `SELECT COUNT(DISTINCT bp.pool_address) AS n FROM backfill_pools bp
     JOIN backfill_points pt ON pt.pool_address = bp.pool_address WHERE bp.run_id = ? AND pt.in_scope = 1`,
    runId,
  );
  const poolsSkipped = await n(
    "SELECT COUNT(*) AS n FROM backfill_pools WHERE run_id = ? AND status = 'skipped'",
    runId,
  );
  const candidates = await n(
    `SELECT COUNT(*) AS n FROM backfill_points pt JOIN backfill_pools bp ON bp.pool_address = pt.pool_address
     WHERE bp.run_id = ? AND COALESCE(pt.scope_reason, '') NOT IN (${PRE_TRADES.map(() => "?").join(",")})`,
    runId,
    ...PRE_TRADES,
  );
  const tradesCap = await n(
    `SELECT COUNT(*) AS n FROM backfill_points pt JOIN backfill_pools bp ON bp.pool_address = pt.pool_address
     WHERE bp.run_id = ? AND pt.scope_reason = 'trades_cap'`,
    runId,
  );
  const labels = await n(
    `SELECT COUNT(*) AS n FROM backfill_labels l JOIN backfill_pools bp ON bp.pool_address = l.pool_address
     WHERE bp.run_id = ?`,
    runId,
  );
  const ohlcvLabels = await n(
    `SELECT COUNT(*) AS n FROM backfill_labels l JOIN backfill_pools bp ON bp.pool_address = l.pool_address
     WHERE bp.run_id = ? AND l.strict_l1 = 'unresolvable:ohlcv'`,
    runId,
  );
  const ohlcvPools = await n(
    "SELECT COUNT(*) AS n FROM backfill_pools WHERE run_id = ? AND status = 'skipped' AND reason LIKE 'ohlcv:%'",
    runId,
  );
  const probe = await db
    .prepare(
      `SELECT COALESCE(SUM(forward_n), 0) AS fwd, COALESCE(SUM(forward_missing), 0) AS missing, COUNT(*) AS slices
       FROM backfill_progress WHERE run_id = ? AND kind = 'probe' AND status = 'done'`,
    )
    .bind(runId)
    .first<{ fwd: number; missing: number; slices: number }>();
  const listing = await db
    .prepare(
      `SELECT COUNT(*) AS slices, COALESCE(SUM(truncated), 0) AS truncated, COALESCE(SUM(invalid), 0) AS invalid,
         COALESCE(SUM(listed), 0) AS listed FROM backfill_progress WHERE run_id = ? AND status = 'done'`,
    )
    .bind(runId)
    .first<{ slices: number; truncated: number; invalid: number; listed: number }>();

  const proxy = ProxyJson.safeParse(run.proxy_json ? JSON.parse(run.proxy_json) : null);
  const applied = proxy.success && proxy.data.mode === "auto" ? (proxy.data.offsets ?? []).filter((o) => o.ok) : [];
  const precisions = applied.map((o) => o.precision).filter((x): x is number => x !== null);
  const precision = precisions.length ? Math.min(...precisions) : null;

  // Diagnostics (model-critic minors): developer coverage and anomalous-trade share by label.
  const devNull = await n(
    `SELECT COUNT(DISTINCT bp.pool_address) AS n FROM backfill_pools bp
     JOIN backfill_points pt ON pt.pool_address = bp.pool_address
     WHERE bp.run_id = ? AND pt.in_scope = 1 AND bp.developer_address IS NULL`,
    runId,
  );
  const liqCapped = await n("SELECT COUNT(*) AS n FROM backfill_pools WHERE run_id = ? AND liq_complete = 0", runId);
  const anomalous = (
    await db
      .prepare(
        `SELECT l.h AS h, l.status AS status_pi, COUNT(*) AS n,
           AVG(json_extract(pt.features_json, '$.anomalous_frac')) AS mean_anomalous_frac
         FROM backfill_labels l
         JOIN backfill_points pt ON pt.pool_address = l.pool_address AND pt.offset_h = l.offset_h
         JOIN backfill_pools bp ON bp.pool_address = l.pool_address
         WHERE bp.run_id = ? GROUP BY l.h, l.status ORDER BY l.h, l.status`,
      )
      .bind(runId)
      .all<{ h: number; status_pi: string; n: number; mean_anomalous_frac: number | null }>()
  ).results;

  const T = PILOT_THRESHOLDS;
  const gates = {
    scope_share: atLeast(share(poolsInScope, poolsDone), T.scope_share_min, poolsDone),
    trades_cap: below(share(tradesCap, candidates), T.trades_cap_max, candidates),
    proxy_precision: atLeast(precision, T.proxy_precision_min, applied.length),
    unresolvable_ohlcv: below(share(ohlcvLabels, labels), T.unresolvable_ohlcv_max, labels),
    megafilter_loss: below(share(probe?.missing ?? 0, probe?.fwd ?? 0), T.megafilter_loss_max, probe?.fwd ?? 0),
  };
  return {
    run_id: runId,
    pass: Object.values(gates).every((g) => g.pass),
    gates,
    counts: {
      pools_processed: poolsDone,
      pools_in_scope: poolsInScope,
      pools_skipped: poolsSkipped,
      pools_skipped_ohlcv: ohlcvPools,
      candidate_points: candidates,
      trades_cap_points: tradesCap,
      labels,
      unresolvable_ohlcv_labels: ohlcvLabels,
      probe_slices: probe?.slices ?? 0,
      probe_forward_pools: probe?.fwd ?? 0,
      probe_forward_missing: probe?.missing ?? 0,
    },
    diagnostics: {
      developer_null_share: share(devNull, poolsInScope),
      liq_capped_share: share(liqCapped, poolsInScope),
      truncated_slice_share: share(listing?.truncated ?? 0, listing?.slices ?? 0),
      invalid_item_share: share(listing?.invalid ?? 0, listing?.listed ?? 0),
      anomalous_by_label: anomalous,
    },
  };
}
