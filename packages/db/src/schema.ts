/**
 * D1 schema (BUILD_SPEC §6.5). Time = unix seconds INTEGER. USD = REAL.
 * Token/lamport amounts = TEXT decimal strings, never JS numbers.
 */
import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const pools = sqliteTable(
  "pools",
  {
    poolAddress: text("pool_address").primaryKey(),
    dexId: text("dex_id").notNull(),
    baseMint: text("base_mint").notNull(),
    quoteMint: text("quote_mint").notNull(),
    quoteKind: text("quote_kind", { enum: ["SOL", "USDC", "RWA_STOCK", "OTHER"] }).notNull(),
    launchpad: text("launchpad"),
    developerAddress: text("developer_address"),
    createdAt: integer("created_at").notNull(),
    firstSeenAt: integer("first_seen_at").notNull(),
    source: text("source", { enum: ["forward", "backfill"] }).notNull(),
    inScope: integer("in_scope", { mode: "boolean" }),
    scopeReason: text("scope_reason"),
    // `to` (= t0) of the last trades/range fetch; trades up to it are stored in R2 RAW (trades/<pool>/…).
    lastTradesTs: integer("last_trades_ts"),
    // Literal tokenInfo signals (protocol §4), stored once at the first prediction job; null until read.
    gtCategoryPumpfun: integer("gt_category_pumpfun"),
    launchpadDetailsPresent: integer("launchpad_details_present"),
    // Set when a job hit budget:trades_cap: later decision points of the pool skip with no CoinGecko call.
    tradesCappedAt: integer("trades_capped_at"),
    // Display only (never a feature): base token name/symbol from the discovery response's `included`, sanitized.
    baseName: text("base_name"),
    baseSymbol: text("base_symbol"),
  },
  (t) => [index("pools_base_mint_idx").on(t.baseMint), index("pools_created_at_idx").on(t.createdAt)],
);

export const snapshots = sqliteTable(
  "snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    poolAddress: text("pool_address").notNull(),
    ts: integer("ts").notNull(),
    priceUsd: real("price_usd"),
    reserveUsd: real("reserve_usd"),
    volH1: real("vol_h1"),
    volH24: real("vol_h24"),
    txH1: integer("tx_h1"),
    gtScore: real("gt_score"),
    holders: integer("holders"),
    top10Pct: real("top10_pct"),
    lockedLiqPct: real("locked_liq_pct"),
    offsetH: integer("offset_h"), // decision point this snapshot was taken for (1|6|24|72)
    volH6: real("vol_h6"),
    txH6: integer("tx_h6"),
    rawKeys: text("raw_keys", { mode: "json" }).$type<string[]>().notNull(),
  },
  (t) => [index("snapshots_pool_ts_idx").on(t.poolAddress, t.ts)],
);

export const decisionPoints = sqliteTable(
  "decision_points",
  {
    poolAddress: text("pool_address").notNull(),
    offsetH: integer("offset_h").notNull(),
    dueAt: integer("due_at").notNull(),
    // pending → queued (snapshot taken, PoolJob enqueued) → done (predictions written) | skipped (reason)
    status: text("status", { enum: ["pending", "queued", "done", "skipped"] }).notNull(),
    reason: text("reason"),
    t0: integer("t0"), // fetch time of the pools/multi snapshot (protocol P1 §2)
    snapshotId: integer("snapshot_id"),
    modelHash: text("model_hash"), // MODEL_HASH active when the point was processed (null if unset)
    jobErrors: integer("job_errors").notNull().default(0), // PoolJob errors (gate-wait retries not counted)
    jobCredits: integer("job_credits").notNull().default(0), // CoinGecko calls spent by PoolJob runs (all attempts)
  },
  (t) => [
    primaryKey({ columns: [t.poolAddress, t.offsetH] }),
    index("decision_points_due_idx").on(t.status, t.dueAt),
    // Covers the skip-reason counts of /api/track-record: most rows are skipped, so row lookups read the whole table.
    index("decision_points_status_reason_idx").on(t.status, t.reason),
  ],
);

export const features = sqliteTable(
  "features",
  {
    poolAddress: text("pool_address").notNull(),
    t0: integer("t0").notNull(),
    featureVersion: text("feature_version").notNull(),
    json: text("json").notNull(),
  },
  (t) => [primaryKey({ columns: [t.poolAddress, t.t0, t.featureVersion] })],
);

