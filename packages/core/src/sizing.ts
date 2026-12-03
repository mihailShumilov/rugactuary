/**
 * Position sizing (BUILD_SPEC §7.8). Pure: no I/O.
 *
 *   EL(S)   = S · ( p·LGD + (1−p)·Ls + slip_in(S) + slip_out_dead(S) )
 *   Tail(S) = S · ( LGD_p90 + slip_in(S) )
 *   S_cap   = min( 2% of reserve_t0, $25,000 )
 *   S*      = max S ∈ [0, S_cap] with EL(S) ≤ B   (binary search)
 *
 * - `Ls` (survivor mean loss) is floored at 0: a survivor gain never offsets risk.
 * - `slip_out_dead` is priced at the reserve at death (reserve_t0 × 0.15) and, as in the spec, enters EL with
 *   weight 1 on the full notional S. This is conservative.
 * - S* is either 0 or at least S_MIN_USD: if even EL(S_min) > B (or S_cap < S_min) nothing is suggested.
 * - S* is rounded down to whole cents, so EL(S*) ≤ B always holds.
 * - Slippage functions must be non-decreasing in S (constant-product ones are); EL is then increasing in S and
 *   the binary search is exact up to its tolerance.
 */
import { buySlippage, SLIPPAGE_CURVE_SIZES_USD, sellSlippageAtDeath } from "./slippage";

export class SizingError extends Error {
  override name = "SizingError";
}

/** S_cap: share of reserve_t0 a suggestion may move. */
export const S_CAP_RESERVE_FRAC = 0.02;
/** S_cap: absolute ceiling (USD). */
export const S_CAP_MAX_USD = 25_000;
/** Smallest suggested position (USD). Below this, S* = 0. */
export const S_MIN_USD = 1;
/** Bisection steps on [0, S_cap]; 2^-60 of $25,000 is far below a cent. Fixed, so S* is monotone in B and p. */
const BISECT_STEPS = 60;

/** Slippage fraction for a size in USD. */
export type SlipFn = (sizeUsd: number) => number;

export type SizingInput = {
  /** Calibrated P(death). */
  p: number;
  /** Cohort loss given death. */
  lgd: number;
  /** Cohort 90th percentile of loss given death (Tail). */
  lgdP90: number;
  /** Cohort mean loss of survivors; floored at 0. */
  survivorLoss: number;
  /** Observed reserve_in_usd at t0. */
  reserveT0Usd: number;
  /** Risk budget B (USD). */
  budgetUsd: number;
  slipIn: SlipFn;
  slipOutDead: SlipFn;
};

export type SizingPoint = {
  sizeUsd: number;
  el: number;
  tail: number;
  slipIn: number;
  slipOutDead: number;
  aboveCap: boolean;
};

export type SizingResult = {
  /** Max position (USD), 0 if none. */
  sStar: number;
  /** EL(S*) in USD. */
  elAtSStar: number;
  /** Tail(S*) in USD. */
  tailAtSStar: number;
  sCap: number;
  /** p·LGD + (1−p)·max(Ls, 0): the size-independent part of the EL rate. */
  baseLossFrac: number;
  /** EL and Tail over the spec's curve sizes, for the UI. */
  curve: SizingPoint[];
};

function check(name: string, x: number, lo: number, hi: number): void {
  if (!Number.isFinite(x) || x < lo || x > hi) throw new SizingError(`${name} must be in [${lo}, ${hi}]: ${x}`);
}

function validate(x: SizingInput): void {
  check("p", x.p, 0, 1);
  check("lgd", x.lgd, 0, 1);
  check("lgdP90", x.lgdP90, 0, 1);
  check("survivorLoss", x.survivorLoss, Number.NEGATIVE_INFINITY, 1);
  check("budgetUsd", x.budgetUsd, 0, Number.POSITIVE_INFINITY);
  if (!Number.isFinite(x.reserveT0Usd) || x.reserveT0Usd <= 0)
    throw new SizingError(`reserveT0Usd must be finite and > 0: ${x.reserveT0Usd}`);
}

