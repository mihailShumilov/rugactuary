/**
 * Read-only data access for the public API. Two implementations: D1 + R2 (`live` / `replay`) and the
 * committed fixture pack (`fixtures`, `pnpm demo`). Both return the same rows; the route code is shared.
 */
import { BatchId, Head } from "@rug-actuary/core";
import { z } from "zod";

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const Int = z.number().int();

/** A `batches` row (snake_case D1 columns) without internal committer fields. */
export const BatchRow = z.object({
  batch_id: BatchId,
  kind: z.enum(["protocol", "commit", "resolve", "model"]),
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
  predictionCounts(): Promise<PredictionCountRow[]>;
  /** Outcomes of committed predictions that are in a confirmed resolve batch. */
  outcomeCounts(): Promise<OutcomeCountRow[]>;
  resolvedPools(): Promise<ResolvedPoolsRow[]>;
  /** Skipped decision points by reason. */
  decisionPointSkips(): Promise<z.infer<typeof ReasonCountRow>[]>;
  decisionPointStatus(): Promise<z.infer<typeof StatusCountRow>[]>;
  latestSnapshot(): Promise<z.infer<typeof SnapshotRow> | null>;
  /** Raw `public/models/<hash>.json`, or null. */
  getModelJson(hash: string): Promise<string | null>;
}

export class DataUnavailable extends Error {
  override name = "DataUnavailable";
}

export const batchFileKey = (batchId: string) => `public/batches/${batchId}.jsonl`;
export const manifestKey = (batchId: string) => `public/batches/${batchId}.tx.json`;
export const modelKey = (hash: string) => `public/models/${hash}.json`;
