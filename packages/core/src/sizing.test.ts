import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  constantProductSlippage,
  effectiveLosses,
  expectedLoss,
  maxPositionSize,
  S_MIN_USD,
  SizingError,
  type SizingInput,
  sizeCap,
  sizeFromPrediction,
  sizePosition,
  tailLoss,
} from "./sizing";

const noSlip = { slipIn: () => 0, slipOut: () => 0, slipOutDead: () => 0 };

function input(over: Partial<SizingInput> = {}): SizingInput {
  const reserveT0Usd = over.reserveT0Usd ?? 100_000;
  return {
    p: 0.5,
    lgd: 0.9,
    lgdP90: 0.98,
    survivorLoss: 0.1,
    reserveT0Usd,
    budgetUsd: 50,
    ...constantProductSlippage(reserveT0Usd, 0),
    ...over,
  };
}

describe("sizing (hand-computed)", () => {
  it("S_cap = min(2% reserve_t0, $25,000)", () => {
    // BUILD_SPEC §7.8: 2% of $100,000 = $2,000; 2% of $5,000,000 = $100,000 → capped at $25,000.
    expect(sizeCap(100_000)).toBe(2_000);
    expect(sizeCap(5_000_000)).toBe(25_000);
  });

  it("no slippage: EL rate = p·LGD + (1−p)·Ls, S* = B / rate", () => {
    // 0.5·0.9 + 0.5·0.1 = 0.5 → S* = $50 / 0.5 = $100; Tail(100) = 100·0.98 = $98.
    const r = sizePosition(input({ ...noSlip, reserveT0Usd: 1_000_000 }));
    expect(r.sStar).toBe(100);
    expect(r.elAtSStar).toBeCloseTo(50, 9);
    expect(r.tailAtSStar).toBeCloseTo(98, 9);
  });

  it("Ls is floored at 0", () => {
    // p = 0.5, LGD = 0.9, Ls = −0.4 → rate 0.45 (not 0.25); S* = 45 / 0.45 = $100.
    const r = sizePosition(input({ ...noSlip, survivorLoss: -0.4, budgetUsd: 45 }));
    expect(r.sStar).toBe(100);
  });

  it("EL and Tail with constant-product slippage (f = 0)", () => {
    // reserve_t0 $100,000: entry/survivor-exit side y = $50,000; collapse threshold $15,000 → side $7,500.
    // S = 1,000, p = 0.5, LGD = 0.9, Ls = 0.1. Entry slippage compounds (ADR 005): held value H = S·(1 − slip_in).
    //   slip_in(1,000) = 1,000 / 51,000 = 1/51 → H = 1,000·50/51
    //   dead:  0.9 + 0.1·slip_out_dead(0.1·H),  slip_out_dead(z) = z / (7,500 + z)
    //   alive: 0.1 + 0.9·slip_out(0.9·H),       slip_out(z)      = z / (50,000 + z)
    //   EL = 1,000·(1/51 + (50/51)·(0.5·dead + 0.5·alive))
    const x = input();
    const h = (1_000 * 50) / 51;
    const dead = 0.9 + 0.1 * ((0.1 * h) / (7_500 + 0.1 * h));
    const alive = 0.1 + 0.9 * ((0.9 * h) / (50_000 + 0.9 * h));
    const el = 1_000 * (1 / 51 + (50 / 51) * (0.5 * dead + 0.5 * alive));
    expect(expectedLoss(x, 1_000)).toBeCloseTo(el, 9);
    // Tail(1,000) = 1,000·(1/51 + (50/51)·(0.98 + 0.02·slip_out_dead(0.02·H)))
    const tail = 1_000 * (1 / 51 + (50 / 51) * (0.98 + 0.02 * ((0.02 * h) / (7_500 + 0.02 * h))));
    expect(tailLoss(x, 1_000)).toBeCloseTo(tail, 9);
  });

  it("losses compound: EL(S) ≤ S and Tail(S) ≤ S even at LGD_p90 = 1", () => {
    const x = input({ lgd: 1, lgdP90: 1, p: 1 });
    for (const s of [100, 1_000, 2_000]) {
      expect(tailLoss(x, s)).toBeLessThanOrEqual(s + 1e-9);
      expect(expectedLoss(x, s)).toBeLessThanOrEqual(s + 1e-9);
    }
  });

  it("S* is the largest cent with EL ≤ B", () => {
    const x = input({ budgetUsd: 300 });
    const r = sizePosition(x);
    expect(r.sStar).toBeGreaterThan(0);
    expect(r.sStar).toBeLessThan(r.sCap);
    expect(expectedLoss(x, r.sStar)).toBeLessThanOrEqual(300);
    expect(expectedLoss(x, r.sStar + 0.01)).toBeGreaterThan(300);
  });

  it("S* = S_cap when the cap is affordable", () => {
    // reserve $100,000 → cap $2,000; EL(2,000) = 2,000·(0.5 + 2/52 + 2/9.5) ≈ $1,498 ≤ $10,000.
    expect(maxPositionSize(input({ budgetUsd: 10_000 }))).toBe(2_000);
  });

  it("S* = 0 when even S_min breaks the budget", () => {
    // EL(S_min = $1) ≈ 0.5 > B = $0.4.
    expect(maxPositionSize(input({ budgetUsd: 0.4 }))).toBe(0);
    expect(maxPositionSize(input({ budgetUsd: 0 }))).toBe(0);
    expect(sizePosition(input({ budgetUsd: 0 })).elAtSStar).toBe(0);
  });

  it("curve flags sizes above the cap", () => {
    const r = sizePosition(input({ reserveT0Usd: 25_000, ...constantProductSlippage(25_000, 0.0025) }));
    expect(r.sCap).toBe(500);
    expect(r.curve.filter((c) => c.aboveCap).map((c) => c.sizeUsd)).toEqual([1_000, 2_500, 5_000, 10_000]);
  });

  it("enforces LGD ≥ Ls⁺ and LGD_p90 ≥ LGD, and reports it", () => {
    // Ls = 0.3 > LGD = 0.2 → LGD_eff = 0.3; LGD_p90 = 0.25 < 0.3 → p90_eff = 0.3.
    expect(effectiveLosses(0.2, 0.25, 0.3)).toEqual({ lsPlus: 0.3, lgdEff: 0.3, p90Eff: 0.3, adjusted: true });
    // Ordered inputs are untouched; a negative Ls is only floored (not an adjustment).
    expect(effectiveLosses(0.9, 0.98, -0.2)).toEqual({ lsPlus: 0, lgdEff: 0.9, p90Eff: 0.98, adjusted: false });
    // No slippage, p = 0.5, LGD 0.2 → 0.3, Ls 0.3: rate 0.3 → S* = $30 / 0.3 = $100; Tail(100) = $30.
    const r = sizePosition(input({ ...noSlip, lgd: 0.2, lgdP90: 0.25, survivorLoss: 0.3, budgetUsd: 30 }));
    expect(r).toMatchObject({ sStar: 100, lossesAdjusted: true });
    expect(r.elAtSStar).toBeCloseTo(30, 9);
    expect(r.tailAtSStar).toBeCloseTo(30, 9);
    expect(sizePosition(input()).lossesAdjusted).toBe(false);
  });

  it("sizeFromPrediction: null without LGD_p90 (M0 rates), else EL(S*) and Tail(S*)", () => {
    const market = { reserveT0Usd: 1_000_000, budgetUsd: 50, ...noSlip };
    expect(sizeFromPrediction({ p: 0.5, lgd: 0.9, lgdP90: null, survivorLoss: 0.1 }, market)).toBeNull();
    // Same as the no-slippage case above: S* = $100, EL = $50, Tail = $98.
    const r = sizeFromPrediction({ p: 0.5, lgd: 0.9, lgdP90: 0.98, survivorLoss: 0.1 }, market);
    expect(r?.sStar).toBe(100);
    expect(r?.elAtSStar).toBeCloseTo(50, 9);
    expect(r?.tailAtSStar).toBeCloseTo(98, 9);
  });

  it("rejects bad inputs", () => {
    expect(() => maxPositionSize(input({ p: 1.1 }))).toThrow(SizingError);
    expect(() => maxPositionSize(input({ lgd: Number.NaN }))).toThrow(SizingError);
    expect(() => maxPositionSize(input({ budgetUsd: -1 }))).toThrow(SizingError);
    expect(() => maxPositionSize(input({ reserveT0Usd: 0, ...noSlip }))).toThrow(SizingError);
  });
});

