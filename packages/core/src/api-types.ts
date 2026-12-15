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

/**
 * Protocol P1 §7: the confirmatory test runs once, at 2026-12-15 00:00 UTC, on the 72 h head (primary). If the 72 h
 * rows miss the minimum sample, the same single test runs on the 24 h head instead (fixed fallback).
 */
export const CONFIRMATORY_ANALYSIS_AT = 1797292800;
export const CONFIRMATORY_HEAD = 72;
export const CONFIRMATORY_FALLBACK_HEAD = 24;
/** §7 (b): eligible rows have window end e ≤ analysis time − 30 h (2026-12-13 18:00 UTC). */
export const CONFIRMATORY_WINDOW_END_LAG_S = 30 * 3600;
/** §7: every committed model.json must verify by 2026-12-15 12:00 UTC, else the result is a protocol failure. */
export const CONFIRMATORY_VERIFY_DEADLINE = CONFIRMATORY_ANALYSIS_AT + 12 * 3600;

/** BUILD_SPEC §11.2: the label is the state at the window end. */
/**
 * Display bands for a death probability over the horizon shown next to it (design system): low < 10%,
 * elevated 10-30%, high >= 30%. Words, not color alone; "death risk", never "rug risk" (soft death is not a scam label).
 */
export const RISK_BANDS = { elevated: 0.1, high: 0.3 } as const;
export type RiskBand = "low" | "elevated" | "high";
export function riskBand(p: number): RiskBand {
  return p < RISK_BANDS.elevated ? "low" : p < RISK_BANDS.high ? "elevated" : "high";
}
export const riskWord = (p: number) => `${riskBand(p)} death risk`;

export const HEAD_LABEL: Record<z.infer<typeof Head>, string> = {
  24: "dead at hour 24",
  72: "dead at hour 72",
  168: "dead at day 7",
};
/** BUILD_SPEC §11.2: every 7-day number carries this sentence. */
export const SEVEN_DAY_CAVEAT =
  "Not yet validated out of sample; the 7-day head is checked only by the committed track record (protocol P1 §1).";

// ---------- batches ----------

export const BatchKindSchema = z.enum(["protocol", "commit", "resolve", "model", "confirmatory"]);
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
  /** Hashes whose rows enter the paired baseline-A comparison (rates models, i.e. baseline A itself, excluded). */
  baseline_a_hashes: z.array(Hex64),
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
const Interval = z.strictObject({ lo: Finite, hi: Finite });

export const ValidationStatus = z.enum([
  /** Scored once on the out-of-sample fold; numbers from the published report (protocol P1 §6, §8.1). */
  "reported",
  /** Scored, but below the protocol §7 minimum sample: n and events only. */
  "insufficient_sample",
  /** The split is infeasible (< 100 validation pools, §6). */
  "not_yet_evaluable",
  /** A trained hash whose validation report is not published (yet). */
  "not_scored",
  /** A `rates` model (baseline A itself): it has no validation fold. */
  "not_applicable",
]);

export const ValidationEntry = z.strictObject({
  h: Head,
  model_hash: Hex64,
  status: ValidationStatus,
  n: Count.nullable(),
  pools: Count.nullable(),
  deaths: Count.nullable(),
  brier: Estimate.nullable(),
  /** Paired Brier(main) − Brier(baseline A) on the validation rows, with its pool-bootstrap CI. */
  delta_brier_a: Estimate.nullable(),
  scored_at: z.string().nullable(),
  report_url: z.string().nullable(),
  /**
   * `scored_not_committed`: in the ledger, but no forecast was ever committed under this hash.
   * `scored_before_commit`: scored before the memo committing the hash confirmed on-chain.
   */
  flags: z.array(z.enum(["scored_not_committed", "scored_before_commit"])),
  note: z.string().nullable(),
});
export type ValidationEntry = z.infer<typeof ValidationEntry>;

const Baseline = z.strictObject({
  /** Paired rows (resolved, carrying the baseline's committed probability). */
  n: Count,
  brier: Finite,
  delta_brier: Estimate,
  /** Sensitivity: UTC commit-day bootstrap of ΔBrier (protocol §7). */
  delta_brier_day_ci: Interval.nullable(),
});

