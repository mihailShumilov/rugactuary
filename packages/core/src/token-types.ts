/**
 * Token screen contract (BUILD_SPEC §11–§12, ADR 005): response schemas of `/api/token/:mint`,
 * `/api/token/:mint/size` and `/api/cohorts`, plus the pure helpers behind them (scope / skip copy, the Data X-ray
 * feature table, "what drives this number" drivers per BUILD_SPEC §8, the survival-curve view). Pure: no I/O.
 *
 * Every number here is a Rug Actuary estimate except the raw feature values and the committed records. Nothing is
 * shown for an out-of-scope token.
 */
import { z } from "zod";
import { type KmCurve, MIN_COHORT_N } from "./cohorts";
import { F1_FEATURES, type F1Feature } from "./features";
import { BatchId, type HEADS_H } from "./records";
import type { ScopeReason } from "./scope";

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const UnixSeconds = z.number().int().nonnegative();
const Count = z.number().int().nonnegative();
const Prob = z.number().min(0).max(1);
const Head = z.union([z.literal(24), z.literal(72), z.literal(168)]);
const Address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 address");

/** Label on every number that is ours. */
export const ESTIMATE_LABEL = "Rug Actuary estimate";
/** BUILD_SPEC §11.2 / protocol P1 §1. */
export const HEAD_END_STATE: Record<(typeof HEADS_H)[number], string> = {
  24: "dead at hour 24",
  72: "dead at hour 72",
  168: "dead at day 7",
};
export const NOT_VALIDATED_NOTE = "Not yet validated out of sample";
/** BUILD_SPEC §11.2: carried by every 7-day number. */
export const SEVEN_DAY_NOTE =
  "Not yet validated out of sample; the 7-day head is checked only by the committed track record (protocol P1 §1).";
export const DRIVERS_CAVEAT = "Comparison with past tokens, not a causal explanation.";
/** Base-rate (M0) loss caveat: a pool that dies by going quiet or by losing its liquidity keeps its last traded
 * price, so the pilot's loss given death (1 − end/start price) counts it as almost no loss. */
export const RATES_LOSS_CAVEAT =
  "Base-rate model: loss given death and expected loss are too low. A pool that dies by going quiet or by losing its liquidity keeps its last traded price, so it counts as almost no loss. Do not use these loss figures; real loss figures come with the first trained model.";
export const SIZING_UNAVAILABLE = "Sizing available with the first trained model";
/** Primary head of the hero (ADR 004: 72 h). */
export const PRIMARY_HEAD = 72 as const;
/** Default T, "max I can lose if it dies" (ADR 005 rev. 2). */
export const DEFAULT_MAX_LOSS_USD = 50;
/** Upper bound of both limits, T and B (USD). */
export const MAX_BUDGET_USD = 1_000;

// ---------- scope / skip copy ----------

export const SCOPE_REASON_TEXT: Record<ScopeReason, string> = {
  dex: "the pool is not on PumpSwap or Meteora DAMM v2",
  quote: "the quote token is not SOL, USDC or a tokenized stock",
  age: "the pool is younger than 1 hour or older than 7 days",
  activity: "fewer than 20 trades in the last 6 hours",
  reserve: "pool reserve below $25,000",
  major: "major token, not a long-tail token",
  no_price: "no usable trade price yet",
};

/** "Outside model scope: reserve below $25,000". Unknown reasons are shown verbatim, never invented. */
export function scopeReasonText(reason: string | null): string {
  if (reason === null) return "Outside model scope";
  const t = (SCOPE_REASON_TEXT as Record<string, string | undefined>)[reason];
  return `Outside model scope: ${t ?? reason}`;
}