export const predictions = sqliteTable(
  "predictions",
  {
    id: text("id").primaryKey(), // `${batch_id}:${pool_address}:${h}` (one row per head, BUILD_SPEC §9.1)
    batchId: text("batch_id").notNull(),
    poolAddress: text("pool_address").notNull(),
    t0: integer("t0").notNull(),
    offsetH: integer("offset_h").notNull(), // decision point (1|6|24|72)
    h: integer("h").notNull(), // head (24|72|168)
    // pending → batched (in a built batch) → committed (memo confirmed) | skipped (e.g. commit_late)
    status: text("status", { enum: ["pending", "batched", "committed", "skipped"] })
      .notNull()
      .default("pending"),
    skipReason: text("skip_reason"),
    modelHash: text("model_hash").notNull(),
    featureVersion: text("feature_version").notNull(),
    labelVersion: text("label_version").notNull(),
    pDeath: real("p_death").notNull(),
    elFrac: real("el_frac").notNull(),
    lgd: real("lgd").notNull(),
    priceT0: real("price_t0").notNull(),
    reserveT0: real("reserve_t0").notNull(),
    gtScoreT0: real("gt_score_t0"),
    recordJcs: text("record_jcs").notNull(),
    leafHash: text("leaf_hash").notNull(),
  },
  (t) => [
    index("predictions_batch_idx").on(t.batchId, t.status),
    index("predictions_pool_t0_idx").on(t.poolAddress, t.t0),
    index("predictions_status_idx").on(t.status),
    /** /api/latest: newest records per head. */
    index("predictions_h_t0_idx").on(t.h, t.t0),
  ],
);

export const batches = sqliteTable(
  "batches",
  {
    batchId: text("batch_id").primaryKey(),
    kind: text("kind", { enum: ["protocol", "commit", "resolve", "model", "confirmatory"] }).notNull(),
    createdAt: integer("created_at").notNull(),
    n: integer("n").notNull(),
    merkleRoot: text("merkle_root"),
    protocolHash: text("protocol_hash"),
    modelHash: text("model_hash"),
    memo: text("memo").notNull(),
    txSig: text("tx_sig"),
    slot: integer("slot"),
    blockTime: integer("block_time"),
    publicUrl: text("public_url"),
    status: text("status", { enum: ["built", "sent", "confirmed", "failed"] }).notNull(),
    lastValidBlockHeight: integer("last_valid_block_height"), // of the blockhash used for tx_sig
    sentAt: integer("sent_at"),
    error: text("error"),
    failures: integer("failures").notNull().default(0), // consecutive committer errors on this batch
  },
  (t) => [index("batches_kind_created_idx").on(t.kind, t.createdAt), index("batches_status_idx").on(t.status)],
);

export const outcomes = sqliteTable(
  "outcomes",
  {
    predictionId: text("prediction_id").primaryKey(), // `${batch_id}:${pool_address}:${h}`
    labelVersion: text("label_version").notNull(),
    h: integer("h").notNull(), // head (24|72|168); a resolve batch holds one head
    status: text("status", { enum: ["dead", "alive", "unresolvable"] }).notNull(),
    reason: text("reason", { enum: ["ohlcv", "reserve"] }), // unresolvable only
    died: integer("died", { mode: "boolean" }), // null when unresolvable
    deathTime: integer("death_time"),
    deathReason: text("death_reason", { enum: ["price", "reserve", "delisted", "inactive"] }),
    endPrice: real("end_price"),
    endPriceRatio: real("end_price_ratio"),
    endReserveUsd: real("end_reserve_usd"),
    tailVolumeUsd: real("tail_volume_usd"),
    reserveObservedAt: integer("reserve_observed_at"),
    resolvedAt: integer("resolved_at").notNull(),
    resolveBatchId: text("resolve_batch_id").notNull(),
    // Canonical JSON of the outcome record (frozen bytes of the resolve batch leaf). Always written by the resolver.
    recordJcs: text("record_jcs"),
  },
  (t) => [index("outcomes_resolve_batch_idx").on(t.resolveBatchId), index("outcomes_h_status_idx").on(t.h, t.status)],
);

/**
 * Resolver OHLCV attempts per committed prediction (protocol P1 §3 step 3): at most 3, at ≈ e + 1 h, e + 6 h,
 * e + 24 h. The first valid series is kept (`series_json` = the carry-forward series used by the label;
 * `raw_key` = the raw response in R2 RAW) and never replaced. Budget refusals are not attempts.
 */
