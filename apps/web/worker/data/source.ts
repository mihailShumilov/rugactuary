/**
 * Read-only data access for the public API. Two implementations: D1 + R2 (`live` / `replay`) and the
 * committed fixture pack (`fixtures`, `pnpm demo`). Both return the same rows; the route code is shared.
 */
import { BatchId, BatchKindSchema, Head } from "@rug-actuary/core";
import { z } from "zod";

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const Int = z.number().int();

/** A `batches` row (snake_case D1 columns) without internal committer fields. */
export const BatchRow = z.object({
  batch_id: BatchId,
  kind: BatchKindSchema,
  created_at: Int,
  n: Int,
  merkle_root: Hex64.nullable(),
  protocol_hash: Hex64.nullable(),
  model_hash: Hex64.nullable(),
  memo: z.string(),
  tx_sig: z.string().nullable(),
  slot: Int.nullable(),
  block_time: Int.nullable(),
  public_url: z.string().nullable(),
  status: z.enum(["built", "sent", "confirmed", "failed"]),
});
export type BatchRow = z.infer<typeof BatchRow>;
export type BatchKind = BatchRow["kind"];

/** ADR 012 tables. */
export const ModelBuildRow = z.object({
  run_date: z.string(),
  status: z.enum(["passed", "gate_failed", "no_split", "failed"]),
  model_hash: Hex64.nullable(),
  export_sha256: Hex64,
  failures_json: z.string(),
  created_at: Int,
});
export const ModelValidationRow = z.object({ model_hash: Hex64, scored_at: Int, report_json: z.string() });
export const ModelActivationRow = z.object({
  model_hash: Hex64,
  prev_model_hash: Hex64,
  activated_at: Int,
  source: z.enum(["nightly", "manual"]),
  reason: z.string().nullable(),
});
export type ModelRunRows = {
  builds: z.infer<typeof ModelBuildRow>[];
  validations: z.infer<typeof ModelValidationRow>[];
  activations: z.infer<typeof ModelActivationRow>[];
};

export const PoolPredictionRow = z.object({
  id: z.string(),
  batch_id: BatchId,
  t0: Int,
  offset_h: Int,
  h: Head,
  model_hash: Hex64,
  p_death: z.number(),
  record_jcs: z.string(),
  tx_sig: z.string().nullable(),
  block_time: Int.nullable(),
});
export type PoolPredictionRow = z.infer<typeof PoolPredictionRow>;

/** A committed prediction with its commit batch and (when confirmed) its outcome: one survival-market question. */
export const MarketRow = z.object({
  id: z.string(),
  record_jcs: z.string(),
  commit_tx: z.string().nullable(),
  commit_time: Int.nullable(),
  /** Outcome columns (null while open or when the resolve batch is not confirmed). */
  outcome_status: z.enum(["dead", "alive", "unresolvable"]).nullable(),
  died: z.number().int().nullable(),
  death_time: Int.nullable(),
  death_reason: z.enum(["price", "reserve", "delisted", "inactive"]).nullable(),
  resolve_batch_id: z.string().nullable(),
  resolve_tx: z.string().nullable(),
  resolve_time: Int.nullable(),
});
export type MarketRow = z.infer<typeof MarketRow>;
export type MarketCursor = { t0: number; id: string };

export const PredictionCountRow = z.object({
  h: Head,
  model_hash: Hex64,
  status: z.enum(["pending", "batched", "committed", "skipped"]),
  skip_reason: z.string().nullable(),
  n: Int,
  /** min / max block_time of the confirmed commit batches of these rows (null when none). */
  first_at: Int.nullable(),
  last_at: Int.nullable(),
});
export type PredictionCountRow = z.infer<typeof PredictionCountRow>;

export const OutcomeCountRow = z.object({
  h: Head,
  model_hash: Hex64,
  status: z.enum(["dead", "alive", "unresolvable"]),
  death_reason: z.string().nullable(),
  n: Int,
});
export type OutcomeCountRow = z.infer<typeof OutcomeCountRow>;