const SKIP_TEXT: Record<string, string> = {
  commit_late: "The forecast could not be committed on Solana in time, so it was never published.",
  late: "The decision point was reached too late to forecast.",
  budget: "Skipped to stay within the data budget.",
  "budget:trades_cap": "Skipped: this pool trades too often to read within the data budget.",
  no_model: "No model was active when this point was processed.",
  model_invalid: "The active model failed verification, so no forecast was made.",
  model_not_committed: "The active model was not yet committed on Solana, so no forecast was made.",
  job_error: "The forecast job failed repeatedly.",
  missing_state: "Pool data was incomplete.",
  snapshot_error: "The pool snapshot could not be read, so no forecast was made.",
  rate_wait_exhausted: "The data provider's rate limit did not clear in time, so no forecast was made.",
  auth_error: "The data provider rejected the request, so no forecast was made.",
};

const SKIP_SHORT: Record<string, string> = {
  commit_late: "Commit too late",
  late: "Reached too late",
  budget: "Data budget",
  "budget:trades_cap": "Trades cap",
  no_model: "No model committed yet",
  model_invalid: "Model failed verification",
  model_not_committed: "Model not committed yet",
  job_error: "Forecast job failed",
  missing_state: "Incomplete pool data",
  snapshot_error: "Snapshot failed",
  rate_wait_exhausted: "Rate-limit wait ran out",
  auth_error: "Data provider auth error",
  invalid_record: "Invalid record",
  batch_sealed: "Batch already sealed",
};

const sentenceCase = (t: string) => (t === "" ? t : t.charAt(0).toUpperCase() + t.slice(1));

/**
 * Short sentence-case label for a skip or scope code (track record lists and table). One map for every screen;
 * unknown codes are humanised ("some_code" becomes "Some code"), never invented.
 */
export function skipShortLabel(reason: string): string {
  const code = reason.startsWith("scope:") ? reason.slice(6) : reason;
  const scope = (SCOPE_REASON_TEXT as Record<string, string | undefined>)[code];
  if (reason.startsWith("scope:") || scope !== undefined) {
    if (scope !== undefined) return sentenceCase(scope);
  }
  return SKIP_SHORT[reason] ?? sentenceCase(reason.replaceAll(/[_:]+/g, " "));
}

/** Plain-language reason a decision point has no committed forecast. */
export function skipReasonText(reason: string | null): string {
  if (reason === null) return "No committed forecast yet. The first decision point is 1 hour after pool creation.";
  if (reason.startsWith("scope:")) return scopeReasonText(reason.slice(6));
  return SKIP_TEXT[reason] ?? `No forecast: ${reason}`;
}

// ---------- Data X-ray: F1 feature table ----------

export type SourceId = "pools_multi" | "trades" | "liquidity" | "token_info" | "derived";
export type ValueKind = "frac" | "usd_log" | "count" | "hours" | "minutes" | "ratio" | "flag" | "num";
export type FeatureMeta = { label: string; kind: ValueKind; source: SourceId; driver: boolean };

const m = (label: string, kind: ValueKind, source: SourceId, driver = true): FeatureMeta => ({
  label,
  kind,
  source,
  driver,
});

