/**
 * Public API contract of the web Worker (BUILD_SPEC §12), shared by the Worker (output validation) and the
 * SPA (input validation). Also the JSON stored in `metrics_snapshots.json` (BUILD_SPEC §6.5, protocol P1 §7–§8).
 * Pure: schemas and constants only.
 */
import { z } from "zod";
import type { CellMetrics } from "./evaluation";
import { BatchId, PredictionRecord } from "./records";

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const UnixSeconds = z.number().int().nonnegative();
const Count = z.number().int().nonnegative();
/** Base58 Solana address (32 bytes encode to 32–44 chars). */
export const SolanaAddress = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 address");
/** Base58 transaction signature (64 bytes encode to 64–88 chars). */
export const TxSignature = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/, "base58 signature");
export const Head = z.union([z.literal(24), z.literal(72), z.literal(168)]);

export const Mode = z.enum(["live", "replay", "fixtures"]);
export type Mode = z.infer<typeof Mode>;

export const ApiError = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) });
export type ApiError = z.infer<typeof ApiError>;

/** Protocol P1 §7: the confirmatory test runs once, at 2026-12-15 00:00 UTC, on the 72 h head. */
export const CONFIRMATORY_ANALYSIS_AT = 1797292800;
export const CONFIRMATORY_HEAD = 72;

/** BUILD_SPEC §11.2: the label is the state at the window end. */
export const HEAD_LABEL: Record<z.infer<typeof Head>, string> = {
  24: "dead at hour 24",
  72: "dead at hour 72",
  168: "dead at day 7",
};
/** BUILD_SPEC §11.2: every 7-day number carries this sentence. */
export const SEVEN_DAY_CAVEAT =
  "Not yet validated out of sample; the 7-day head is checked only by the committed track record (protocol P1 §1).";

// ---------- batches ----------

export const BatchKindSchema = z.enum(["protocol", "commit", "resolve", "model"]);
export const BatchSummary = z.strictObject({
  batch_id: BatchId,
  kind: BatchKindSchema,
  created_at: UnixSeconds,
  n: Count,
  merkle_root: Hex64.nullable(),
  model_hash: Hex64.nullable(),
  protocol_hash: Hex64.nullable(),
  memo: z.string().max(500),
  tx_sig: TxSignature.nullable(),
  slot: Count.nullable(),
  block_time: UnixSeconds.nullable(),
  /** Batch Brier from a resolve memo (`brier=`); null for other kinds or `NaN`. */
  brier: z.number().nullable(),
  public_url: z.string().nullable(),
  explorer_url: z.string().nullable(),
});
export type BatchSummary = z.infer<typeof BatchSummary>;

export const BatchList = z.strictObject({ batches: z.array(BatchSummary), next_cursor: z.string().nullable() });
export type BatchList = z.infer<typeof BatchList>;

export const BatchDetail = z.strictObject({
  ...BatchSummary.shape,
  manifest_url: z.string().nullable(),
  verify_command: z.string(),
});
export type BatchDetail = z.infer<typeof BatchDetail>;

export const ProofStepSchema = z.strictObject({ sibling: Hex64, side: z.enum(["left", "right"]) });
export const ProofResponse = z.strictObject({
  batch_id: BatchId,
  id: z.string(),
  pool: SolanaAddress,
  h: Head,
  index: Count,
  /** Leaf hash: sha256(0x00 ‖ JCS bytes of `record`). */
  leaf: Hex64,
  record: PredictionRecord,
  proof: z.array(ProofStepSchema),
  root: Hex64,
});
export type ProofResponse = z.infer<typeof ProofResponse>;
export const PoolProofs = z.strictObject({ batch_id: BatchId, pool: SolanaAddress, proofs: z.array(ProofResponse) });
export type PoolProofs = z.infer<typeof PoolProofs>;

// ---------- predictions ----------

export const PoolPrediction = z.strictObject({
  id: z.string(),
  batch_id: BatchId,
  t0: UnixSeconds,
  offset_h: z.number().int(),
  h: Head,
  model_hash: Hex64,
  p_death: z.number().min(0).max(1),
  p_a: z.number().min(0).max(1).nullable(),
  tx_sig: TxSignature.nullable(),
  block_time: UnixSeconds.nullable(),
  proof_url: z.string(),
});
export const PredictionsResponse = z.strictObject({ pool: SolanaAddress, predictions: z.array(PoolPrediction) });
export type PredictionsResponse = z.infer<typeof PredictionsResponse>;

// ---------- metrics snapshot (stored in D1 metrics_snapshots.json; written by the resolver, ADR 003) ----------

const Finite = z.number().finite();
const MaybeFinite = Finite.nullable();