/** Metrics of a track-record cell as published by the API (only when the protocol §7 minimum sample is met). */
export const PublishedMetrics = z.strictObject({
  /** Resolved rows (dead + alive); `unresolvable` rows are counted separately and excluded from the metrics. */
  n: Count,
  pools: Count,
  deaths: Count,
  survivals: Count,
  unresolvable: Count,
  brier: Estimate,
  /** Sensitivity: UTC commit-day bootstrap of the Brier score (protocol §7). */
  brier_day_ci: Interval.nullable(),
  log_loss: Estimate,
  auc: Estimate.nullable(),
  /** Point value only: the binned ECE is bootstrap-biased, so its percentile interval is not published (ADR 003). */
  ece: Finite,
  reliability: z.array(z.strictObject({ n: Count, mean_p: Finite, mean_y: Finite, lo: MaybeFinite, hi: MaybeFinite })),
  /** Brier with every `unresolvable` row set to y = 1 / y = 0 (protocol P1 §8). */
  brier_bounds: z.strictObject({ unresolvable_dead: Finite, unresolvable_alive: Finite }),
  /** Sensitivity: `delisted` counted as alive (protocol §3). */
  brier_delisted_as_alive: MaybeFinite,
  /** Committed p_a on the paired rows of non-rates hashes (`hashes`); only when they meet the minimum sample. */
  baseline_a: Baseline.extend({ hashes: z.array(Hex64) }).nullable(),
  /** Committed p_b on the paired rows; only when they meet the minimum sample. Baseline C is not computed. */
  baseline_b: Baseline.nullable(),
});
export type PublishedMetrics = z.infer<typeof PublishedMetrics>;

export const ConfirmatorySampleSchema = z.strictObject({ n: Count, pools: Count, deaths: Count, survivals: Count });
export type ConfirmatorySample = z.infer<typeof ConfirmatorySampleSchema>;

/**
 * Protocol P1 §7 no-revert rule: `rates_after_non_rates` = a rates hash committed new records after the first
 * non-rates commit; `baseline_a_head_after_trained` = a hash committed with head `h` = `baseline_a` (or as a rates
 * model) after a hash with head `h` trained had committed. `first_at` = the first offending commit's block time.
 */
export const ModelOrderViolationSchema = z.strictObject({
  model_hash: Hex64,
  rule: z.enum(["rates_after_non_rates", "baseline_a_head_after_trained"]),
  h: z.union([z.literal(CONFIRMATORY_HEAD), z.literal(CONFIRMATORY_FALLBACK_HEAD)]).nullable(),
  first_at: UnixSeconds,
});
export type ModelOrderViolation = z.infer<typeof ModelOrderViolationSchema>;

/** The one confirmatory test (protocol P1 §7), stored once and never recomputed (D1 `confirmatory_results`). */
export const ConfirmatoryResult = z.strictObject({
  v: z.literal(1),
  computed_at: UnixSeconds,
  /**
   * `protocol_failure`: not every committed model.json verified against its hash by the verification deadline
   * (§7); distinct from `not_evaluable` (neither head met the minimum sample).
   */
  status: z.enum(["beats_a", "does_not_beat_a", "not_evaluable", "protocol_failure"]),
  analysis_at: UnixSeconds,
  /** Eligibility (b): window end e = floor_hour(s + h) ≤ this (analysis time − 30 h). */
  window_end_cutoff: UnixSeconds,
  /** The head the reported test ran on: 72 (primary) or 24 (fallback, §7). */
  head: z.union([z.literal(CONFIRMATORY_HEAD), z.literal(CONFIRMATORY_FALLBACK_HEAD)]),
  /** True iff the eligible 72 h rows missed the minimum sample and the test ran on the eligible 24 h rows. */
  fallback_used: z.boolean(),
  /** With the fallback: the eligible 72 h sample that missed the minimum; null otherwise. */
  primary_sample: ConfirmatorySampleSchema.nullable(),
  /** Hashes whose rows of `head` are eligible under (a). */
  hashes: z.array(Hex64),
  /** Committed `rates` hashes (baseline A itself: M0, M0.1), excluded under (a). */
  rates_hashes: z.array(Hex64),
  /** Committed non-rates hashes whose `head` is `baseline_a`, excluded under (a). */
  baseline_a_head_hashes: z.array(Hex64),
  /** Committed hashes whose model.json did not verify (non-empty only with `protocol_failure`). */
  unverified_hashes: z.array(Hex64),
  /** Breaches of the §7 no-revert rule (kind and heads) before the analysis time; reported, never hidden. */
  order_violations: z.array(ModelOrderViolationSchema),
  resolve_batches: z.array(z.string()),
  rows_sha256: Hex64,
  /** Eligible rows (a)–(d). */
  n: Count,
  pools: Count,
  deaths: Count,
  /** Rows meeting (a)+(b) but failing (c): outcome `unresolvable`. */
  unresolvable: Count,
  /** Rows meeting (a)+(b) but failing (c): no outcome confirmed on-chain by the analysis time. */
  unresolved: Count,
  /** Rows meeting (a)–(c) but failing (d): no committed p_a. */
  dropped_no_pa: Count,
  brier_model: MaybeFinite,
  brier_a: MaybeFinite,
  delta_brier: MaybeFinite,
  ci_pool: CiSchema.nullable(),
  ci_day: CiSchema.nullable(),
  ci_used: z.enum(["pool", "day"]).nullable(),
  resamples: Count,
  seed: z.number().int(),
});
export type ConfirmatoryResult = z.infer<typeof ConfirmatoryResult>;