export const FEATURE_META: Record<F1Feature, FeatureMeta> = {
  age_h: m("Pool age", "hours", "derived", false),
  offset_bucket_1: m("Decision point 1 h", "flag", "derived", false),
  offset_bucket_6: m("Decision point 6 h", "flag", "derived", false),
  offset_bucket_24: m("Decision point 24 h", "flag", "derived", false),
  offset_bucket_72: m("Decision point 72 h", "flag", "derived", false),
  dex_pumpswap: m("DEX is PumpSwap", "flag", "pools_multi", false),
  dex_damm_v2: m("DEX is Meteora DAMM v2", "flag", "pools_multi", false),
  quote_sol: m("Quote is SOL", "flag", "pools_multi", false),
  quote_usdc: m("Quote is USDC", "flag", "pools_multi", false),
  quote_stock: m("Quote is a tokenized stock", "flag", "pools_multi", false),
  gt_category_pumpfun: m("Listed in the pump.fun category", "flag", "token_info", false),
  launchpad_details_present: m("Launchpad details present", "flag", "token_info", false),
  hour_utc_sin: m("Hour of day (sin)", "num", "derived", false),
  hour_utc_cos: m("Hour of day (cos)", "num", "derived", false),
  is_weekend: m("Weekend", "flag", "derived", false),
  reserve_t0_log: m("Pool reserve", "usd_log", "pools_multi", false),
  reserve_growth: m("Reserve vs the 1 h snapshot", "ratio", "pools_multi"),
  lp_removed_usd_frac: m("Liquidity removed vs peak reserve", "frac", "liquidity"),
  lp_events_n: m("Liquidity events", "count", "liquidity", false),
  vol_first_1h_log: m("Volume in the first hour", "usd_log", "trades", false),
  vol_last_1h_log: m("Volume, last hour", "usd_log", "trades"),
  vol_last_6h_log: m("Volume, last 6 hours", "usd_log", "trades"),
  trades_last_1h: m("Trades, last hour", "count", "trades"),
  trades_last_6h: m("Trades, last 6 hours", "count", "trades"),
  buy_sell_ratio_6h: m("Buy to sell volume, last 6 hours", "ratio", "trades"),
  net_flow_6h_frac: m("Net buy flow vs reserve, last 6 hours", "frac", "trades"),
  anomalous_frac: m("Trades flagged anomalous", "frac", "trades"),
  uniq_traders_first_1h: m("Distinct traders, first hour", "count", "trades", false),
  uniq_traders_6h: m("Distinct traders, last 6 hours", "count", "trades"),
  top5_buyer_share: m("Top 5 buyers' share of buy volume", "frac", "trades"),
  new_buyer_rate_6h: m("New buyers per hour, last 6 hours", "num", "trades"),
  dev_sold_frac: m("Developer sold vs bought", "frac", "trades"),
  dev_sell_usd_log: m("Developer sell volume", "usd_log", "trades"),
  dev_sells_n: m("Developer sells", "count", "trades"),
  dev_first_sell_h: m("Hours to the developer's first sell", "hours", "trades", false),
  ret_since_open: m("Price change since the first trade", "frac", "trades"),
  max_drawdown: m("Max drawdown", "frac", "trades"),
  vol_realized_1h: m("Realized volatility, last hour", "num", "trades"),
  minutes_since_last_trade: m("Minutes since the last trade", "minutes", "trades"),
};

/** Human formatting of one F1 value. Missing is "missing". */
export function formatFeatureValue(kind: ValueKind, v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "missing";
  switch (kind) {
    case "frac":
      return `${(v * 100).toFixed(1)}%`;
    case "usd_log": {
      const usd = 10 ** v - 1;
      return usd >= 10_000 ? `$${(usd / 1000).toFixed(1)}k` : `$${Math.round(usd).toLocaleString("en-US")}`;
    }
    case "count":
      return Math.round(v).toLocaleString("en-US");
    case "hours":
      return v < 0 ? "none" : `${v.toFixed(1)} h`;
    case "minutes":
      return `${v.toFixed(1)} min`;
    case "flag":
      return v === 1 ? "yes" : v === 0 ? "no" : String(v);
    case "ratio":
      return v.toFixed(2);
    default:
      return Number(v.toPrecision(4)).toString();
  }
}

// ---------- drivers (BUILD_SPEC §8) ----------

export const MIN_DRIVER_ROWS = MIN_COHORT_N;
export const MIN_DRIVER_CLASS_ROWS = 5;
export const MAX_DRIVERS = 4;

export type FeatureRow = Readonly<Record<string, number | null>>;

export const Driver = z.strictObject({
  feature: z.string(),
  label: z.string(),
  value: z.number().nullable(),
  /** Median of dead rows / survivors of the cohort. */
  dead_median: z.number(),
  survivor_median: z.number(),
  /** Share of rows with a value ≤ the token's: among dead rows, among survivors. */
  pct_in_dead: Prob,
  pct_in_survivors: Prob,
  text: z.string(),
});
export type Driver = z.infer<typeof Driver>;

