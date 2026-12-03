/**
 * Slippage (BUILD_SPEC §7.9). Pure: no I/O.
 *
 * Constant-product (x·y = k) approximation with a pool fee `f` taken from the input amount.
 *
 * Assumption: the pool's `reserve_in_usd` is split half/half between the base and quote sides, as in a balanced
 * constant-product pool (both sides hold equal value at the mid price). The spec does not say otherwise.
 *
 * Slippage is the fraction of the notional S (USD at the pre-trade mid price) that is lost to price impact and fee:
 *
 *   buy  S USD of quote → base:  slip = 1 − (1 − f)·y / (y + S·(1 − f)),  y = quote side in USD
 *   sell S USD of base → quote:  slip = 1 − (1 − f)·x / (x + S·(1 − f)),  x = base side in USD
 *
 * With f = 0 the buy formula is the spec's `S / (y_usd + S)`. With the half/half split x = y, so the sell side is
 * symmetric, as the spec says.
 *
 * Exit at the collapse threshold: when the pool dies, the exit is priced at `reserve_t0 × 0.15` (BUILD_SPEC §7.8;
 * 0.15 is the L1 liquidity-collapse fraction, protocol P1 §3). In scope reserve_t0 ≥ $25,000, so
 * 0.15·reserve_t0 ≥ $3,750 is always above L1's $2,000 floor and the floor is not applied here.
 *
 * Fee: `pool_fee_percentage` when CoinGecko reports it; otherwise the DEX's declared default
 * (PumpSwap 0.25%, Meteora DAMM v2 1%), flagged `feeAssumed` so the UI can say so.
 */
import type { ScopeDex } from "./scope";

export class SlippageError extends Error {
  override name = "SlippageError";
}

/** BUILD_SPEC §7.9: the slippage curve covers these sizes (USD). */
export const SLIPPAGE_CURVE_SIZES_USD = [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000] as const;
/** Reserve at the collapse threshold as a fraction of reserve_t0 (BUILD_SPEC §7.8; L1, protocol P1 §3). */
export const DEATH_RESERVE_FRAC = 0.15;
/** Share of `reserve_in_usd` on each side of the pool (assumed balanced). */
export const RESERVE_SIDE_SHARE = 0.5;
/** Declared default pool fee (fraction) per DEX, used when `pool_fee_percentage` is null. */
export const DEFAULT_POOL_FEE: Readonly<Record<ScopeDex, number>> = {
  pumpswap: 0.0025,
  "meteora-damm-v2": 0.01,
};

function checkSize(sizeUsd: number): void {
  if (!Number.isFinite(sizeUsd) || sizeUsd < 0) throw new SlippageError(`size must be finite and ≥ 0: ${sizeUsd}`);
}
function checkReserve(reserveUsd: number): void {
  if (!Number.isFinite(reserveUsd) || reserveUsd <= 0)
    throw new SlippageError(`reserve must be finite and > 0: ${reserveUsd}`);
}
function checkFee(fee: number): void {
  if (!Number.isFinite(fee) || fee < 0 || fee >= 1) throw new SlippageError(`fee must be in [0, 1): ${fee}`);
}

/** CoinGecko `pool_fee_percentage` (e.g. 0.25 = 0.25%) → fee fraction (0.0025). */
export function feeFracFromPercentage(pct: number): number {
  const f = pct / 100;
  checkFee(f);
  return f;
}

export type PoolFee = { fee: number; feeAssumed: boolean };

/** Pool fee fraction: the reported percentage, or the DEX default (feeAssumed = true) when it is null/absent. */
export function poolFee(dex: ScopeDex, pct: number | null | undefined): PoolFee {
  if (pct === null || pct === undefined) return { fee: DEFAULT_POOL_FEE[dex], feeAssumed: true };
  return { fee: feeFracFromPercentage(pct), feeAssumed: false };
}

/** Constant-product loss fraction for an input worth `sizeUsd` against a side holding `sideUsd`. */
function cpSlip(sizeUsd: number, sideUsd: number, fee: number): number {
  if (sizeUsd === 0) return fee;
  const net = sizeUsd * (1 - fee);
  return 1 - ((1 - fee) * sideUsd) / (sideUsd + net);
}

/** Buy slippage fraction for S USD against a pool with total reserve `reserveUsd`. In [f, 1). */
export function buySlippage(sizeUsd: number, reserveUsd: number, fee: number): number {
  checkSize(sizeUsd);
  checkReserve(reserveUsd);
  checkFee(fee);
  return cpSlip(sizeUsd, reserveUsd * RESERVE_SIDE_SHARE, fee);
}

/** Sell slippage fraction for base worth S USD (at mid) against a pool with total reserve `reserveUsd`. */
export function sellSlippage(sizeUsd: number, reserveUsd: number, fee: number): number {
  checkSize(sizeUsd);
  checkReserve(reserveUsd);
  checkFee(fee);
  return cpSlip(sizeUsd, reserveUsd * RESERVE_SIDE_SHARE, fee);
}

/** Reserve at the collapse threshold: reserve_t0 × 0.15. */
export function deathReserveUsd(reserveT0Usd: number): number {
  checkReserve(reserveT0Usd);
  return reserveT0Usd * DEATH_RESERVE_FRAC;
}

/** Sell slippage at the collapse threshold (`slip_out_dead`, BUILD_SPEC §7.8). */
export function sellSlippageAtDeath(sizeUsd: number, reserveT0Usd: number, fee: number): number {
  return sellSlippage(sizeUsd, deathReserveUsd(reserveT0Usd), fee);
}

export type SlippagePoint = {
  sizeUsd: number;
  /** Entry slippage fraction at reserve_t0. */
  buy: number;
  /** Exit slippage fraction at reserve_t0. */
  sell: number;
  /** Exit slippage fraction at the collapse threshold. */
  sellAtDeath: number;
};

/** Slippage curve for the UI over the spec's sizes (or `sizes`). */
export function slippageCurve(
  reserveT0Usd: number,
  fee: number,
  sizes: readonly number[] = SLIPPAGE_CURVE_SIZES_USD,
): SlippagePoint[] {
  return sizes.map((sizeUsd) => ({
    sizeUsd,
    buy: buySlippage(sizeUsd, reserveT0Usd, fee),
    sell: sellSlippage(sizeUsd, reserveT0Usd, fee),
    sellAtDeath: sellSlippageAtDeath(sizeUsd, reserveT0Usd, fee),
  }));
}
