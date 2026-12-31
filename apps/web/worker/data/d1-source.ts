/** D1 + R2 implementation of DataSource (`live` / `replay`). Read-only: SELECT and GET only. */
import { WEB_AGGREGATE_SQL, type WebAggregateName } from "@rug-actuary/db/aggregates";
import { z } from "zod";
import {
  BatchRow,
  BatchTotalsRow,
  ConfirmatoryRow,
  type DataSource,
  MarketRow,
  ModelActivationRow,
  ModelBuildRow,
  ModelValidationRow,
  modelKey,
  OutcomeCountRow,
  PoolPredictionRow,
  PredictionCountRow,
  ReasonCountRow,
  ResolvedPoolsRow,
  SnapshotRow,
  StatusCountRow,
} from "./source";

const BATCH_COLS =
  "batch_id, kind, created_at, n, merkle_root, protocol_hash, model_hash, memo, tx_sig, slot, block_time, public_url, status";

async function all<T>(stmt: D1PreparedStatement, schema: z.ZodType<T>): Promise<T[]> {
  const { results } = await stmt.all();
  return z.array(schema).parse(results);
}

async function first<T>(stmt: D1PreparedStatement, schema: z.ZodType<T>): Promise<T | null> {
  const row = await stmt.first();
  return row === null ? null : schema.parse(row);
}

/** Older stored counts mean the engine stopped refreshing them: count again instead. */
export const AGGREGATES_MAX_AGE_S = 3 * 3600;
const StoredAggregates = z.record(z.string(), z.array(z.unknown()));