export type DriversResult =
  | { status: "ok"; items: Driver[]; n_dead: number; n_alive: number }
  | { status: "insufficient"; items: []; n_dead: number; n_alive: number };

function finiteColumn(rows: readonly FeatureRow[], name: string): number[] {
  const out: number[] = [];
  for (const r of rows) {
    const v = r[name];
    if (v !== null && v !== undefined && Number.isFinite(v)) out.push(v);
  }
  return out.sort((a, b) => a - b);
}

function median(sorted: readonly number[]): number {
  const n = sorted.length;
  const mid = n >> 1;
  return n % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function shareAtOrBelow(sorted: readonly number[], v: number): number {
  let n = 0;
  for (const x of sorted) if (x <= v) n++;
  return n / sorted.length;
}

/**
 * BUILD_SPEC §8: for each feature, where the token sits against the dead and the surviving rows of its cohort;
 * show the top 4 where it is closest to the dead rows. The score is the position between the survivor median (0)
 * and the dead median (1); only features at or beyond the midpoint qualify. Needs ≥ 30 resolved rows with ≥ 5 of
 * each class, else the result is "insufficient" (no drivers are invented).
 */
export function computeDrivers(
  token: FeatureRow,
  dead: readonly FeatureRow[],
  alive: readonly FeatureRow[],
): DriversResult {
  const base = { n_dead: dead.length, n_alive: alive.length };
  if (
    dead.length + alive.length < MIN_DRIVER_ROWS ||
    dead.length < MIN_DRIVER_CLASS_ROWS ||
    alive.length < MIN_DRIVER_CLASS_ROWS
  )
    return { status: "insufficient", items: [], ...base };
  const scored: { score: number; driver: Driver }[] = [];
  for (const name of F1_FEATURES) {
    const meta = FEATURE_META[name];
    if (!meta.driver) continue;
    const v = token[name];
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    const d = finiteColumn(dead, name);
    const s = finiteColumn(alive, name);
    if (d.length < MIN_DRIVER_CLASS_ROWS || s.length < MIN_DRIVER_CLASS_ROWS) continue;
    const md = median(d);
    const ms = median(s);
    if (md === ms) continue;
    const score = (v - ms) / (md - ms);
    if (!(score >= 0.5)) continue;
    const fmt = (x: number) => formatFeatureValue(meta.kind, x);
    scored.push({
      score: Math.min(score, 1.5),
      driver: {
        feature: name,
        label: meta.label,
        value: v,
        dead_median: md,
        survivor_median: ms,
        pct_in_dead: shareAtOrBelow(d, v),
        pct_in_survivors: shareAtOrBelow(s, v),
        text: `${meta.label}: ${fmt(v)} (dead tokens: median ${fmt(md)}, survivors: median ${fmt(ms)})`,
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || a.driver.feature.localeCompare(b.driver.feature));
  return { status: "ok", items: scored.slice(0, MAX_DRIVERS).map((x) => x.driver), ...base };
}

// ---------- survival curve view ----------

export const SurvivalStep = z.strictObject({
  /** Hours since the commit. */
  t_h: z.number().nonnegative(),
  survival: Prob,
  lower: Prob,
  upper: Prob,
  n_at_risk: Count,
  deaths: Count,
});
export type SurvivalStep = z.infer<typeof SurvivalStep>;

export const CohortCurve = z.strictObject({
  key: z.string(),
  n: Count,
  events: Count,
  /** Curve shown only when n ≥ 30 (protocol P1 §6). */
  shown: z.boolean(),
  /**
   * Longest follow-up in hours among the cohort's rows (the largest observed duration). The curve says nothing beyond
   * it: later times are right-censored, so a share "alive at day 7" needs follow_up_h >= 168.
   */
  follow_up_h: z.number().nonnegative(),
  steps: z.array(SurvivalStep),
});
export type CohortCurve = z.infer<typeof CohortCurve>;

/** A KM curve as the API shows it; withheld (no steps) below MIN_COHORT_N rows. */
export function cohortCurveView(key: string, km: KmCurve, followUpH: number): CohortCurve {
  const shown = km.n >= MIN_COHORT_N;
  return {
    key,
    n: km.n,
    events: km.events,
    shown,
    follow_up_h: followUpH,
    steps: shown
      ? km.steps.map((s) => ({
          t_h: s.t / 3600,
          survival: s.survival,
          lower: s.lower,
          upper: s.upper,
          n_at_risk: s.nAtRisk,
          deaths: s.deaths,
        }))
      : [],
  };
}

// ---------- response schemas ----------

export const TokenDataSource = z.strictObject({
  id: z.string(),
  provider: z.enum(["CoinGecko", "GeckoTerminal", "Rug Actuary"]),
  endpoint: z.string(),
  params: z.record(z.string(), z.string()),
  fetched_at: UnixSeconds.nullable(),
  cache: z.enum(["stored", "computed"]),
  raw_key: z.string().nullable(),
});
export type TokenDataSource = z.infer<typeof TokenDataSource>;

export const XrayFeature = z.strictObject({
  name: z.string(),
  label: z.string(),
  value: z.number().nullable(),
  display: z.string(),
  /** Data used is at or before this time (t0). */
  as_of: UnixSeconds,
  source: z.string(),
});

/**
 * Interim, descriptive track record of one probability level: committed records of the same model hash and head
 * whose p_death lies in [p_lo, p_hi], with an outcome in a confirmed resolve batch. Shown next to the number so a
 * reader sees how that level has done so far (it is not the confirmatory test).
 */
export const LevelRecord = z.strictObject({
  p_lo: Prob,
  p_hi: Prob,
  n: z.number().int().nonnegative(),
  dead: z.number().int().nonnegative(),
  /** Wilson 95% interval of dead / n. */
  ci_lo: Prob,
  ci_hi: Prob,
});
export type LevelRecord = z.infer<typeof LevelRecord>;

/** Half-width of the level band (probability points): M1's calibrated map has a few discrete levels. */
export const LEVEL_BAND = 0.025;
/** Fewer resolved records than this: the level record is not shown. */
export const LEVEL_MIN_N = 20;

export const HeadView = z.strictObject({
  h: Head,
  end_state: z.string(),
  p_death: Prob,
  p_a: Prob.nullable(),
  p_b: Prob.nullable(),
  /** Set when this head's number is a placeholder copied from another head. */
  placeholder: z.string().nullable(),
  /** Set for the 7-day head: not validated out of sample. */
  caveat: z.string().nullable(),
  record_id: z.string(),
  /** How this level has done so far (null for placeholder heads, rates models, or fewer than LEVEL_MIN_N). */
  level_record: LevelRecord.nullable(),
});
export type HeadView = z.infer<typeof HeadView>;

export const SizingPointView = z.strictObject({
  size_usd: z.number(),
  el: z.number(),
  tail: z.number(),
  slip_in: z.number(),
  slip_out: z.number(),
  slip_out_dead: z.number(),
  above_cap: z.boolean(),
});

/** The user's limits (ADR 005 rev. 2): T always, B only when set. */
const SizingLimitsView = {
  /** T: max loss if it dies (USD). */
  tail_limit_usd: z.number(),
  /** B: average loss the user is ok with (USD); null = not set. */
  el_limit_usd: z.number().nullable(),
};

export const SizingView = z.discriminatedUnion("available", [
  z.strictObject({
    available: z.literal(true),
    ...SizingLimitsView,
    /** Which limit stops S*. */
    binding: z.enum(["tail", "el", "cap"]),
    /** now − t0 (s). Past MAX_ESTIMATE_AGE_S the sizing is stale: shown for reference, no capped buy (ADR 008). */
    age_s: z.number(),
    stale: z.boolean(),
    /** Why no capped buy is offered although a size exists (P(death) at or above the Blink's block); null otherwise. */
    buy_block: z.string().nullable(),
    /** Head whose p feeds EL (the model's loss_head, ADR 004 rule S1). */
    head: Head,
    s_star: z.number(),
    el_at_s_star: z.number(),
    tail_at_s_star: z.number(),
    s_cap: z.number(),
    losses_adjusted: z.boolean(),
    fee: z.number(),
    fee_assumed: z.boolean(),
    reserve_t0: z.number(),
    method: z.literal("constant-product estimate"),
    exit_at_death: z.literal("at the collapse threshold"),
    label: z.literal(ESTIMATE_LABEL),
    curve: z.array(SizingPointView),
  }),
  z.strictObject({ available: z.literal(false), reason: z.string(), ...SizingLimitsView }),
]);
export type SizingView = z.infer<typeof SizingView>;

export const SlippageView = z.strictObject({
  fee: z.number(),
  fee_assumed: z.boolean(),
  reserve_t0: z.number(),
  method: z.literal("constant-product estimate"),
  label: z.literal(ESTIMATE_LABEL),
  points: z.array(
    z.strictObject({ size_usd: z.number(), buy: z.number(), sell: z.number(), sell_at_death: z.number() }),
  ),
});
export type SlippageView = z.infer<typeof SlippageView>;

export const CohortView = z.strictObject({
  key: z.string().nullable(),
  dex: z.string(),
  quote: z.string(),
  tier: z.string().nullable(),
  offset_h: z.number().int(),
  curve: CohortCurve.nullable(),
});

export const DriversView = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("features"), caveat: z.string(), items: z.array(Driver) }),
  z.strictObject({ kind: z.literal("cell"), caveat: z.string(), cell: z.string(), note: z.string() }),
  z.strictObject({ kind: z.literal("insufficient"), caveat: z.string(), note: z.string() }),
]);
export type DriversView = z.infer<typeof DriversView>;

