/**
 * BackfillWorkflow parameters and run bookkeeping (BUILD_SPEC §6.6 C, ADR 007).
 */
import {
  BACKFILL_MAX_LISTED_AGE_H,
  calibrateReserveProxy,
  DECISION_OFFSETS_H,
  MIN_RESERVE_USD,
  MIN_TRADES_6H,
  type OffsetProxy,
  type ProxySnapshot,
} from "@rug-actuary/core";
import { z } from "zod";
import { baselineHours } from "./baseline";

export const HOUR = 3600;
/** BUILD_SPEC §6.3: the backfill line is 0 since ADR 001. A run must name its own cap; 0 refuses to start. */
export const BACKFILL_DEFAULT_CREDIT_CAP = 0;
/** Upper bound accepted by the admin route (a typo must not be able to spend the judging reserve). */
export const BACKFILL_MAX_CREDIT_CAP = 150_000;
/**
 * Lower priority than the forward consumer (CONSUMER_DAY_CAP_FRAC 0.85): the backfill stops at 70 % of the daily
 * soft cap. A run may lower it, never raise it (security review M1).
 */
export const BACKFILL_DAY_CAP_FRAC = 0.7;
/** A pool must be at least this old at run start: its 1 h point's 24 h head (t0 + 24 h, +1 h settle) has matured. */
export const MIN_POOL_AGE_H = 27;
/** Default oldest creation age: well inside megafilter's ~7 d listing of drained pools (ADR 001 §3). */
export const DEFAULT_MAX_AGE_H = 96;
export const MAX_POOL_ERRORS = 3;
/** Pools processed per workflow step (each pool is idempotent, so a retried batch never double-writes). */
export const POOLS_PER_STEP = 10;
/**
 * Cloudflare Workflows: 10,000 steps per instance by default (25,000 configurable), 1 MiB per step result. A run
 * whose planned steps exceed this budget is refused at start; every step returns a small summary only.
 */
export const MAX_WORKFLOW_STEPS = 9_000;
/** Pilot gate on the auto reserve proxy (ADR 007): share of passing snapshots that really hold ≥ $25k. */
export const PROXY_MIN_PRECISION = 0.5;

export const ReserveProxy = z.discriminatedUnion("mode", [
  // Calibrated per offset at run start on forward decision-point snapshots (core calibrateReserveProxy).
  z.strictObject({
    mode: z.literal("auto"),
    quantile: z.number().gt(0).lt(1).default(0.1),
    min_n: z.number().int().min(30).default(100),
    min_precision: z.number().min(PROXY_MIN_PRECISION).max(1).default(PROXY_MIN_PRECISION),
  }),
  z.strictObject({ mode: z.literal("fixed"), min_vol_6h_usd: z.number().nonnegative() }),
  z.strictObject({ mode: z.literal("none") }),
]);

export const BackfillParams = z.strictObject({
  /**
   * full: discover + feature + label pools created in [created_from, created_to).
   * label_only: no discovery and no window limit; one OHLCV call per `featured` pool (any run) whose next head has
   * matured (the 72 h and 168 h heads mature after the listing window, ADR 007).
   */
  mode: z.enum(["full", "label_only"]).default("full"),
  /** Pool creation window [created_from, created_to) in unix seconds; hour-aligned slices inside it (full mode). */
  created_from: z.number().int().positive().optional(),
  created_to: z.number().int().positive().optional(),
  /** Oldest accepted creation age at start (h). Above 96 h needs an explicit value; never above 156 h. */
  max_age_h: z
    .number()
    .int()
    .min(MIN_POOL_AGE_H + 1)
    .max(BACKFILL_MAX_LISTED_AGE_H)
    .default(DEFAULT_MAX_AGE_H),
  dexes: z
    .array(z.enum(["pumpswap", "meteora-damm-v2"]))
    .min(1)
    .default(["pumpswap", "meteora-damm-v2"]),
  /** Pools sampled per (creation hour, DEX) among the statically in-scope candidates. */
  per_slice: z.number().int().min(1).max(200).default(15),
  credit_cap: z.number().int().min(0).max(BACKFILL_MAX_CREDIT_CAP).default(BACKFILL_DEFAULT_CREDIT_CAP),
  day_cap_frac: z.number().gt(0).max(BACKFILL_DAY_CAP_FRAC).default(BACKFILL_DAY_CAP_FRAC),
  reserve_proxy: ReserveProxy.default({ mode: "auto", quantile: 0.1, min_n: 100, min_precision: PROXY_MIN_PRECISION }),
  /** OHLCV pre-screen: a point is fetched only if its 6 candles before t0 hold ≥ frac × proxy USD (> 0 without proxy). */
  prescreen_frac: z.number().min(0).max(1).default(0.5),
  seed: z.string().min(1).max(64).default("ra-backfill-1"),
  max_slice_pages: z.number().int().min(1).max(50).default(10),
  max_trade_pages: z.number().int().min(1).max(200).default(60),
  /** Liquidity events are paged to the end up to this many pages; beyond it the pool's lp features are NaN. */
  max_liq_pages: z.number().int().min(1).max(100).default(40),
  /** Diagnostic megafilter-loss probe: the first N forward-covered creation hours are listed (not sampled) and
   * compared with the forward `pools` table (ADR 007). */
  loss_probe_hours: z.number().int().min(0).max(24).default(0),
  /** Pilot megafilter-loss gate: re-list the creation hours of the frozen ADR 001 baseline (2 Dec 09:40–13:40Z)
   * and diff against it (baseline.ts). */
  loss_probe_baseline: z.boolean().default(false),
});
export type BackfillParams = z.infer<typeof BackfillParams>;

