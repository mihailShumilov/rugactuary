/**
 * BackfillWorkflow parameters and run bookkeeping (BUILD_SPEC §6.6 C, ADR 006).
 */
import { BACKFILL_MAX_LISTED_AGE_H, calibrateReserveProxy, MIN_RESERVE_USD } from "@rug-actuary/core";
import { z } from "zod";

export const HOUR = 3600;
/** BUILD_SPEC §6.3: the backfill line is 0 since ADR 001. A run must name its own cap; 0 refuses to start. */
export const BACKFILL_DEFAULT_CREDIT_CAP = 0;
/** Upper bound accepted by the admin route (a typo must not be able to spend the judging reserve). */
export const BACKFILL_MAX_CREDIT_CAP = 150_000;
/** Lower priority than the forward consumer (0.85): the backfill stops at 70 % of the daily soft cap. */
export const BACKFILL_DAY_CAP_FRAC = 0.7;
/** A pool must be at least this old at run start: its 1 h point's 24 h head (t0 + 24 h, +1 h settle) has matured. */
export const MIN_POOL_AGE_H = 27;
export const MAX_POOL_ERRORS = 3;

export const ReserveProxy = z.discriminatedUnion("mode", [
  // Calibrated at run start on forward decision-point snapshots (core calibrateReserveProxy).
  z.strictObject({
    mode: z.literal("auto"),
    quantile: z.number().gt(0).lt(1).default(0.1),
    min_n: z.number().int().min(30).default(100),
  }),
  z.strictObject({ mode: z.literal("fixed"), min_vol_6h_usd: z.number().nonnegative() }),
  z.strictObject({ mode: z.literal("none") }),
]);

export const BackfillParams = z.strictObject({
  /** Pool creation window [created_from, created_to) in unix seconds; hour-aligned slices inside it. */
  created_from: z.number().int().positive(),
  created_to: z.number().int().positive(),
  dexes: z
    .array(z.enum(["pumpswap", "meteora-damm-v2"]))
    .min(1)
    .default(["pumpswap", "meteora-damm-v2"]),
  /** Pools sampled per (creation hour, DEX) among the statically in-scope candidates. */
  per_slice: z.number().int().min(1).max(200).default(15),
  credit_cap: z.number().int().min(0).max(BACKFILL_MAX_CREDIT_CAP).default(BACKFILL_DEFAULT_CREDIT_CAP),
  day_cap_frac: z.number().gt(0).max(1).default(BACKFILL_DAY_CAP_FRAC),
  reserve_proxy: ReserveProxy.default({ mode: "auto", quantile: 0.1, min_n: 100 }),
  /** OHLCV pre-screen: a point is fetched only if its 6 candles before t0 hold ≥ frac × proxy USD (> 0 without proxy). */
  prescreen_frac: z.number().min(0).max(1).default(0.5),
  seed: z.string().min(1).max(64).default("ra-backfill-1"),
  max_slice_pages: z.number().int().min(1).max(50).default(10),
  max_trade_pages: z.number().int().min(1).max(200).default(60),
});
export type BackfillParams = z.infer<typeof BackfillParams>;

export type RunRow = {
  run_id: string;
  status: "running" | "stopping" | "done" | "stopped" | "failed";
  reason: string | null;
  params_json: string;
  credit_cap: number;
  credits_used: number;
  min_vol_6h_usd: number | null;
  proxy_json: string | null;
  created_at: number;
  updated_at: number;
  summary_json: string | null;
};

export class BackfillParamError extends Error {
  override name = "BackfillParamError";
}

/** Window checks at start: pools must still be listed by megafilter (< ~7 d, ADR 001 §3) and old enough to label. */
export function checkWindow(p: BackfillParams, now: number): void {
  if (p.created_to <= p.created_from) throw new BackfillParamError("created_to must be after created_from");
  if (p.created_from < now - BACKFILL_MAX_LISTED_AGE_H * HOUR)
    throw new BackfillParamError(
      `created_from is older than ${BACKFILL_MAX_LISTED_AGE_H} h: megafilter lists only survivors past ~7 d (ADR 001)`,
    );
  if (p.created_to > now - MIN_POOL_AGE_H * HOUR)
    throw new BackfillParamError(`created_to must be at least ${MIN_POOL_AGE_H} h ago (24 h head must mature)`);
  if (p.credit_cap <= 0)
    throw new BackfillParamError(
      "credit_cap must be set explicitly: the BUILD_SPEC §6.3 backfill budget is 0 (ADR 001, ADR 006)",
    );
}