export const Receipt = z.strictObject({
  batch_id: BatchId,
  tx_sig: z.string().nullable(),
  explorer_url: z.string().nullable(),
  block_time: UnixSeconds.nullable(),
  merkle_root: Hex64.nullable(),
  public_url: z.string().nullable(),
  /** The proof of the head the page leads with (primary_h): `/api/batches/:id/proof/:pool/:h`. */
  proof_url: z.string(),
  verify_command: z.string(),
});
export type Receipt = z.infer<typeof Receipt>;

const PoolView = z.strictObject({
  address: Address,
  /** Base token name / ticker as the deployer set them (sanitized at write); null when we never stored one. */
  name: z.string().max(64).nullable(),
  symbol: z.string().max(32).nullable(),
  dex: z.string(),
  quote: z.string(),
  created_at: UnixSeconds,
});

export const TokenMode = z.enum(["live", "replay", "fixtures"]);
export type TokenMode = z.infer<typeof TokenMode>;
const Envelope = { mint: Address, generated_at: UnixSeconds, mode: TokenMode };

export const TokenReport = z.discriminatedUnion("status", [
  z.strictObject({
    ...Envelope,
    status: z.literal("ok"),
    pool: PoolView,
    t0: UnixSeconds,
    reserve_t0: z.number(),
    price_t0: z.number(),
    heads: z.array(HeadView).length(3),
    primary_h: Head,
    model: z.strictObject({
      hash: Hex64,
      kind: z.enum(["rates", "lightgbm", "logistic"]),
      loss_head: Head,
      note: z.string().nullable(),
    }),
    losses: z.strictObject({
      lgd: Prob,
      lgd_p90: Prob.nullable(),
      survivor_loss: Prob,
      el_frac: Prob,
      /** Set for base-rate (M0) models: their loss figures are known to be too low. */
      caveat: z.string().optional(),
    }),
    sizing: SizingView,
    slippage: SlippageView,
    cohort: CohortView,
    drivers: DriversView,
    features: z.array(XrayFeature),
    sources: z.array(TokenDataSource),
    receipt: Receipt,
  }),
  z.strictObject({
    ...Envelope,
    status: z.literal("out_of_scope"),
    pool: PoolView,
    reason: z.string().nullable(),
    text: z.string(),
  }),
  z.strictObject({
    ...Envelope,
    status: z.literal("no_forecast"),
    pool: PoolView,
    reason: z.string().nullable(),
    text: z.string(),
  }),
]);
export type TokenReport = z.infer<typeof TokenReport>;