export function d1Source(db: D1Database, bucket: R2Bucket): DataSource {
  // One read per request (a source lives for one request): the counts of one response are from the same moment.
  let stored: Promise<z.infer<typeof StoredAggregates> | null> | null = null;
  const readStored = async () => {
    const row = await first(
      db
        .prepare("SELECT computed_at, json FROM web_aggregates WHERE id = 1 AND computed_at >= ?")
        .bind(Math.floor(Date.now() / 1000) - AGGREGATES_MAX_AGE_S),
      SnapshotRow,
    );
    return row === null ? null : StoredAggregates.parse(JSON.parse(row.json));
  };
  /** Counts stored by the engine (one row read), or the same query live when there are none. */
  const aggregate = async <T>(name: WebAggregateName, schema: z.ZodType<T>): Promise<T[]> => {
    stored ??= readStored();
    const rows = (await stored)?.[name];
    return rows === undefined ? all(db.prepare(WEB_AGGREGATE_SQL[name]), schema) : z.array(schema).parse(rows);
  };
  return {
    listBatches: ({ kind, limit, after }) =>
      all(
        db
          .prepare(
            `SELECT ${BATCH_COLS} FROM batches WHERE status = 'confirmed' AND (?1 IS NULL OR kind = ?1)
             AND (?2 IS NULL OR created_at < ?2 OR (created_at = ?2 AND batch_id < ?3))
             ORDER BY created_at DESC, batch_id DESC LIMIT ?4`,
          )
          .bind(kind, after?.created_at ?? null, after?.batch_id ?? null, limit),
        BatchRow,
      ),

    getBatch: (batchId) =>
      first(
        db.prepare(`SELECT ${BATCH_COLS} FROM batches WHERE batch_id = ? AND status = 'confirmed'`).bind(batchId),
        BatchRow,
      ),

    batchTotals: () =>
      all(
        db.prepare(
          "SELECT kind, COUNT(*) AS batches, COALESCE(SUM(n), 0) AS records FROM batches WHERE status = 'confirmed' GROUP BY kind",
        ),
        BatchTotalsRow,
      ),

    async getPublicFile(key) {
      const obj = await bucket.get(key);
      return obj === null ? null : { body: obj.body, etag: obj.httpEtag };
    },

    predictionsForPool: (pool) =>
      all(
        db
          .prepare(
            `SELECT p.id, p.batch_id, p.t0, p.offset_h, p.h, p.model_hash, p.p_death, p.record_jcs, b.tx_sig, b.block_time
             FROM predictions p JOIN batches b ON b.batch_id = p.batch_id AND b.status = 'confirmed'
             WHERE p.pool_address = ? AND p.status = 'committed'
             ORDER BY p.t0 DESC, p.h ASC LIMIT 200`,
          )
          .bind(pool),
        PoolPredictionRow,
      ),

    predictionCounts: () => aggregate("prediction_counts", PredictionCountRow),

    outcomeCounts: () => aggregate("outcome_counts", OutcomeCountRow),

    resolvedPools: () => aggregate("resolved_pools", ResolvedPoolsRow),

    decisionPointSkips: () => aggregate("decision_point_skips", ReasonCountRow),

    decisionPointStatus: () => aggregate("decision_point_status", StatusCountRow),

    latestSnapshot: (kind) =>
      first(
        kind === undefined
          ? db.prepare("SELECT computed_at, json FROM metrics_snapshots ORDER BY computed_at DESC LIMIT 1")
          : db
              .prepare(
                `SELECT computed_at, json FROM metrics_snapshots WHERE json_extract(json, '$.kind') = ?1
                 ORDER BY computed_at DESC LIMIT 1`,
              )
              .bind(kind),
        SnapshotRow,
      ),

    confirmatoryResult: (analysisAt) =>
      first(
        db
          .prepare("SELECT analysis_at, computed_at, json FROM confirmatory_results WHERE analysis_at = ?1")
          .bind(analysisAt),
        ConfirmatoryRow,
      ),

    latestGateUsage: () =>
      first(
        db.prepare("SELECT computed_at, json FROM gate_usage_snapshots ORDER BY computed_at DESC LIMIT 1"),
        SnapshotRow,
      ),

    async getPublicText(key) {
      const obj = await bucket.get(key);
      return obj === null ? null : obj.text();
    },

    marketRows: ({ state, h, minOffsetH, maxP, limit, after }) =>
      all(
        db
          .prepare(
            `SELECT p.id, p.record_jcs, cb.tx_sig AS commit_tx, cb.block_time AS commit_time,
                    CASE WHEN rb.batch_id IS NULL THEN NULL ELSE o.status END AS outcome_status,
                    CASE WHEN rb.batch_id IS NULL THEN NULL ELSE o.died END AS died,
                    CASE WHEN rb.batch_id IS NULL THEN NULL ELSE o.death_time END AS death_time,
                    CASE WHEN rb.batch_id IS NULL THEN NULL ELSE o.death_reason END AS death_reason,
                    rb.batch_id AS resolve_batch_id, rb.tx_sig AS resolve_tx, rb.block_time AS resolve_time
             FROM predictions p
             JOIN batches cb ON cb.batch_id = p.batch_id AND cb.status = 'confirmed'
             LEFT JOIN outcomes o ON o.prediction_id = p.id
             LEFT JOIN batches rb ON rb.batch_id = o.resolve_batch_id AND rb.status = 'confirmed'
             WHERE p.status = 'committed'
               AND (?1 IS NULL OR p.h = ?1)
               AND (CASE WHEN ?2 = 'resolved' THEN rb.batch_id IS NOT NULL ELSE rb.batch_id IS NULL END)
               AND (?3 IS NULL OR p.t0 < ?3 OR (p.t0 = ?3 AND p.id > ?4))
               AND (?6 IS NULL OR p.offset_h >= ?6)
               AND (?7 IS NULL OR p.p_death <= ?7)
             ORDER BY p.t0 DESC, p.id ASC
             LIMIT ?5`,
          )
          .bind(h, state, after?.t0 ?? null, after?.id ?? "", limit, minOffsetH, maxP),
        MarketRow,
      ),

    async modelRuns() {
      const [builds, validations, activations] = await Promise.all([
        all(
          db.prepare(
            `SELECT run_date, status, model_hash, export_sha256, failures_json, created_at
             FROM model_builds ORDER BY run_date DESC LIMIT 60`,
          ),
          ModelBuildRow,
        ),
        all(
          db.prepare(
            "SELECT model_hash, scored_at, report_json FROM model_validations ORDER BY scored_at DESC LIMIT 60",
          ),
          ModelValidationRow,
        ),
        all(
          db.prepare(
            "SELECT model_hash, prev_model_hash, activated_at, source, reason FROM model_activations ORDER BY id DESC LIMIT 60",
          ),
          ModelActivationRow,
        ),
      ]);
      return { builds, validations, activations };
    },

    async activatedModelHash() {
      const row = await first(
        db.prepare("SELECT model_hash FROM model_activations ORDER BY id DESC LIMIT 1"),
        ModelActivationRow.pick({ model_hash: true }),
      );
      return row?.model_hash ?? null;
    },

    async getModelJson(hash) {
      const obj = await bucket.get(modelKey(hash));
      return obj === null ? null : obj.text();
    },
  };
}