/** Percentile bootstrap interval with the number of valid (non-NaN) replicates (evaluation.ts). */
export const CiSchema = z.strictObject({ lo: Finite, hi: Finite, valid: Count });

const EvalReliabilityBin = z.strictObject({ n: Count, mean_p: Finite, mean_y: Finite, p_min: Finite, p_max: Finite });

/** `cellMetrics()` output (evaluation.ts); the annotation keeps schema and type in lockstep. */
export const CellMetricsSchema: z.ZodType<CellMetrics> = z.strictObject({
  n: Count,
  resolved: Count,
  deaths: Count,
  survivals: Count,
  pools: Count,
  unresolvable: Count,
  unresolvable_ohlcv: Count,
  unresolvable_reserve: Count,
  delisted: Count,
  death_reasons: z.strictObject({ price: Count, reserve: Count, delisted: Count, inactive: Count }),
  brier: MaybeFinite,
  log_loss: MaybeFinite,
  auc: MaybeFinite,
  ece: MaybeFinite,
  reliability: z.array(EvalReliabilityBin),
  brier_unresolvable_as_dead: MaybeFinite,
  brier_unresolvable_as_alive: MaybeFinite,
  brier_delisted_as_alive: MaybeFinite,
  brier_a: MaybeFinite,
  n_a: Count,
  delta_brier_a: MaybeFinite,
  brier_b: MaybeFinite,
  n_b: Count,
  delta_brier_b: MaybeFinite,
  sufficient_sample: z.boolean(),
  sufficient_sample_a: z.boolean(),
  sufficient_sample_b: z.boolean(),
  incomplete: z.boolean(),
});

const CiMap = z.record(z.string(), CiSchema.nullable());

export const MetricsSnapshotCell = z.strictObject({
  h: Head,
  /** null = pooled over every model hash of the head. */
  model_hash: Hex64.nullable(),
  first_commit: UnixSeconds.nullable(),
  last_commit: UnixSeconds.nullable(),
  committed: Count,
  /** Committed records whose outcome is not final yet. */
  pending: Count,
  /** Pending records past e + 27 h (stuck or invalid rows stay visible, protocol §2). */
  overdue: Count,
  /** Pending records the resolver marked `invalid` (permanent failure, logged); never silently dropped. */
  invalid: Count,
  skipped: z.record(z.string(), Count),
  metrics: CellMetricsSchema,
  /** Nightly only: bootstrap CIs grouped by pool (primary) and by UTC commit day (sensitivity). */
  ci_pool: CiMap.optional(),
  ci_day: CiMap.optional(),
  /** Nightly only: per reliability bin, CI of the observed rate (pool bootstrap, bin membership fixed). */
  ci_reliability_pool: z.array(CiSchema.nullable()).optional(),
});
export type MetricsSnapshotCell = z.infer<typeof MetricsSnapshotCell>;

/** The single `metrics_snapshots.json` format: written by the resolver, read by GET /api/track-record. */
export const MetricsSnapshot = z.strictObject({
  v: z.literal(1),
  kind: z.enum(["hourly", "nightly"]),
  computed_at: UnixSeconds,
  label_version: z.string(),
  note: z.string(),
  cells: z.array(MetricsSnapshotCell),
});
export type MetricsSnapshot = z.infer<typeof MetricsSnapshot>;

/** Point estimate with its 95% pool-bootstrap interval (null bounds when no nightly CI exists). */
export const Estimate = z.strictObject({ value: Finite, lo: MaybeFinite, hi: MaybeFinite });
export type Estimate = z.infer<typeof Estimate>;

export const ValidationEntry = z.strictObject({
  h: Head,
  model_hash: Hex64.nullable(),
  status: z.enum(["not_yet_evaluable", "reported"]),
  pools: Count,
  n: Count,
  brier: Estimate.nullable(),
  note: z.string().nullable(),
});
export type ValidationEntry = z.infer<typeof ValidationEntry>;

/** Metrics of a track-record cell as published by the API (only when the protocol §7 minimum sample is met). */
export const PublishedMetrics = z.strictObject({
  n: Count,
  pools: Count,
  deaths: Count,
  survivals: Count,
  unresolvable: Count,
  brier: Estimate,
  log_loss: Estimate,
  auc: Estimate.nullable(),
  ece: Estimate,
  reliability: z.array(z.strictObject({ n: Count, mean_p: Finite, mean_y: Finite, lo: MaybeFinite, hi: MaybeFinite })),
  /** Brier with every `unresolvable` row set to y = 1 / y = 0 (protocol P1 §8). */
  brier_bounds: z.strictObject({ unresolvable_dead: Finite, unresolvable_alive: Finite }),
  /** Sensitivity: `delisted` counted as alive (protocol §3). */
  brier_delisted_as_alive: MaybeFinite,
  /** Committed p_a on the paired rows; only when those rows meet the minimum sample (protocol §7). */
  baseline_a: z.strictObject({ n: Count, brier: Finite, delta_brier: Estimate }).nullable(),
});
export type PublishedMetrics = z.infer<typeof PublishedMetrics>;

