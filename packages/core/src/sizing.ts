/**
 * Position sizing (BUILD_SPEC §7.8, ADR 005). Pure: no I/O.
 *
 * Expected loss over both outcomes, as a fraction of the notional S, with Ls⁺ = max(Ls, 0):
 *
 *   EL(S)   = S · [ slip_in(S)
 *                 + p     · ( LGD + (1−LGD)·slip_out_dead(S·(1−LGD)) )
 *                 + (1−p) · ( Ls⁺ + (1−Ls⁺)·slip_out(S·(1−Ls⁺)) ) ]
 *   Tail(S) = S · [ slip_in(S) + LGD_p90 + (1−LGD_p90)·slip_out_dead(S·(1−LGD_p90)) ]
 *   S_cap   = min( 2% of reserve_t0, $25,000 )
 *   S*      = max S ∈ [0, S_cap] with EL(S) ≤ B   (binary search)
 *
 * The exit is sold at what is left of the position: S·(1−LGD) if it dies (priced at the collapse threshold,
 * reserve_t0 × 0.15), S·(1−Ls⁺) if it survives (priced at reserve_t0). Entry slippage is paid in both cases.
 *
 * - S* is either 0 or at least S_MIN_USD: if even EL(S_min) > B (or S_cap < S_min) nothing is suggested.
 * - S* is rounded down to whole cents, so EL(S*) ≤ B always holds.
 * - Loss ordering is enforced, not assumed (ADR 005): LGD_eff = max(LGD, Ls⁺) is used in EL and
 *   LGD_p90_eff = max(LGD_p90, LGD_eff) in Tail. `lossesAdjusted` reports when either was raised, so the UI and the
 *   model card can say so. Then, for any LGD, LGD_p90 and Ls, EL is non-decreasing in p and Tail ≥ EL.
 * - Slippage functions must be non-decreasing in S, keep u·(1 − slip(u)) non-decreasing (constant-product ones do:
 *   that is the exit proceeds), and have slip_out_dead ≥ slip_out (a smaller reserve). EL is then increasing in S.
 * - UI entry point: `sizeFromPrediction` only. It returns null for a model without LGD_p90 (M0 rates models): the
 *   UI shows "Sizing available with the first trained model" and never borrows a p90 from elsewhere.
 */
import type { HeadPrediction } from "./model";
import { buySlippage, SLIPPAGE_CURVE_SIZES_USD, sellSlippage, sellSlippageAtDeath } from "./slippage";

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

export type SlippageFns = {
  /** Entry at reserve_t0. */
  slipIn: SlipFn;
  /** Exit of a survivor at reserve_t0. */
  slipOut: SlipFn;
  /** Exit of a dead position at the collapse threshold (reserve_t0 × 0.15). */
  slipOutDead: SlipFn;
};

export type SizingInput = SlippageFns & {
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
};

export type SizingPoint = {
  sizeUsd: number;
  el: number;
  tail: number;
  slipIn: number;
  slipOut: number;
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
  /** True when LGD was raised to Ls⁺ or LGD_p90 to LGD_eff to keep the loss ordering. */
  lossesAdjusted: boolean;
  /** EL and Tail over the spec's curve sizes, for the UI. */
  curve: SizingPoint[];
};

export type EffectiveLosses = { lsPlus: number; lgdEff: number; p90Eff: number; adjusted: boolean };

/** Ls⁺ = max(Ls, 0), LGD_eff = max(LGD, Ls⁺), LGD_p90_eff = max(LGD_p90, LGD_eff). */
export function effectiveLosses(lgd: number, lgdP90: number, survivorLoss: number): EffectiveLosses {
  const lsPlus = Math.max(survivorLoss, 0);
  const lgdEff = Math.max(lgd, lsPlus);
  const p90Eff = Math.max(lgdP90, lgdEff);
  return { lsPlus, lgdEff, p90Eff, adjusted: lgdEff !== lgd || p90Eff !== lgdP90 };
}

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

/** Constant-product slippage functions (§7.9): entry and survivor exit at reserve_t0, dead exit at the threshold. */
export function constantProductSlippage(reserveT0Usd: number, fee: number): SlippageFns {
  return {
    slipIn: (s) => buySlippage(s, reserveT0Usd, fee),
    slipOut: (s) => sellSlippage(s, reserveT0Usd, fee),
    slipOutDead: (s) => sellSlippageAtDeath(s, reserveT0Usd, fee),
  };
}