export const SizeResponse = SizingView;
export type SizeResponse = SizingView;

export const CohortsResponse = z.strictObject({
  generated_at: UnixSeconds,
  min_n: z.literal(MIN_COHORT_N),
  cohorts: z.array(CohortCurve),
  caption: z.string(),
});
export type CohortsResponse = z.infer<typeof CohortsResponse>;

export const SURVIVAL_CAPTION =
  "Deaths are dated at the end of the forecast window (24 h, 72 h or 7 d), so the curve steps at those lengths: a " +
  "coarse time-to-death. Rows are followed only as far as their longest resolved head, and the curve is not read " +
  "beyond that. Confidence bands assume independent rows.";

// ---------- latest forecasts board (home page) ----------

/** One row of the home page board: the newest committed 72 h forecast of a token (or, in fixtures, a demo token). */
export const LatestRow = z.strictObject({
  mint: Address,
  /** Ticker and name when stored (from the discovery response, sanitized); null for older pools without one. */
  symbol: z.string().max(32).nullable(),
  name: z.string().max(64).nullable(),
  dex: z.string(),
  quote: z.string(),
  h: Head,
  /** Rug Actuary estimate of P(dead at the head's end); null when the token has no forecast (fixtures demo rows). */
  p_death: Prob.nullable(),
  t0: UnixSeconds,
  /** First 12 hex chars of the model hash that produced the forecast. */
  model_short: z
    .string()
    .regex(/^[0-9a-f]{12}$/)
    .nullable(),
  batch_id: BatchId.nullable(),
  batch_status: z.enum(["confirmed", "none"]),
  /** Why there is no number (out of scope, late); null for a forecast. */
  note: z.string().nullable(),
  /** Set when this head is a placeholder (a rates model copying its 24 h table): then p_death is not a 72 h estimate. */
  placeholder: z.string().nullable(),
});
export type LatestRow = z.infer<typeof LatestRow>;

export const LatestResponse = z.strictObject({
  generated_at: UnixSeconds,
  mode: TokenMode,
  /** Live count of forecasts (records) in confirmed commit batches, and how many such batches. */
  totals: z.strictObject({ committed_forecasts: Count, commit_batches: Count }),
  rows: z.array(LatestRow).max(24),
});
export type LatestResponse = z.infer<typeof LatestResponse>;

/**
 * "Buyable now": the newest committed forecasts, one per token, whose loss head (the head the buy is sized on) is
 * a model estimate below the buy block and younger than the staleness limit. Being listed does not promise a buy:
 * the token page still checks the live price drift, the sizing and the minimum size.
 */
export const BuyableResponse = z.strictObject({
  generated_at: UnixSeconds,
  mode: TokenMode,
  /** The buy block: no buy at or above this P(death). */
  max_p: Prob,
  /** The staleness limit: no buy once the estimate is older than this. */
  max_age_s: z.number().int().positive(),
  rows: z.array(LatestRow).max(24),
});
export type BuyableResponse = z.infer<typeof BuyableResponse>;
