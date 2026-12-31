/**
 * Counts behind the public pages that read most of `predictions`, `outcomes` or `decision_points`. Run together on a
 * page view they overloaded D1 ("DB is overloaded", 31 Dec 2026), so the engine stores the results about once an hour
 * in `web_aggregates` and the web Worker reads that row. Both sides use this SQL.
 */
const RESOLVED = `FROM outcomes o
  JOIN predictions p ON p.id = o.prediction_id AND p.status = 'committed'
  JOIN batches rb ON rb.batch_id = o.resolve_batch_id AND rb.status = 'confirmed'
  WHERE o.status IN ('dead', 'alive')`;

export const WEB_AGGREGATE_SQL = {
  prediction_counts: `SELECT p.h, p.model_hash, p.status, p.skip_reason, COUNT(*) AS n,
      MIN(b.block_time) AS first_at, MAX(b.block_time) AS last_at
    FROM predictions p LEFT JOIN batches b ON b.batch_id = p.batch_id AND b.status = 'confirmed'
    GROUP BY p.h, p.model_hash, p.status, p.skip_reason`,
  outcome_counts: `SELECT o.h, p.model_hash, o.status, o.death_reason, COUNT(*) AS n
    FROM outcomes o
    JOIN predictions p ON p.id = o.prediction_id AND p.status = 'committed'
    JOIN batches rb ON rb.batch_id = o.resolve_batch_id AND rb.status = 'confirmed'
    GROUP BY o.h, p.model_hash, o.status, o.death_reason`,
  resolved_pools: `SELECT o.h, p.model_hash, COUNT(DISTINCT p.pool_address) AS pools ${RESOLVED} GROUP BY o.h, p.model_hash
    UNION ALL
    SELECT o.h, NULL AS model_hash, COUNT(DISTINCT p.pool_address) AS pools ${RESOLVED} GROUP BY o.h`,
  decision_point_skips:
    "SELECT reason, COUNT(*) AS n FROM decision_points WHERE status = 'skipped' AND reason IS NOT NULL GROUP BY reason",
  decision_point_status: "SELECT status, COUNT(*) AS n FROM decision_points GROUP BY status",
} as const;

export type WebAggregateName = keyof typeof WEB_AGGREGATE_SQL;
export const WEB_AGGREGATE_NAMES = Object.keys(WEB_AGGREGATE_SQL) as WebAggregateName[];
