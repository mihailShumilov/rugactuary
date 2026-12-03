/**
 * Cohorts and survival curves (BUILD_SPEC §7.10). Pure: no I/O.
 *
 * Kaplan–Meier on `(duration = death_time − s, event = died)`, right-censored at the horizon (7 d by default).
 * An alive row is censored at its window end, min(e − s, horizon); a death after the horizon is censored at the
 * horizon. `death_time` is the L1 derived field (protocol P1 §3); unresolvable rows are excluded by the caller.
 * One observation per (pool, offset): the longest resolved head (`kmObservationsFromHeads`), so a pool is never
 * counted twice. L1 dates reserve and delisted deaths at `e` (only price and inactivity deaths fall inside the
 * window), so the curve drops in steps at the head lengths: it is a coarse, not a continuous, time-to-death.
 *
 * Ties: at a given time, deaths are counted before censorings (rows censored at t are still at risk at t).
 * Variance: Greenwood, Var Ŝ(t) = Ŝ(t)² · Σ_{t_i ≤ t} d_i / (n_i (n_i − d_i)).
 * 95% CI: log-log transform (Kalbfleisch & Prentice), θ = log(−log Ŝ), se θ = √Σ / |log Ŝ|,
 *   [Ŝ^exp(+z·se θ), Ŝ^exp(−z·se θ)], which stays inside [0, 1]. When Ŝ = 0 the CI is the degenerate [0, 0] and
 *   the variance is reported as 0 (the Greenwood term with n_i = d_i is undefined).
 *
 * Cohort keys: `${dex}|${quote_kind}|${reserve_tier}|${offset_h}`, e.g. `pumpswap|SOL|25-100k|6`.
 * Reserve tiers {25–100k, 100k+}; lower bound inclusive. Below $25,000 (out of scope, protocol P1 §2) there is no
 * tier (null).
 * Display rule: a cohort curve is shown only when its size n ≥ 30, the same minimum as a baseline-A cell
 * (protocol P1 §6, MIN_CELL_ROWS); the spec does not set a separate threshold.
 */
import { MIN_CELL_ROWS } from "./model";
import type { QuoteKind, ScopeDex } from "./scope";

export class CohortError extends Error {
  override name = "CohortError";
}

/** 7 days in seconds: the default censoring horizon. */
export const KM_HORIZON_S = 7 * 24 * 3600;
/** Two-sided 95% normal quantile. */
export const Z_95 = 1.959963984540054;
/** Minimum cohort size for showing a survival curve. */
export const MIN_COHORT_N = MIN_CELL_ROWS;

export const RESERVE_TIERS = ["25-100k", "100k+"] as const;
export type ReserveTier = (typeof RESERVE_TIERS)[number];
export type OffsetH = 1 | 6 | 24 | 72;

export type SurvivalObservation = { duration: number; event: boolean };

export type KmStep = {
  /** Event time (seconds since s). */
  t: number;
  nAtRisk: number;
  deaths: number;
  /** Rows censored at t (still counted at risk at t). */
  censored: number;
  survival: number;
  /** Greenwood variance of Ŝ(t). */
  variance: number;
  lower: number;
  upper: number;
};

export type KmCurve = {
  n: number;
  events: number;
  censored: number;
  horizon: number;
  /** One step per distinct event time, ascending. Ŝ = 1 before the first step. */
  steps: KmStep[];
};

/**
 * Observation for one resolved row with window [s, e]: died with `deathTime` ∈ [s, e] → duration deathTime − s;
 * alive → censored at min(e − s, horizon). A death after the horizon is censored at the horizon.
 */
export function survivalObservation(
  s: number,
  e: number,
  deathTime: number | null,
  horizon = KM_HORIZON_S,
): SurvivalObservation {
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) throw new CohortError(`window end ${e} ≤ s ${s}`);
  if (deathTime === null) return { duration: Math.min(e - s, horizon), event: false };
  if (!Number.isFinite(deathTime) || deathTime < s || deathTime > e)
    throw new CohortError(`death_time ${deathTime} outside [${s}, ${e}]`);
  const d = deathTime - s;
  return d > horizon ? { duration: horizon, event: false } : { duration: d, event: true };
}

/** A resolved (dead or alive) head of one prediction. */
export type ResolvedHead = {
  pool: string;
  offsetH: OffsetH;
  /** Head length in hours. */
  h: number;
  s: number;
  e: number;
  /** L1 death_time, or null when alive. */
  deathTime: number | null;
};