// ---------- /api/track-record ----------

export const ReasonCount = z.strictObject({ reason: z.string(), n: Count });
export const SampleStateSchema = z.enum(["no_data", "insufficient_sample", "ok"]);

export const TrackRecordCell = z.strictObject({
  h: Head,
  model_hash: Hex64.nullable(),
  first_commit_at: UnixSeconds.nullable(),
  last_commit_at: UnixSeconds.nullable(),
  counts: z.strictObject({
    /** In-scope decision points that reached a record: committed + skipped + in flight. */
    due: Count,
    committed: Count,
    in_flight: Count,
    skipped: z.array(ReasonCount),
    /** dead + alive with an on-chain resolve batch. */
    resolved: Count,
    dead: Count,
    alive: Count,
    unresolvable: Count,
    delisted: Count,
    /** Distinct pools among resolved rows. */
    pools: Count,
    /** From the snapshot: pending records past e + 27 h (null without a snapshot). */
    overdue: Count.nullable(),
    /** From the snapshot: pending records the resolver marked invalid (null without a snapshot). */
    invalid: Count.nullable(),
  }),
  sample: SampleStateSchema,
  incomplete: z.boolean(),
  /** Published only when the sample meets protocol P1 §7 minimums; otherwise null. */
  metrics: PublishedMetrics.nullable(),
});
export type TrackRecordCell = z.infer<typeof TrackRecordCell>;

export const TrackRecordHead = z.strictObject({
  h: Head,
  label: z.string(),
  caveat: z.string().nullable(),
  pooled: TrackRecordCell,
  by_model: z.array(TrackRecordCell),
});
export type TrackRecordHead = z.infer<typeof TrackRecordHead>;

export const TrackRecord = z.strictObject({
  generated_at: UnixSeconds,
  mode: Mode,
  protocol_version: z.literal("P1"),
  /** No committed forecast yet. */
  empty: z.boolean(),
  protocol: BatchSummary.nullable(),
  latest_commit: BatchSummary.nullable(),
  totals: z.strictObject({
    commit_batches: Count,
    resolve_batches: Count,
    committed_records: Count,
    resolved_records: Count,
  }),
  snapshot_at: UnixSeconds.nullable(),
  /** Nightly snapshots carry bootstrap CIs; an hourly one (used only before the first nightly) does not. */
  snapshot_kind: z.enum(["hourly", "nightly"]).nullable(),
  analysis: z.enum(["interim", "confirmatory"]),
  confirmatory: z.strictObject({ analysis_at: UnixSeconds, head: z.literal(CONFIRMATORY_HEAD) }),
  heads: z.array(TrackRecordHead),
  validation: z.array(ValidationEntry),
  /** Decision points skipped before the scope check (protocol P1 §8). */
  scope_unknown: z.array(ReasonCount),
  out_of_scope: z.array(ReasonCount),
  verify: z.strictObject({ base_url: z.string().nullable(), committer: SolanaAddress.nullable() }),
});
export type TrackRecord = z.infer<typeof TrackRecord>;

// ---------- /api/models/:hash, /api/status ----------

export const ModelResponse = z.strictObject({
  model_hash: Hex64,
  kind: z.string(),
  feature_version: z.string(),
  label_version: z.string(),
  card: z.record(z.string(), z.unknown()).nullable(),
  model: z.record(z.string(), z.unknown()),
});
export type ModelResponse = z.infer<typeof ModelResponse>;

export const StatusResponse = z.strictObject({
  mode: Mode,
  model_hash: Hex64.nullable(),
  generated_at: UnixSeconds,
  latest: z.strictObject({
    commit: BatchSummary.nullable(),
    resolve: BatchSummary.nullable(),
    snapshot_at: UnixSeconds.nullable(),
  }),
  decision_points: z.array(z.strictObject({ status: z.string(), n: Count })),
  gate: z.discriminatedUnion("available", [
    z.strictObject({
      available: z.literal(true),
      credits_total: Count,
      by_day: z.array(
        z.strictObject({ day: z.string(), category: z.string(), credits: Count, calls: Count, errors: Count }),
      ),
    }),
    z.strictObject({ available: z.literal(false), reason: z.string() }),
  ]),
});
export type StatusResponse = z.infer<typeof StatusResponse>;