/** Hour-aligned slice starts covering [created_from, created_to). */
export function sliceStarts(p: BackfillParams): number[] {
  const out: number[] = [];
  for (let t = Math.floor(p.created_from / HOUR) * HOUR; t < p.created_to; t += HOUR) out.push(t);
  return out;
}

export type ProxyDecision =
  | { minVol6hUsd: number | null; proxy: Record<string, unknown> }
  | { error: string; proxy: Record<string, unknown> };

/** Resolve the reserve proxy for a run (auto: calibrated on forward decision-point snapshots in D1). */
export async function resolveProxy(db: D1Database, p: BackfillParams): Promise<ProxyDecision> {
  const rp = p.reserve_proxy;
  if (rp.mode === "none") return { minVol6hUsd: null, proxy: { mode: "none" } };
  if (rp.mode === "fixed") return { minVol6hUsd: rp.min_vol_6h_usd, proxy: { mode: "fixed" } };
  const snaps = (
    await db
      .prepare(
        "SELECT reserve_usd AS reserveUsd, vol_h6 AS volH6 FROM snapshots WHERE offset_h IS NOT NULL AND reserve_usd IS NOT NULL AND vol_h6 IS NOT NULL",
      )
      .all<{ reserveUsd: number | null; volH6: number | null }>()
  ).results;
  const cal = calibrateReserveProxy(snaps, { minReserveUsd: MIN_RESERVE_USD, quantile: rp.quantile, minN: rp.min_n });
  const proxy = { mode: "auto", quantile: rp.quantile, min_n: rp.min_n, snapshots: snaps.length, ...(cal ?? {}) };
  if (!cal)
    return {
      error: `reserve_proxy auto needs ≥ ${rp.min_n} forward snapshots with reserve ≥ $${MIN_RESERVE_USD}; pass mode fixed or none`,
      proxy,
    };
  return { minVol6hUsd: cal.minVol6hUsd, proxy };
}

/**
 * Credit estimate for a run (ADR 006), before any call. Rates are assumptions from ADR 001 / ADR 002 / the M0 72 h
 * run; they are parameters of the estimate, not measurements of this run.
 */
export function estimateCredits(
  p: BackfillParams,
  a = {
    listedPerHourPerDex: 150,
    prescreenPassFrac: 0.15,
    inScopeFrac: 0.05,
    tradePagesPerCandidate: 5,
    tradePagesPerInScope: 15,
    liqPagesPerInScope: 1,
  },
) {
  const hours = sliceStarts(p).length;
  const slices = hours * p.dexes.length;
  const pagesPerSlice = Math.min(p.max_slice_pages, Math.ceil(a.listedPerHourPerDex / 20));
  const pools = slices * p.per_slice;
  const discovery = slices * pagesPerSlice;
  const ohlcv = pools; // one call per pool (pre-screen + labels)
  const candidates = pools * a.prescreenPassFrac;
  const inScope = pools * a.inScopeFrac;
  const trades =
    (candidates - inScope) * a.tradePagesPerCandidate + inScope * Math.min(p.max_trade_pages, a.tradePagesPerInScope);
  const tokenAndLiq = inScope * (1 + a.liqPagesPerInScope);
  const laterLabelPass = inScope; // one OHLCV call per featured pool when its 168 h heads mature
  const total = Math.round(discovery + ohlcv + trades + tokenAndLiq + laterLabelPass);
  return {
    hours,
    slices,
    pools,
    discovery,
    ohlcv,
    trades: Math.round(trades),
    token_and_liquidity: Math.round(tokenAndLiq),
    later_label_pass: Math.round(laterLabelPass),
    expected_credits: total,
    expected_in_scope_pools: Math.round(inScope),
    assumptions: a,
  };
}