/** Distinct pools among resolved (dead|alive) committed rows; model_hash null = pooled over hashes. */
export const ResolvedPoolsRow = z.object({ h: Head, model_hash: Hex64.nullable(), pools: Int });
export type ResolvedPoolsRow = z.infer<typeof ResolvedPoolsRow>;

export const ReasonCountRow = z.object({ reason: z.string(), n: Int });
export const StatusCountRow = z.object({ status: z.string(), n: Int });
export const SnapshotRow = z.object({ computed_at: Int, json: z.string() });
export const ConfirmatoryRow = z.object({ analysis_at: Int, computed_at: Int, json: z.string() });
export const BatchTotalsRow = z.object({ kind: z.string(), batches: Int, records: Int });

export type PublicFile = { body: ReadableStream | string; etag: string | null };
export type Cursor = { created_at: number; batch_id: string };

export interface DataSource {
  /** Confirmed batches, newest first (created_at DESC, batch_id DESC), strictly after `after`. */
  listBatches(q: { kind: BatchKind | null; limit: number; after: Cursor | null }): Promise<BatchRow[]>;
  /** A confirmed batch, or null. */
  getBatch(batchId: string): Promise<BatchRow | null>;
  batchTotals(): Promise<z.infer<typeof BatchTotalsRow>[]>;
  /** An object of the PUBLIC bucket (`public/…`). */
  getPublicFile(key: string): Promise<PublicFile | null>;
  /** Committed predictions of a pool with their commit tx, newest t0 first. */
  predictionsForPool(pool: string): Promise<PoolPredictionRow[]>;
  /** Committed predictions in confirmed commit batches, newest t0 first; resolved = outcome in a confirmed resolve batch. */
  marketRows(q: {
    state: "open" | "resolved";
    h: 24 | 72 | 168 | null;
    minOffsetH: number | null;
    maxP: number | null;
    limit: number;
    after: MarketCursor | null;
  }): Promise<MarketRow[]>;
  predictionCounts(): Promise<PredictionCountRow[]>;
  /** Outcomes of committed predictions that are in a confirmed resolve batch. */
  outcomeCounts(): Promise<OutcomeCountRow[]>;
  resolvedPools(): Promise<ResolvedPoolsRow[]>;
  /** Skipped decision points by reason. */
  decisionPointSkips(): Promise<z.infer<typeof ReasonCountRow>[]>;
  decisionPointStatus(): Promise<z.infer<typeof StatusCountRow>[]>;
  /** Latest metrics snapshot; with `kind`, the latest of that kind (nightly snapshots carry the CIs). */
  latestSnapshot(kind?: "nightly" | "hourly"): Promise<z.infer<typeof SnapshotRow> | null>;
  /** The stored protocol §7 confirmatory result for an analysis time, or null before it ran. */
  confirmatoryResult(analysisAt: number): Promise<z.infer<typeof ConfirmatoryRow> | null>;
  /** Latest CoinGecko gate usage recorded by the engine's collect cron, or null. */
  latestGateUsage(): Promise<z.infer<typeof SnapshotRow> | null>;
  /** Nightly builds, validation scores and activations (ADR 012), newest first. */
  modelRuns(): Promise<ModelRunRows>;
  /** Hash of the latest activation, or null while MODEL_HASH is still the active model. */
  activatedModelHash(): Promise<string | null>;
  /** Raw `public/models/<hash>.json`, or null. */
  getModelJson(hash: string): Promise<string | null>;
  /** A small UTF-8 object of the PUBLIC bucket (e.g. the validation ledger and reports), or null. */
  getPublicText(key: string): Promise<string | null>;
}

export class DataUnavailable extends Error {
  override name = "DataUnavailable";
}

export const batchFileKey = (batchId: string) => `public/batches/${batchId}.jsonl`;
export const manifestKey = (batchId: string) => `public/batches/${batchId}.tx.json`;
export const modelKey = (hash: string) => `public/models/${hash}.json`;
/** Validation ledger (copy of docs/decisions/data/validation-ledger.json) and `rugml evaluate` reports (ADR 003). */
export const validationLedgerKey = "public/validation/ledger.json";
export const validationReportKey = (hash: string) => `public/validation/${hash}.json`;