export const resolverOhlcv = sqliteTable(
  "resolver_ohlcv",
  {
    predictionId: text("prediction_id").primaryKey(),
    poolAddress: text("pool_address").notNull(),
    e: integer("e").notNull(),
    // invalid: permanent resolver failure (bad record / invariant); excluded from candidates, reported in metrics
    status: text("status", { enum: ["pending", "valid", "failed", "invalid"] }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastAttemptAt: integer("last_attempt_at"),
    lastError: text("last_error"),
    fetchedAt: integer("fetched_at"),
    rawKey: text("raw_key"),
    seriesJson: text("series_json"),
    // Append-only JSON array of every attempt: {at, error, raw_key} (audit of the e + 1 h / 6 h / 24 h attempts).
    attemptsLog: text("attempts_log").notNull().default("[]"),
  },
  (t) => [index("resolver_ohlcv_status_idx").on(t.status)],
);

export const trainRows = sqliteTable(
  "train_rows",
  {
    poolAddress: text("pool_address").notNull(),
    t0: integer("t0").notNull(),
    featureVersion: text("feature_version").notNull(),
    labelVersion: text("label_version").notNull(),
    featuresJson: text("features_json").notNull(),
    died: integer("died", { mode: "boolean" }).notNull(),
    deathTime: integer("death_time"),
    lossFrac: real("loss_frac").notNull(),
    source: text("source", { enum: ["forward", "backfill"] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.poolAddress, t.t0, t.featureVersion, t.labelVersion] })],
);

export const cohortStats = sqliteTable(
  "cohort_stats",
  {
    cohortKey: text("cohort_key").notNull(),
    computedAt: integer("computed_at").notNull(),
    json: text("json").notNull(),
  },
  (t) => [primaryKey({ columns: [t.cohortKey, t.computedAt] })],
);

export const metricsSnapshots = sqliteTable("metrics_snapshots", {
  computedAt: integer("computed_at").primaryKey(),
  json: text("json").notNull(),
});

/**
 * The protocol P1 §7 confirmatory test: one row per analysis time, written once by the nightly cron after that time
 * (`INSERT OR IGNORE`); triggers in migration 0006 forbid UPDATE and DELETE. `json` = core `ConfirmatoryResult`.
 */
export const confirmatoryResults = sqliteTable("confirmatory_results", {
  analysisAt: integer("analysis_at").primaryKey(),
  computedAt: integer("computed_at").notNull(),
  json: text("json").notNull(),
});

/** CoinGecko gate usage recorded by the collect cron for /api/status (core `GateUsageSnapshot`). */
export const gateUsageSnapshots = sqliteTable("gate_usage_snapshots", {
  computedAt: integer("computed_at").primaryKey(),
  json: text("json").notNull(),
});

/**
 * CoinGecko SOL/USD (`simplePriceSol`) recorded by the collect cron. The web Worker has no CoinGecko key; it
 * cross-checks Jupiter's SOL price against the latest row before building a capped buy (ADR 008, review M3).
 */
export const solPriceSnapshots = sqliteTable("sol_price_snapshots", {
  observedAt: integer("observed_at").primaryKey(),
  usd: real("usd").notNull(),
});

/**
 * Global daily request counters for the web Worker's Helius-backed paths (`rpc` = /api/rpc proxy, `build` = capped
 * buy builds): a kill switch over all IPs and locations (ADR 008, review M1). Written by the web Worker.
 */
export const webDailyUsage = sqliteTable(
  "web_daily_usage",
  {
    day: text("day").notNull(),
    kind: text("kind").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.day, t.kind] })],
);

export const apiUsage = sqliteTable(
  "api_usage",
  {
    day: text("day").notNull(),
    category: text("category").notNull(),
    calls: integer("calls").notNull().default(0),
    errors: integer("errors").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.category] })],
);

/**
 * Backfill discovery progress per creation-hour slice and DEX (ADR 007): `slice_key` = `${slice_start}:${dex}`.
 * A `done` slice is never listed again, so a re-run (or a resumed run) samples the same pools.
 */