export type RunRow = {
  run_id: string;
  status: "running" | "stopping" | "done" | "stopped" | "failed";
  reason: string | null;
  mode: "full" | "label_only";
  params_json: string;
  credit_cap: number;
  credits_used: number;
  proxy_json: string | null;
  forward_cutoff: number | null;
  created_at: number;
  updated_at: number;
  summary_json: string | null;
};

export class BackfillParamError extends Error {
  override name = "BackfillParamError";
}

/** A probe listing: `forward` diffs against the forward `pools` table, `baseline` against the ADR 001 file. */
export type Probe = { t: number; mode: "forward" | "baseline" };
/** The slices and probe hours a run will list, fixed at start. */
export type RunPlan = { slices: number[]; probes: Probe[]; forwardCutoff: number | null; trimmed: number };

/** The forward discovery lists pools up to 2 h old (`pool_created_hour_max=2`, ADR 002). */
export const FORWARD_DISCOVERY_LOOKBACK_S = 2 * HOUR;

/**
 * Forward cutoff: the earliest creation time the forward table may hold, min(forward created_at,
 * first_seen_at − 2 h). From then on the forward collector holds the population (ADR 002).
 */
export async function forwardCutoff(db: D1Database): Promise<number | null> {
  const r = await db
    .prepare("SELECT MIN(created_at) AS c, MIN(first_seen_at) AS f FROM pools")
    .first<{ c: number | null; f: number | null }>();
  if (r?.c == null || r.f == null) return null;
  return Math.min(r.c, r.f - FORWARD_DISCOVERY_LOOKBACK_S);
}

/**
 * Window checks at start (full mode): pools must still be listed by megafilter (≤ max_age_h, ADR 001 §3), old
 * enough to label, and created before the forward collector started. Slices with slice_start + 1 h > cutoff are
 * trimmed: from the cutoff on the forward table already holds the population, and sampling only the pools it
 * does not hold would bias the backfill (model-critic item 2).
 */
export function planRun(p: BackfillParams, now: number, cutoff: number | null): RunPlan {
  if (p.credit_cap <= 0)
    throw new BackfillParamError(
      "credit_cap must be set explicitly: the BUILD_SPEC §6.3 backfill budget is 0 (ADR 001, ADR 007)",
    );
  if (p.mode === "label_only") return { slices: [], probes: [], forwardCutoff: cutoff, trimmed: 0 };
  if (p.created_from === undefined || p.created_to === undefined)
    throw new BackfillParamError("full mode needs created_from and created_to");
  if (p.created_to <= p.created_from) throw new BackfillParamError("created_to must be after created_from");
  if (p.created_from < now - p.max_age_h * HOUR)
    throw new BackfillParamError(
      `created_from is older than ${p.max_age_h} h: megafilter lists drained pools only while young (ADR 001)`,
    );
  if (p.created_to > now - MIN_POOL_AGE_H * HOUR)
    throw new BackfillParamError(`created_to must be at least ${MIN_POOL_AGE_H} h ago (24 h head must mature)`);
  // created_from is rounded up to the hour: a slice never starts before the window (or the age limit).
  const all: number[] = [];
  for (let t = Math.ceil(p.created_from / HOUR) * HOUR; t < p.created_to; t += HOUR) all.push(t);
  const slices = cutoff === null ? all : all.filter((t) => t + HOUR <= cutoff);
  if (!slices.length)
    throw new BackfillParamError(
      `every slice starts after the forward cutoff ${cutoff}: the forward collector already covers this window`,
    );
  const probes: Probe[] = [];
  if (p.loss_probe_hours > 0) {
    if (cutoff === null) throw new BackfillParamError("loss_probe_hours needs forward pools (no forward cutoff)");
    const first = Math.ceil(cutoff / HOUR) * HOUR;
    for (let k = 0; k < p.loss_probe_hours; k++) {
      const t = first + k * HOUR;
      if (t + HOUR <= now - HOUR) probes.push({ t, mode: "forward" });
    }
  }
  if (p.loss_probe_baseline) for (const t of baselineHours()) probes.push({ t, mode: "baseline" });
  const steps = plannedSteps(p, slices.length, probes.length);
  if (steps > MAX_WORKFLOW_STEPS)
    throw new BackfillParamError(
      `the run plans ${steps} workflow steps (> ${MAX_WORKFLOW_STEPS}); lower per_slice or narrow the window`,
    );
  return { slices, probes, forwardCutoff: cutoff, trimmed: all.length - slices.length };
}