describe("sizing (properties)", () => {
  const prob = fc.double({ min: 0, max: 1, noNaN: true });
  const reserve = fc.double({ min: 25_000, max: 1e8, noNaN: true });
  const budget = fc.double({ min: 0, max: 50_000, noNaN: true });
  const size = fc.double({ min: 0, max: 25_000, noNaN: true });
  const fee = fc.double({ min: 0, max: 0.02, noNaN: true });
  const ls = fc.double({ min: -1, max: 1, noNaN: true });
  const sorted = (a: number, b: number): [number, number] => (a <= b ? [a, b] : [b, a]);
  const mk = (p: number, lgd: number, l: number, r: number, f: number, b: number, p90 = 0.5): SizingInput => ({
    p,
    lgd,
    lgdP90: p90,
    survivorLoss: l,
    reserveT0Usd: r,
    budgetUsd: b,
    ...constantProductSlippage(r, f),
  });

  it("EL is non-decreasing in p, LGD and S for any LGD, LGD_p90 and Ls", () => {
    fc.assert(
      fc.property(prob, prob, prob, prob, ls, reserve, fee, size, size, (a, b, lgd, p90, l, r, f, s1, s2) => {
        const [lo, hi] = sorted(a, b);
        const [sa, sb] = sorted(s1, s2);
        const x = mk(lo, lgd, l, r, f, 0, p90);
        expect(expectedLoss({ ...x, p: hi }, sa)).toBeGreaterThanOrEqual(expectedLoss(x, sa) - 1e-9);
        expect(expectedLoss({ ...x, lgd: Math.min(1, lgd + 0.1) }, sa)).toBeGreaterThanOrEqual(
          expectedLoss(x, sa) - 1e-9,
        );
        expect(expectedLoss(x, sb)).toBeGreaterThanOrEqual(expectedLoss(x, sa) - 1e-9);
      }),
    );
  });

  it("Tail ≥ EL for any LGD, LGD_p90 and Ls", () => {
    fc.assert(
      fc.property(prob, prob, prob, ls, reserve, fee, size, (p, lgd, p90, l, r, f, s) => {
        const x = mk(p, lgd, l, r, f, 0, p90);
        expect(tailLoss(x, s)).toBeGreaterThanOrEqual(expectedLoss(x, s) - 1e-9);
      }),
    );
  });

  it("S* ∈ {0} ∪ [S_min, S_cap], EL(S*) ≤ B", () => {
    fc.assert(
      fc.property(prob, prob, ls, reserve, fee, budget, (p, lgd, l, r, f, b) => {
        const x = mk(p, lgd, l, r, f, b);
        const s = maxPositionSize(x);
        expect(s).toBeLessThanOrEqual(sizeCap(r));
        expect(s === 0 || s >= S_MIN_USD).toBe(true);
        expect(expectedLoss(x, s)).toBeLessThanOrEqual(b + 1e-9);
      }),
    );
  });

  it("S* is non-decreasing in B and non-increasing in p", () => {
    fc.assert(
      fc.property(prob, prob, prob, ls, reserve, fee, budget, budget, (a, b, lgd, l, r, f, b1, b2) => {
        const [blo, bhi] = sorted(b1, b2);
        const [plo, phi] = sorted(a, b);
        expect(maxPositionSize(mk(plo, lgd, l, r, f, bhi))).toBeGreaterThanOrEqual(
          maxPositionSize(mk(plo, lgd, l, r, f, blo)),
        );
        expect(maxPositionSize(mk(phi, lgd, l, r, f, blo))).toBeLessThanOrEqual(
          maxPositionSize(mk(plo, lgd, l, r, f, blo)),
        );
      }),
    );
  });

  it("S* is non-decreasing in reserve", () => {
    fc.assert(
      fc.property(prob, prob, ls, reserve, reserve, fee, budget, (p, lgd, l, r1, r2, f, b) => {
        const [rlo, rhi] = sorted(r1, r2);
        // Different caps change the bisection path; allow one cent of rounding.
        expect(maxPositionSize(mk(p, lgd, l, rhi, f, b))).toBeGreaterThanOrEqual(
          maxPositionSize(mk(p, lgd, l, rlo, f, b)) - 0.01,
        );
      }),
    );
  });

  it("S* = 0 whenever S_min · (p·LGD) > B", () => {
    fc.assert(
      fc.property(prob, prob, ls, reserve, fee, fc.double({ min: 0, max: 1, noNaN: true }), (p, lgd, l, r, f, b) => {
        fc.pre(S_MIN_USD * p * lgd > b);
        expect(maxPositionSize(mk(p, lgd, l, r, f, b))).toBe(0);
      }),
    );
  });
});
