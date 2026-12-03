/** Ports of the committer state machine: storage, public files, chain, clock, log. */
import type { CommitStatus, PreparedMemo, Signature } from "@rug-actuary/solana";

export type BatchKind = "protocol" | "commit" | "resolve" | "model" | "confirmatory";
export type BatchStatus = "built" | "sent" | "confirmed" | "failed";

export type BatchRow = {
  batchId: string;
  kind: BatchKind;
  createdAt: number;
  n: number;
  merkleRoot: string | null;
  protocolHash: string | null;
  modelHash: string | null;
  memo: string;
  txSig: string | null;
  slot: number | null;
  blockTime: number | null;
  publicUrl: string | null;
  status: BatchStatus;
  lastValidBlockHeight: number | null;
  sentAt: number | null;
  error: string | null;
  /** Consecutive committer errors on this batch (reset on confirmation). */
  failures: number;
};

export type PredictionRow = {
  id: string;
  batchId: string;
  poolAddress: string;
  offsetH: number;
  t0: number;
  recordJcs: string;
};

export type OutcomeRow = { predictionId: string; recordJcs: string | null };

/** `batch_sealed`: the prediction arrived after its cycle batch was built (the predictor must use the next cycle id). */
export type SkipReason = "commit_late" | "invalid_t0" | "batch_sealed" | "invalid_record" | "commit_error";

export interface CommitterStore {
  getBatch(batchId: string): Promise<BatchRow | null>;
  /** Predictions of a cycle with status `pending` (not yet in a batch). */
  pendingPredictions(batchId: string): Promise<PredictionRow[]>;
  /** Predictions frozen into a built batch (status `batched` or `committed`). */
  batchedPredictions(batchId: string): Promise<PredictionRow[]>;
  /** Outcome records (canonical JSON) of a resolve batch; membership is fixed when the resolver writes them. */
  resolveOutcomes(batchId: string): Promise<OutcomeRow[]>;
  /** Mark predictions skipped and their decision points `skipped` with the reason. */
  skipPredictions(rows: readonly PredictionRow[], reason: SkipReason): Promise<void>;
  /**
   * Atomically insert the batch (status `built`) and move `includedIds` to `batched`.
   * Throws ConcurrencyConflict if a batch with this id already exists (another run won).
   */
  insertBuiltBatch(row: BatchRow, includedIds: readonly string[]): Promise<void>;
  /**
   * built|sent → sent with a new signature, only if the row still has `expect` status and tx_sig
   * (optimistic lock). Throws ConcurrencyConflict otherwise.
   */
  markSent(
    batchId: string,
    expect: { status: BatchStatus; txSig: string | null },
    sent: { txSig: string; lastValidBlockHeight: number; sentAt: number },
  ): Promise<void>;
  /** sent → confirmed; predictions of the batch → committed. */
  markConfirmed(batchId: string, txSig: string, at: { slot: number; blockTime: number }): Promise<void>;
  /** → failed; predictions of the batch → skipped(reason) when given. */
  markFailed(batchId: string, error: string, skipReason: SkipReason | null): Promise<void>;
  /** Increment and return the batch's consecutive failure count; stores the (redacted) error. */
  recordFailure(batchId: string, error: string): Promise<number>;
  /** Batch ids in `built` or `sent`. */
  inFlightBatches(): Promise<string[]>;
  /** Cycle ids that still have `pending` predictions. */
  cyclesWithPending(): Promise<string[]>;
}

export interface PublicFiles {
  put(key: string, body: Uint8Array | string, contentType: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

export interface Chain {
  /** Committer address (fee payer). */
  readonly address: string;
  /** Build, simulate and sign; does not send. */
  prepare(memo: string): Promise<PreparedMemo>;
  send(prepared: PreparedMemo): Promise<Signature>;
  status(signature: Signature, lastValidBlockHeight: bigint): Promise<CommitStatus>;
  wait(signature: Signature, lastValidBlockHeight: bigint): Promise<CommitStatus>;
  /** Committer balance in lamports (funding alert). */
  balance(): Promise<bigint>;
}

export type LogFields = Record<string, string | number | boolean | null | undefined>;
export type Log = (level: "info" | "warn" | "error", event: string, fields?: LogFields) => void;

export type CommitterDeps = {
  store: CommitterStore;
  files: PublicFiles;
  chain: Chain;
  /** Unix seconds. */
  now: () => number;
  log: Log;
  protocolHash: string | null;
  publicBaseUrl: string | null;
};

export class ConcurrencyConflict extends Error {
  override name = "ConcurrencyConflict";
}
export class CommitterConfigError extends Error {
  override name = "CommitterConfigError";
}
export class InvariantViolation extends Error {
  override name = "InvariantViolation";
}