/** CoinGecko gate usage, written by the engine's collect cron to D1 `gate_usage_snapshots`, read by /api/status. */
export const GateUsageSnapshot = z.strictObject({
  v: z.literal(1),
  computed_at: UnixSeconds,
  credits_total: Count,
  by_day: z.array(
    z.strictObject({ day: z.string(), category: z.string(), credits: Count, calls: Count, errors: Count }),
  ),
});
export type GateUsageSnapshot = z.infer<typeof GateUsageSnapshot>;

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
  /**
   * Estimates and intervals come from the latest nightly snapshot (`metrics_from: "nightly"`); only if none exists
   * yet, from the latest hourly one (no intervals). Pending / overdue / invalid counts use the latest of either.
   */
  snapshots: z.strictObject({
    nightly_at: UnixSeconds.nullable(),
    hourly_at: UnixSeconds.nullable(),
    metrics_from: z.enum(["nightly", "hourly"]).nullable(),
  }),
  /** Everything on the track record is descriptive; only `confirmatory.result` is the protocol §7 test. */
  confirmatory: z.strictObject({
    analysis_at: UnixSeconds,
    /** Primary head (72); `fallback_head` (24) is used only if the 72 h rows miss the minimum sample. */
    head: z.literal(CONFIRMATORY_HEAD),
    fallback_head: z.literal(CONFIRMATORY_FALLBACK_HEAD),
    /** The stored result; `result.head` is the head the reported test ran on. */
    result: ConfirmatoryResult.nullable(),
    /** The protocol §9 sentence for the result (or that the test has not run yet). */
    verdict: z.string(),
  }),
  /** Replay mode: collection stopped; the latest data time (null in other modes). */
  frozen_at: UnixSeconds.nullable(),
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
  /** Confirmed batches and the records they hold, by kind. */
  totals: z.strictObject({
    commit_batches: Count,
    resolve_batches: Count,
    committed_records: Count,
    resolved_records: Count,
  }),
  decision_points: z.array(z.strictObject({ status: z.string(), n: Count })),
  gate: z.discriminatedUnion("available", [
    z.strictObject({
      available: z.literal(true),
      /** When the engine's collect cron last recorded the gate ledger. */
      as_of: UnixSeconds,
      credits_total: Count,
      by_day: z.array(
        z.strictObject({ day: z.string(), category: z.string(), credits: Count, calls: Count, errors: Count }),
      ),
    }),
    z.strictObject({ available: z.literal(false), reason: z.string() }),
  ]),
});
export type StatusResponse = z.infer<typeof StatusResponse>;

// ---------- /api/model-runs (ADR 012) ----------