/** Steps a full run can take: slices and probes per DEX, then two steps (page, process) per pool batch. */
export function plannedSteps(p: BackfillParams, slices: number, probes: number): number {
  const pools = slices * p.dexes.length * p.per_slice;
  return (slices + probes) * p.dexes.length + 2 * Math.ceil(pools / POOLS_PER_STEP) + 8;
}

/** What a run applies at each offset: the threshold (null = no item-5 replacement) or unavailable. */
export type OffsetRule = { available: boolean; minVol6hUsd: number | null; json: string };

const RunProxyJson = z.object({
  mode: z.enum(["auto", "fixed", "none"]),
  min_vol_6h_usd: z.number().nullish(),
  offsets: z
    .array(
      z.looseObject({
        offsetH: z.number(),
        ok: z.boolean(),
        minVol6hUsd: z.number().nullable(),
        precision: z.number().nullable(),
        recall: z.number().nullable(),
      }),
    )
    .optional(),
  quantile: z.number().optional(),
});

/** Per-offset proxy rules from the run's proxy_json (fixed at start, so every row of a run uses the same rule). */
export function offsetRules(proxyJson: string | null): Map<number, OffsetRule> {
  const out = new Map<number, OffsetRule>();
  const pj = RunProxyJson.parse(proxyJson ? JSON.parse(proxyJson) : { mode: "none" });
  for (const o of DECISION_OFFSETS_H) {
    if (pj.mode === "none") out.set(o, { available: true, minVol6hUsd: null, json: JSON.stringify({ mode: "none" }) });
    else if (pj.mode === "fixed") {
      const v = pj.min_vol_6h_usd ?? null;
      out.set(o, {
        available: v !== null,
        minVol6hUsd: v,
        json: JSON.stringify({ mode: "fixed", offset_h: o, min_vol_6h_usd: v, precision: null }),
      });
    } else {
      const c = pj.offsets?.find((x) => x.offsetH === o);
      out.set(o, {
        available: c?.ok === true && c.minVol6hUsd !== null,
        minVol6hUsd: c?.minVol6hUsd ?? null,
        json: JSON.stringify({
          mode: "auto",
          offset_h: o,
          quantile: pj.quantile ?? null,
          min_vol_6h_usd: c?.minVol6hUsd ?? null,
          precision: c?.precision ?? null,
          recall: c?.recall ?? null,
        }),
      });
    }
  }
  return out;
}

export type ProxyDecision = { proxy: Record<string, unknown> } | { error: string; proxy: Record<string, unknown> };

/** Forward decision-point snapshots joined to the trade-sum 6 h volume of the same point (in-scope points only). */
export async function proxySnapshots(db: D1Database): Promise<ProxySnapshot[]> {
  const rows = (
    await db
      .prepare(
        `SELECT s.offset_h AS offsetH, s.reserve_usd AS reserveUsd, s.vol_h6 AS volH6, s.tx_h6 AS txH6,
           json_extract(f.json, '$.vol_last_6h_log') AS volLog
         FROM snapshots s
         LEFT JOIN decision_points dp ON dp.snapshot_id = s.id
         LEFT JOIN features f ON f.pool_address = dp.pool_address AND f.t0 = dp.t0 AND f.feature_version = 'F1'
         WHERE s.offset_h IS NOT NULL AND s.reserve_usd IS NOT NULL AND s.vol_h6 IS NOT NULL`,
      )
      .all<{ offsetH: number; reserveUsd: number; volH6: number; txH6: number | null; volLog: unknown }>()
  ).results;
  return rows.map((r) => ({
    offsetH: r.offsetH,
    reserveUsd: r.reserveUsd,
    volH6: r.volH6,
    txH6: r.txH6,
    tradeVol6h: typeof r.volLog === "number" && Number.isFinite(r.volLog) ? 10 ** r.volLog - 1 : null,
  }));
}