type Core = Pick<SizingInput, "p" | "lgd" | "lgdP90" | "survivorLoss" | keyof SlippageFns>;

/** Loss fraction of a branch: price loss L plus exit slippage on what is left, S·(1−L). */
function branchLoss(loss: number, exit: SlipFn, sizeUsd: number): number {
  return loss + (1 - loss) * exit(sizeUsd * (1 - loss));
}

/**
 * EL(S) in USD. Entry slippage first shrinks the value held to S·(1−slip_in); the branch loss and exit
 * slippage apply to that value, so EL(S) ≤ S and Tail(S) ≤ S always (loss compounds, it does not add).
 */
export function expectedLoss(x: Core, sizeUsd: number): number {
  if (sizeUsd === 0) return 0;
  const { lsPlus, lgdEff } = effectiveLosses(x.lgd, x.lgdP90, x.survivorLoss);
  const si = x.slipIn(sizeUsd);
  const held = sizeUsd * (1 - si);
  const dead = branchLoss(lgdEff, x.slipOutDead, held);
  const alive = branchLoss(lsPlus, x.slipOut, held);
  return sizeUsd * (si + (1 - si) * (x.p * dead + (1 - x.p) * alive));
}

/** Tail(S) in USD: the "if it dies" loss at LGD_p90_eff, shown next to EL. */
export function tailLoss(x: Core, sizeUsd: number): number {
  if (sizeUsd === 0) return 0;
  const { p90Eff } = effectiveLosses(x.lgd, x.lgdP90, x.survivorLoss);
  const si = x.slipIn(sizeUsd);
  return sizeUsd * (si + (1 - si) * branchLoss(p90Eff, x.slipOutDead, sizeUsd * (1 - si)));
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

/** Full sizing result: S*, EL(S*), Tail(S*), S_cap and the curve. The UI uses `sizeFromPrediction` instead. */
export function sizePosition(x: SizingInput, curveSizes: readonly number[] = SLIPPAGE_CURVE_SIZES_USD): SizingResult {
  const sStar = maxPositionSize(x);
  const sCap = sizeCap(x.reserveT0Usd);
  const curve = curveSizes.map((sizeUsd) => ({
    sizeUsd,
    el: expectedLoss(x, sizeUsd),
    tail: tailLoss(x, sizeUsd),
    slipIn: x.slipIn(sizeUsd),
    slipOut: x.slipOut(sizeUsd),
    slipOutDead: x.slipOutDead(sizeUsd),
    aboveCap: sizeUsd > sCap,
  }));
  return {
    sStar,
    elAtSStar: expectedLoss(x, sStar),
    tailAtSStar: tailLoss(x, sStar),
    sCap,
    lossesAdjusted: effectiveLosses(x.lgd, x.lgdP90, x.survivorLoss).adjusted,
    curve,
  };
}

export type SizingMarket = SlippageFns & {
  /** Observed reserve_in_usd at t0. */
  reserveT0Usd: number;
  /** Risk budget B (USD). */
  budgetUsd: number;
};

/**
 * The only sizing entry for the UI: S*, EL(S*) and Tail(S*) from a head prediction. Returns null when the model
 * has no LGD_p90 (M0 rates models); the UI then shows "Sizing available with the first trained model".
 */
export function sizeFromPrediction(
  pred: Pick<HeadPrediction, "p" | "lgd" | "lgdP90" | "survivorLoss">,
  market: SizingMarket,
  curveSizes: readonly number[] = SLIPPAGE_CURVE_SIZES_USD,
): SizingResult | null {
  if (pred.lgdP90 === null) return null;
  return sizePosition(
    {
      p: pred.p,
      lgd: pred.lgd,
      lgdP90: pred.lgdP90,
      survivorLoss: pred.survivorLoss,
      reserveT0Usd: market.reserveT0Usd,
      budgetUsd: market.budgetUsd,
      slipIn: market.slipIn,
      slipOut: market.slipOut,
      slipOutDead: market.slipOutDead,
    },
    curveSizes,
  );
}