/** S_cap = min(2% reserve_t0, $25,000). */
export function sizeCap(reserveT0Usd: number): number {
  if (!Number.isFinite(reserveT0Usd) || reserveT0Usd <= 0)
    throw new SizingError(`reserveT0Usd must be finite and > 0: ${reserveT0Usd}`);
  return Math.min(S_CAP_RESERVE_FRAC * reserveT0Usd, S_CAP_MAX_USD);
}

/** p·LGD + (1−p)·max(Ls, 0). */
export function baseLossFrac(p: number, lgd: number, survivorLoss: number): number {
  return p * lgd + (1 - p) * Math.max(survivorLoss, 0);
}

/** Constant-product slippage functions (§7.9): entry at reserve_t0, exit at the reserve at death. */
export function constantProductSlippage(reserveT0Usd: number, fee: number): { slipIn: SlipFn; slipOutDead: SlipFn } {
  return {
    slipIn: (s) => buySlippage(s, reserveT0Usd, fee),
    slipOutDead: (s) => sellSlippageAtDeath(s, reserveT0Usd, fee),
  };
}

type Core = Pick<SizingInput, "p" | "lgd" | "lgdP90" | "survivorLoss" | "slipIn" | "slipOutDead">;

/** EL(S) in USD. */
export function expectedLoss(x: Core, sizeUsd: number): number {
  if (sizeUsd === 0) return 0;
  return sizeUsd * (baseLossFrac(x.p, x.lgd, x.survivorLoss) + x.slipIn(sizeUsd) + x.slipOutDead(sizeUsd));
}

/** Tail(S) in USD: the "if it dies" loss shown next to EL. */
export function tailLoss(x: Core, sizeUsd: number): number {
  if (sizeUsd === 0) return 0;
  return sizeUsd * (x.lgdP90 + x.slipIn(sizeUsd));
}

/** S* = max S ∈ [0, S_cap] with EL(S) ≤ B; 0 if EL(S_min) > B or S_cap < S_min. Rounded down to cents. */
export function maxPositionSize(x: SizingInput): number {
  validate(x);
  const cap = sizeCap(x.reserveT0Usd);
  const B = x.budgetUsd;
  if (cap < S_MIN_USD || expectedLoss(x, S_MIN_USD) > B) return 0;
  if (expectedLoss(x, cap) <= B) return floorCents(cap);
  let lo = S_MIN_USD; // feasible
  let hi = cap; // infeasible
  for (let i = 0; i < BISECT_STEPS; i++) {
    const mid = (lo + hi) / 2;
    if (expectedLoss(x, mid) <= B) lo = mid;
    else hi = mid;
  }
  return floorCents(lo);
}

/** Round down to whole cents, never above `usd` (guards the float rounding of usd·100). */
function floorCents(usd: number): number {
  const cents = Math.floor(usd * 100);
  return cents / 100 > usd ? (cents - 1) / 100 : cents / 100;
}

/** Full sizing result: S*, EL(S*), Tail(S*), S_cap and the curve. */
export function sizePosition(x: SizingInput, curveSizes: readonly number[] = SLIPPAGE_CURVE_SIZES_USD): SizingResult {
  const sStar = maxPositionSize(x);
  const sCap = sizeCap(x.reserveT0Usd);
  const curve = curveSizes.map((sizeUsd) => ({
    sizeUsd,
    el: expectedLoss(x, sizeUsd),
    tail: tailLoss(x, sizeUsd),
    slipIn: x.slipIn(sizeUsd),
    slipOutDead: x.slipOutDead(sizeUsd),
    aboveCap: sizeUsd > sCap,
  }));
  return {
    sStar,
    elAtSStar: expectedLoss(x, sStar),
    tailAtSStar: tailLoss(x, sStar),
    sCap,
    baseLossFrac: baseLossFrac(x.p, x.lgd, x.survivorLoss),
    curve,
  };
}