/** Resolve the reserve proxy for a run. Auto: calibrated and gated per offset; at least one offset must pass. */
export async function resolveProxy(db: D1Database, p: BackfillParams): Promise<ProxyDecision> {
  const rp = p.reserve_proxy;
  if (rp.mode === "none") return { proxy: { mode: "none" } };
  if (rp.mode === "fixed") return { proxy: { mode: "fixed", min_vol_6h_usd: rp.min_vol_6h_usd } };
  const snaps = await proxySnapshots(db);
  const offsets: OffsetProxy[] = calibrateReserveProxy(snaps, DECISION_OFFSETS_H, {
    minReserveUsd: MIN_RESERVE_USD,
    minTrades6h: MIN_TRADES_6H,
    quantile: rp.quantile,
    minN: rp.min_n,
    minPrecision: rp.min_precision,
    maxRatio: 2,
    minAgreementN: 30,
  });
  const proxy = {
    mode: "auto",
    quantile: rp.quantile,
    min_n: rp.min_n,
    min_precision: rp.min_precision,
    snapshots: snaps.length,
    offsets,
  };
  if (!offsets.some((o) => o.ok))
    return {
      error: `reserve_proxy auto: no offset passes (≥ ${rp.min_n} joined points with reserve ≥ $${MIN_RESERVE_USD}, precision ≥ ${rp.min_precision}, trade-sum agreement); pass mode fixed or none`,
      proxy,
    };
  return { proxy };
}

/**
 * Credit estimate for a run (ADR 007), before any call. Rates are assumptions from ADR 001 / ADR 002 / the M0 72 h
 * run; they are parameters of the estimate, not measurements of this run. Retried steps can re-spend credits
 * (a step that fails after its calls is re-run); every call is still booked on the run cap, so the cap holds.
 */
export function estimateCredits(
  p: BackfillParams,
  plan: { slices: number; probes: number; featuredPools?: number },
  a = {
    listedPerHourPerDex: 150,
    prescreenPassFrac: 0.15,
    inScopeFrac: 0.05,
    tradePagesPerCandidate: 5,
    tradePagesPerInScope: 15,
    liqPagesPerInScope: 1,
    labelOnlyRunsPerPool: 1,
  },
) {
  if (p.mode === "label_only") {
    const pools = plan.featuredPools ?? 0;
    return { mode: "label_only", featured_pools: pools, expected_credits: pools, assumptions: { ohlcvPerPool: 1 } };
  }
  const slices = plan.slices * p.dexes.length;
  const pagesPerSlice = Math.min(p.max_slice_pages, Math.ceil(a.listedPerHourPerDex / 20));
  const pools = slices * p.per_slice;
  const discovery = slices * pagesPerSlice;
  const probes = plan.probes * p.dexes.length * pagesPerSlice;
  const ohlcv = pools; // one call per pool (pre-screen + the heads that matured by the run)
  const candidates = pools * a.prescreenPassFrac;
  const inScope = pools * a.inScopeFrac;
  const trades =
    (candidates - inScope) * a.tradePagesPerCandidate + inScope * Math.min(p.max_trade_pages, a.tradePagesPerInScope);
  const tokenAndLiq = inScope * (1 + a.liqPagesPerInScope);
  // The 72 h / 168 h heads mature after the listing window: one label_only run later costs one OHLCV call per
  // featured (in-scope) pool.
  const laterLabelRuns = inScope * a.labelOnlyRunsPerPool;
  const total = Math.round(discovery + probes + ohlcv + trades + tokenAndLiq);
  return {
    mode: "full",
    hours: plan.slices,
    slices,
    pools,
    discovery,
    loss_probe: probes,
    ohlcv,
    trades: Math.round(trades),
    token_and_liquidity: Math.round(tokenAndLiq),
    expected_credits: total,
    expected_in_scope_pools: Math.round(inScope),
    later_label_only_credits: Math.round(laterLabelRuns),
    workflow_steps: plannedSteps(p, plan.slices, plan.probes),
    assumptions: a,
  };
}

/** Pilot preset (ADR 007): the oldest ~16 creation hours the window allows, both DEXes, 15 per slice, 1,500 credits,
 * with the baseline loss probe. Returned by every dry run so the human can approve one concrete plan. */
export const PILOT_PRESET = { hours: 16, per_slice: 15, credit_cap: 1_500 } as const;

export function pilotPreset(now: number, cutoff: number | null): BackfillParams {
  const from = Math.ceil((now - DEFAULT_MAX_AGE_H * HOUR) / HOUR) * HOUR;
  const latest = Math.floor((now - MIN_POOL_AGE_H * HOUR) / HOUR) * HOUR;
  const end = Math.min(
    from + PILOT_PRESET.hours * HOUR,
    latest,
    cutoff === null ? latest : Math.floor(cutoff / HOUR) * HOUR,
  );
  return BackfillParams.parse({
    mode: "full",
    created_from: from,
    created_to: Math.max(end, from + HOUR),
    per_slice: PILOT_PRESET.per_slice,
    credit_cap: PILOT_PRESET.credit_cap,
    loss_probe_baseline: true,
  });
}