export const backfillProgress = sqliteTable("backfill_progress", {
  sliceKey: text("slice_key").primaryKey(),
  status: text("status", { enum: ["pending", "running", "done", "failed"] }).notNull(),
  pools: integer("pools").notNull().default(0), // sampled pools
  updatedAt: integer("updated_at").notNull(),
  runId: text("run_id"),
  listed: integer("listed"), // megafilter items listed for the slice window (all pages read)
  candidates: integer("candidates"), // created in the slice hour and statically in scope (dex, quote, not major)
  pages: integer("pages"),
  truncated: integer("truncated", { mode: "boolean" }), // page cap reached with a full last page
  invalid: integer("invalid"), // megafilter items that failed the schema (dropped)
  // sample: pools sampled for the backfill; probe / probe_baseline: an hour listed only to measure megafilter
  // loss against the forward table / the ADR 001 baseline file (forward_n = reference pools)
  kind: text("kind", { enum: ["sample", "probe", "probe_baseline"] }),
  forwardN: integer("forward_n"), // probe: forward pools created in the hour (same DEX)
  forwardMissing: integer("forward_missing"), // probe: of those, not returned by megafilter
});

/** One BackfillWorkflow run: parameters, run credit cap and its ledger (ADR 007). */
export const backfillRuns = sqliteTable("backfill_runs", {
  runId: text("run_id").primaryKey(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  // running → done | stopped (reason: stop request, run_cap, daily_reserved, hard_cap, auth…) | failed
  status: text("status", { enum: ["running", "stopping", "done", "stopped", "failed"] }).notNull(),
  reason: text("reason"),
  paramsJson: text("params_json").notNull(),
  creditCap: integer("credit_cap").notNull(),
  creditsUsed: integer("credits_used").notNull().default(0),
  mode: text("mode", { enum: ["full", "label_only"] })
    .notNull()
    .default("full"),
  // Reserve proxy per offset and its calibration (JSON), fixed at run start.
  proxyJson: text("proxy_json"),
  // min(pools.first_seen_at) at run start: slices from this hour on are forward-covered and never sampled.
  forwardCutoff: integer("forward_cutoff"),
  summaryJson: text("summary_json"),
});

/**
 * Pools sampled by the backfill. Kept apart from `pools` (forward population) on purpose: backfill pools never get
 * decision points, predictions or commits.
 */
export const backfillPools = sqliteTable(
  "backfill_pools",
  {
    poolAddress: text("pool_address").primaryKey(),
    sliceStart: integer("slice_start").notNull(),
    dexId: text("dex_id").notNull(),
    baseMint: text("base_mint").notNull(),
    quoteMint: text("quote_mint").notNull(),
    quoteKind: text("quote_kind", { enum: ["SOL", "USDC", "RWA_STOCK", "OTHER"] }).notNull(),
    createdAt: integer("created_at").notNull(),
    discoveredAt: integer("discovered_at").notNull(),
    runId: text("run_id").notNull(), // run that sampled the pool
    // pending → featured (points written; labels may wait for later heads) → done | skipped (reason)
    status: text("status", { enum: ["pending", "featured", "done", "skipped"] }).notNull(),
    reason: text("reason"),
    errors: integer("errors").notNull().default(0),
    developerAddress: text("developer_address"),
    tradesPages: integer("trades_pages").notNull().default(0),
    liqComplete: integer("liq_complete", { mode: "boolean" }), // null: not fetched; false: page cap (lp features NaN)
    rawKeysJson: text("raw_keys_json").notNull().default("[]"), // R2 RAW keys of every response used
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("backfill_pools_status_idx").on(t.status, t.createdAt)],
);

/** Point-in-time state, scope and F1 vector of a backfill pool at t0 = backfillT0(created, offset) (core backfill.ts). */
export const backfillPoints = sqliteTable(
  "backfill_points",
  {
    poolAddress: text("pool_address").notNull(),
    offsetH: integer("offset_h").notNull(),
    t0: integer("t0").notNull(),
    inScope: integer("in_scope", { mode: "boolean" }).notNull(),
    // not_matured | ohlcv_empty | prescreen | proxy_unavailable | trades_cap | activity | reserve_proxy | major | …
    scopeReason: text("scope_reason"),
    trades6h: integer("trades_6h"),
    vol6hUsd: real("vol_6h_usd"),
    candleVol6hUsd: real("candle_vol_6h_usd"),
    priceT0: real("price_t0"), // rounded to 6 significant digits (protocol §2)
    featureVersion: text("feature_version"),
    featuresJson: text("features_json"),
    featuresSha256: text("features_sha256"),
    proxyJson: text("proxy_json"), // the offset's proxy rule applied to this row (mode, threshold, precision…)
    computedAt: integer("computed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.poolAddress, t.offsetH] })],
);

/** L1-PI label of a backfill point per head; `strict_l1` is what strict L1 says without a reserve observation. */
export const backfillLabels = sqliteTable(
  "backfill_labels",
  {
    poolAddress: text("pool_address").notNull(),
    offsetH: integer("offset_h").notNull(),
    h: integer("h").notNull(),
    t0: integer("t0").notNull(),
    e: integer("e").notNull(),
    labelVersion: text("label_version").notNull(), // "L1-PI"
    status: text("status", { enum: ["dead", "alive", "unresolvable"] }).notNull(),
    strictL1: text("strict_l1").notNull(),
    deathReason: text("death_reason"),
    deathTime: integer("death_time"),
    endPriceRatio: real("end_price_ratio"),
    lossFrac: real("loss_frac"),
    tailVolumeUsd: real("tail_volume_usd"),
    ohlcvRawKey: text("ohlcv_raw_key"),
    ohlcvFetchedAt: integer("ohlcv_fetched_at"),
    labelledAt: integer("labelled_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.poolAddress, t.offsetH, t.h] })],
);

/**
 * Reserve observations at a label window end (protocol P1 §3): `end` in [e, e + 2 h], `recheck` in
 * [e + 24 h, e + 26 h] for pools absent at `end`. One row per (pool, e, kind); never written outside its window.
 */
export const reserveObservations = sqliteTable(
  "reserve_observations",
  {
    poolAddress: text("pool_address").notNull(),
    e: integer("e").notNull(),
    kind: text("kind", { enum: ["end", "recheck"] }).notNull(),
    observedAt: integer("observed_at").notNull(),
    present: integer("present", { mode: "boolean" }).notNull(),
    reserveUsd: real("reserve_usd"),
    rawKey: text("raw_key"),
  },
  (t) => [primaryKey({ columns: [t.poolAddress, t.e, t.kind] })],
);

/**
 * Nightly model builds (ADR 012 §4): one row per export day, including builds whose split or gate failed.
 * Append-only: triggers in migration 0012 forbid UPDATE and DELETE on these three tables.
 */
export const modelBuilds = sqliteTable("model_builds", {
  runDate: text("run_date").primaryKey(), // UTC day of the export, YYYY-MM-DD
  status: text("status", { enum: ["passed", "gate_failed", "no_split", "failed"] }).notNull(),
  modelHash: text("model_hash"), // null for no_split and failed
  exportSha256: text("export_sha256").notNull(),
  failuresJson: text("failures_json").notNull(), // string[]
  createdAt: integer("created_at").notNull(),
});

/** The validation fold of a committed nightly model, scored once (protocol P1 §6, ADR 012 §5). Descriptive. */
export const modelValidations = sqliteTable("model_validations", {
  modelHash: text("model_hash").primaryKey(),
  scoredAt: integer("scored_at").notNull(),
  reportJson: text("report_json").notNull(),
});

/** Activation log. The active model is the latest row, or the `MODEL_HASH` variable while the table is empty. */
export const modelActivations = sqliteTable("model_activations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  modelHash: text("model_hash").notNull(),
  prevModelHash: text("prev_model_hash").notNull(),
  activatedAt: integer("activated_at").notNull(),
  source: text("source", { enum: ["nightly", "manual"] }).notNull(),
  reason: text("reason"), // required by the admin route; null for the nightly job
});

/**
 * Periods in which CoinGecko rejected our key (or none was set). A row with `ended_at` null is an outage in progress:
 * the engine stops collecting and the site serves `replay`. Kept as history: windows that closed inside an outage have
 * no reserve observation, which matters when outcomes are analysed.
 */
export const cgKeyOutages = sqliteTable("cg_key_outages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  startedAt: integer("started_at").notNull(),
  lastCheckedAt: integer("last_checked_at").notNull(),
  endedAt: integer("ended_at"),
  reason: text("reason").notNull(), // "missing_key" | "http_<status>"
});

/** Counts for the public pages, recomputed about hourly by the engine (see `aggregates.ts`). One row, id = 1. */
export const webAggregates = sqliteTable("web_aggregates", {
  id: integer("id").primaryKey(),
  computedAt: integer("computed_at").notNull(),
  json: text("json").notNull(),
});