/** Keep one row per (pool, offset): the resolved head with the longest h. */
export function longestResolvedHeads<T extends ResolvedHead>(rows: readonly T[]): T[] {
  const best = new Map<string, T>();
  for (const r of rows) {
    const key = `${r.pool}|${r.offsetH}`;
    const cur = best.get(key);
    if (cur === undefined || r.h > cur.h) best.set(key, r);
  }
  return [...best.values()];
}

/** KM observations from resolved heads: one per (pool, offset), from the longest resolved head. */
export function kmObservationsFromHeads(rows: readonly ResolvedHead[], horizon = KM_HORIZON_S): SurvivalObservation[] {
  return longestResolvedHeads(rows).map((r) => survivalObservation(r.s, r.e, r.deathTime, horizon));
}

function logLogCi(survival: number, greenwoodSum: number, z: number): { lower: number; upper: number } {
  if (survival <= 0) return { lower: 0, upper: 0 };
  if (survival >= 1) return { lower: 1, upper: 1 };
  const logS = Math.log(survival);
  const se = Math.sqrt(greenwoodSum) / Math.abs(logS);
  return { lower: survival ** Math.exp(z * se), upper: survival ** Math.exp(-z * se) };
}

/** Kaplan–Meier estimator with right-censoring at `horizon`, Greenwood variance and log-log CIs. */
export function kaplanMeier(observations: readonly SurvivalObservation[], horizon = KM_HORIZON_S, z = Z_95): KmCurve {
  if (!Number.isFinite(horizon) || horizon <= 0) throw new CohortError(`horizon must be > 0: ${horizon}`);
  const obs = observations.map(({ duration, event }) => {
    if (!Number.isFinite(duration) || duration < 0) throw new CohortError(`duration must be ≥ 0: ${duration}`);
    return duration > horizon ? { duration: horizon, event: false } : { duration, event };
  });
  obs.sort((a, b) => a.duration - b.duration);

  const steps: KmStep[] = [];
  let nAtRisk = obs.length;
  let survival = 1;
  let gw = 0;
  let events = 0;
  let i = 0;
  while (i < obs.length) {
    const t = obs[i]?.duration ?? 0;
    let deaths = 0;
    let censored = 0;
    while (i < obs.length && obs[i]?.duration === t) {
      if (obs[i]?.event) deaths++;
      else censored++;
      i++;
    }
    if (deaths > 0) {
      survival *= 1 - deaths / nAtRisk;
      if (nAtRisk > deaths) gw += deaths / (nAtRisk * (nAtRisk - deaths));
      const { lower, upper } = logLogCi(survival, gw, z);
      steps.push({
        t,
        nAtRisk,
        deaths,
        censored,
        survival,
        variance: survival > 0 ? survival * survival * gw : 0,
        lower,
        upper,
      });
      events += deaths;
    }
    nAtRisk -= deaths + censored;
  }
  return { n: obs.length, events, censored: obs.length - events, horizon, steps };
}

/** Ŝ(t): the step function (right-continuous). */
export function survivalAt(curve: KmCurve, t: number): number {
  let s = 1;
  for (const step of curve.steps) {
    if (step.t > t) break;
    s = step.survival;
  }
  return s;
}

/** Reserve tier of a reserve in USD, or null below $25,000. */
export function reserveTier(reserveUsd: number): ReserveTier | null {
  if (!Number.isFinite(reserveUsd)) throw new CohortError(`reserve must be finite: ${reserveUsd}`);
  if (reserveUsd >= 100_000) return "100k+";
  if (reserveUsd >= 25_000) return "25-100k";
  return null;
}

export type CohortKeyInput = { dex: ScopeDex; quoteKind: QuoteKind; reserveUsd: number; offsetH: OffsetH };

/** `${dex}|${quote_kind}|${reserve_tier}|${offset_h}`, or null when the reserve has no tier. */
export function cohortKey(x: CohortKeyInput): string | null {
  const tier = reserveTier(x.reserveUsd);
  return tier === null ? null : `${x.dex}|${x.quoteKind}|${tier}|${x.offsetH}`;
}

/** Whether a cohort is large enough to show its curve. */
export function isCohortDisplayable(n: number): boolean {
  return n >= MIN_COHORT_N;
}
