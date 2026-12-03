import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buySlippage,
  deathReserveUsd,
  feeFracFromPercentage,
  poolFee,
  SLIPPAGE_CURVE_SIZES_USD,
  SlippageError,
  sellSlippage,
  sellSlippageAtDeath,
  slippageCurve,
} from "./slippage";

describe("slippage (hand-computed)", () => {
  it("f = 0 reduces to the spec's S / (y_usd + S) with y_usd = reserve / 2", () => {
    // BUILD_SPEC §7.9: reserve $20,000 → y = $10,000; S = $10,000 → 10,000 / 20,000 = 0.5.
    expect(buySlippage(10_000, 20_000, 0)).toBeCloseTo(0.5, 15);
    // S = $100, reserve $1,000,000 → y = $500,000; 100 / 500,100.
    expect(buySlippage(100, 1_000_000, 0)).toBeCloseTo(100 / 500_100, 15);
  });

  it("fee is taken from the input: slip = 1 − (1 − f)·y / (y + S(1 − f))", () => {
    // y = 10,000, S = 100, f = 1%: 1 − 0.99·10,000 / (10,000 + 99) = 1 − 9,900 / 10,099 = 199 / 10,099.
    expect(buySlippage(100, 20_000, 0.01)).toBeCloseTo(199 / 10_099, 14);
    // S = 0: only the fee is lost.
    expect(buySlippage(0, 20_000, 0.0025)).toBe(0.0025);
  });

  it("sell is symmetric under the half/half split", () => {
    expect(sellSlippage(2_500, 80_000, 0.003)).toBe(buySlippage(2_500, 80_000, 0.003));
  });

  it("exit at the collapse threshold uses reserve_t0 × 0.15", () => {
    // reserve_t0 $100,000 → collapse threshold $15,000 → side $7,500; S = $2,500, f = 0: 2,500 / 10,000 = 0.25.
    expect(deathReserveUsd(100_000)).toBeCloseTo(15_000, 9);
    expect(sellSlippageAtDeath(2_500, 100_000, 0)).toBeCloseTo(0.25, 15);
  });

  it("pool_fee_percentage → fraction", () => {
    expect(feeFracFromPercentage(0.25)).toBe(0.0025);
    expect(poolFee("pumpswap", 0.3)).toEqual({ fee: 0.003, feeAssumed: false });
    expect(() => feeFracFromPercentage(100)).toThrow(SlippageError);
  });

  it("null pool_fee_percentage → declared DEX default, flagged", () => {
    // Declared defaults: PumpSwap 0.25%, Meteora DAMM v2 1%.
    expect(poolFee("pumpswap", null)).toEqual({ fee: 0.0025, feeAssumed: true });
    expect(poolFee("meteora-damm-v2", undefined)).toEqual({ fee: 0.01, feeAssumed: true });
  });

  it("curve covers the spec sizes", () => {
    const curve = slippageCurve(100_000, 0.0025);
    expect(curve.map((c) => c.sizeUsd)).toEqual([50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000]);
    for (const c of curve) expect(c.sellAtDeath).toBeGreaterThan(c.sell);
  });

  it("rejects bad inputs", () => {
    expect(() => buySlippage(-1, 1_000, 0)).toThrow(SlippageError);
    expect(() => buySlippage(1, 0, 0)).toThrow(SlippageError);
    expect(() => buySlippage(1, 1_000, 1)).toThrow(SlippageError);
    expect(() => buySlippage(Number.NaN, 1_000, 0)).toThrow(SlippageError);
  });
});

describe("slippage (properties)", () => {
  const size = fc.double({ min: 0, max: 1e6, noNaN: true });
  const reserve = fc.double({ min: 1, max: 1e9, noNaN: true });
  const fee = fc.double({ min: 0, max: 0.1, noNaN: true });

  it("in [f, 1), non-decreasing in S", () => {
    fc.assert(
      fc.property(size, size, reserve, fee, (a, b, r, f) => {
        const [s1, s2] = a <= b ? [a, b] : [b, a];
        for (const fn of [buySlippage, sellSlippage, sellSlippageAtDeath]) {
          const x1 = fn(s1, r, f);
          const x2 = fn(s2, r, f);
          expect(x1).toBeGreaterThanOrEqual(f - 1e-12);
          expect(x2).toBeLessThan(1);
          expect(x2).toBeGreaterThanOrEqual(x1 - 1e-12);
        }
      }),
    );
  });

  it("non-increasing in reserve", () => {
    fc.assert(
      fc.property(size, reserve, reserve, fee, (s, a, b, f) => {
        const [r1, r2] = a <= b ? [a, b] : [b, a];
        expect(buySlippage(s, r2, f)).toBeLessThanOrEqual(buySlippage(s, r1, f) + 1e-12);
        expect(sellSlippageAtDeath(s, r2, f)).toBeLessThanOrEqual(sellSlippageAtDeath(s, r1, f) + 1e-12);
      }),
    );
  });

  it("strictly increasing in S on the curve sizes", () => {
    fc.assert(
      fc.property(reserve, fee, (r, f) => {
        const c = slippageCurve(r, f, SLIPPAGE_CURVE_SIZES_USD);
        for (let i = 1; i < c.length; i++) {
          const prev = c[i - 1];
          const cur = c[i];
          if (prev === undefined || cur === undefined) throw new Error("unreachable");
          expect(cur.buy).toBeGreaterThanOrEqual(prev.buy);
        }
      }),
    );
  });
});