/** Every nightly build, validation score and activation, newest first. A failed build is listed like any other. */
export const ModelRunsResponse = z.strictObject({
  generated_at: UnixSeconds,
  active_model_hash: Hex64.nullable(),
  builds: z.array(
    z.strictObject({
      run_date: z.string(),
      status: z.enum(["passed", "gate_failed", "no_split", "failed"]),
      model_hash: Hex64.nullable(),
      model_url: z.string().nullable(),
      export_sha256: Hex64,
      failures: z.array(z.string()),
      created_at: UnixSeconds,
    }),
  ),
  validations: z.array(
    z.strictObject({
      model_hash: Hex64,
      scored_at: UnixSeconds,
      /** `rug-actuary-report/v1` as scored. Descriptive: never a claim that the model beats a baseline. */
      report: z.record(z.string(), z.unknown()),
    }),
  ),
  activations: z.array(
    z.strictObject({
      model_hash: Hex64,
      prev_model_hash: Hex64,
      activated_at: UnixSeconds,
      source: z.enum(["nightly", "manual"]),
      /** Why a person switched the model; null for the nightly job. */
      reason: z.string().nullable(),
    }),
  ),
});
export type ModelRunsResponse = z.infer<typeof ModelRunsResponse>;

// ---------- Survival-market feed (GET /api/markets) ----------

/**
 * One committed forecast read as a binary market question: "is this pool's token dead (label L1) at hour `h` after
 * `t0`?". `p_death` is our committed probability (a reference price, not a quote). `resolves_at` is the label window
 * end e (protocol P1 §3); the outcome is final only once it sits in a confirmed resolve batch committed on Solana.
 */
export const MarketQuestion = z.strictObject({
  /** Prediction id `${batch}:${pool}:${h}`: the leaf key in the commit batch and the outcome's `prediction_id`. */
  id: z.string().min(1),
  pool: SolanaAddress,
  mint: SolanaAddress,
  dex: z.string(),
  quote: z.string(),
  t0: UnixSeconds,
  /** Pool age at the forecast, in hours (decision point 1 | 6 | 24 | 72). */
  offset_h: z.union([z.literal(1), z.literal(6), z.literal(24), z.literal(72)]),
  h: Head,
  resolves_at: UnixSeconds,
  p_death: z.number().min(0).max(1),
  model_hash: Hex64,
  commit: z.strictObject({
    batch_id: BatchId,
    tx_sig: z.string().nullable(),
    block_time: UnixSeconds.nullable(),
    /** Merkle inclusion proof of the prediction record against the committed root. */
    proof_url: z.string(),
  }),
  /** Null while open (not yet in a confirmed resolve batch). */
  outcome: z
    .strictObject({
      status: z.enum(["dead", "alive", "unresolvable"]),
      died: z.boolean().nullable(),
      death_time: UnixSeconds.nullable(),
      death_reason: z.enum(["price", "reserve", "delisted", "inactive"]).nullable(),
      resolve_batch_id: BatchId,
      tx_sig: z.string().nullable(),
      block_time: UnixSeconds.nullable(),
      /** Public JSONL of the resolve batch (outcome records; the verifier rebuilds its Merkle root). */
      records_url: z.string(),
    })
    .nullable(),
});
export type MarketQuestion = z.infer<typeof MarketQuestion>;

export const MarketsQuery = z.strictObject({
  state: z.enum(["open", "resolved"]).default("open"),
  h: z.coerce.number().pipe(Head).optional(),
  /** Only questions asked at or after this pool age (hours): older pools die far less often, so p is less extreme. */
  min_offset_h: z.coerce
    .number()
    .pipe(z.union([z.literal(1), z.literal(6), z.literal(24), z.literal(72)]))
    .optional(),
  /** Only questions whose committed p_death is at most this. */
  max_p: z.coerce.number().min(0).max(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Opaque cursor from `next_cursor`. */
  cursor: z
    .string()
    .regex(/^\d+:[^\s]+$/)
    .optional(),
});
export type MarketsQuery = z.infer<typeof MarketsQuery>;

export const MarketsResponse = z.strictObject({
  generated_at: UnixSeconds,
  mode: z.enum(["live", "replay", "fixtures"]),
  state: z.enum(["open", "resolved"]),
  questions: z.array(MarketQuestion),
  next_cursor: z.string().nullable(),
  label: z.literal("Rug Actuary estimate"),
  attribution: z.string(),
  /** How a market settles against this feed (one paragraph, normative wording lives in docs/protocol.md). */
  settlement: z.string(),
});
export type MarketsResponse = z.infer<typeof MarketsResponse>;
