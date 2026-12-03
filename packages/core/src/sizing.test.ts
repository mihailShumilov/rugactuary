import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  constantProductSlippage,
  effectiveLosses,
  expectedLoss,
  isEstimateStale,
  MAX_ESTIMATE_AGE_S,
  maxPositionSize,
  S_MIN_USD,
  SizingError,
  type SizingInput,
  sizeCap,
  sizeFromPrediction,
  sizePosition,
  tailLoss,
} from "./sizing";

/** A tail limit no position reaches (S ≤ $25k): isolates the EL limit. */
const NO_T = 1e9;
const noSlip = { slipIn: () => 0, slipOut: () => 0, slipOutDead: () => 0 };

function input(over: Partial<SizingInput> = {}): SizingInput {
  const reserveT0Usd = over.reserveT0Usd ?? 100_000;
  return {
    p: 0.5,
    lgd: 0.9,
    lgdP90: 0.98,
    survivorLoss: 0.1,
    reserveT0Usd,
    // EL-only by default (T out of reach), so the hand-computed EL cases below keep their numbers.
    tailLimitUsd: NO_T,
    elLimitUsd: 50,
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
    const r = sizePosition(input({ ...noSlip, survivorLoss: -0.4, elLimitUsd: 45 }));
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
    const x = input({ elLimitUsd: 300 });
    const r = sizePosition(x);
    expect(r.sStar).toBeGreaterThan(0);
    expect(r.sStar).toBeLessThan(r.sCap);
    expect(expectedLoss(x, r.sStar)).toBeLessThanOrEqual(300);
    expect(expectedLoss(x, r.sStar + 0.01)).toBeGreaterThan(300);
  });

  it("S* = S_cap when the cap is affordable", () => {
    // reserve $100,000 → cap $2,000; EL(2,000) = 2,000·(0.5 + 2/52 + 2/9.5) ≈ $1,498 ≤ $10,000.
    expect(maxPositionSize(input({ elLimitUsd: 10_000 }))).toBe(2_000);
  });

  it("S* = 0 when even S_min breaks the EL limit", () => {
    // EL(S_min = $1) ≈ 0.5 > B = $0.4.
    expect(maxPositionSize(input({ elLimitUsd: 0.4 }))).toBe(0);
    expect(maxPositionSize(input({ elLimitUsd: 0 }))).toBe(0);
    expect(sizePosition(input({ elLimitUsd: 0 })).elAtSStar).toBe(0);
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
    const r = sizePosition(input({ ...noSlip, lgd: 0.2, lgdP90: 0.25, survivorLoss: 0.3, elLimitUsd: 30 }));
    expect(r).toMatchObject({ sStar: 100, lossesAdjusted: true });
    expect(r.elAtSStar).toBeCloseTo(30, 9);
    expect(r.tailAtSStar).toBeCloseTo(30, 9);
    expect(sizePosition(input()).lossesAdjusted).toBe(false);
  });

  it("sizeFromPrediction: null without LGD_p90 (M0 rates), else EL(S*) and Tail(S*)", () => {
    const market = { reserveT0Usd: 1_000_000, tailLimitUsd: NO_T, elLimitUsd: 50, ...noSlip };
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
    expect(() => maxPositionSize(input({ elLimitUsd: -1 }))).toThrow(SizingError);
    expect(() => maxPositionSize(input({ tailLimitUsd: -1 }))).toThrow(SizingError);
    expect(() => maxPositionSize(input({ tailLimitUsd: Number.NaN }))).toThrow(SizingError);
    expect(() => maxPositionSize(input({ reserveT0Usd: 0, ...noSlip }))).toThrow(SizingError);
  });
});

describe("sizing: the tail limit T (ADR 005 rev. 2)", () => {
  // LGD 0.5 and Ls 0.5 keep LGD_p90 = 0.75 unadjusted (p90_eff = max(LGD_p90, LGD_eff)); EL rate = 0.5 at any p.
  const T30 = { reserveT0Usd: 1_000_000, tailLimitUsd: 30, lgd: 0.5, lgdP90: 0.75, survivorLoss: 0.5 } as const;

  it("S ≤ T is a hard limit: S* = T even when a p90 death would allow more (binding = tail)", () => {
    // Tail alone would allow $30 / 0.75 = $40, but a position can lose all of itself: S* = T = $30.
    // Tail(30) = 30·0.75 = $22.50, EL(30) = 30·0.5 = $15 (shown, not limited).
    const r = sizePosition(input({ ...noSlip, ...T30, elLimitUsd: null }));
    expect(r.sStar).toBe(30);
    expect(r.tailAtSStar).toBeCloseTo(22.5, 9);
    expect(r.elAtSStar).toBeCloseTo(15, 9);
    expect(r).toMatchObject({ binding: "tail", tailLimitUsd: 30, elLimitUsd: null });
  });

  it("with B set, the tighter limit binds", () => {
    // T-only S* = $30 (above). B = $10 → S* = $10 / 0.5 = $20, binding = el; B = $25 → T still binds.
    const x = { ...noSlip, ...T30 };
    // Bisection lands within a cent below the exact boundary.
    const el = sizePosition(input({ ...x, elLimitUsd: 10 }));
    expect(el.binding).toBe("el");
    expect(el.sStar).toBeLessThanOrEqual(20);
    expect(el.sStar).toBeGreaterThanOrEqual(19.99);
    const t = sizePosition(input({ ...x, elLimitUsd: 25 }));
    expect(t.binding).toBe("tail");
    expect(t.sStar).toBeLessThanOrEqual(30);
    expect(t.sStar).toBeGreaterThanOrEqual(29.99);
  });

  it("S* = S_cap with binding = cap when both limits are loose", () => {
    expect(sizePosition(input({ tailLimitUsd: 1e6, elLimitUsd: null }))).toMatchObject({
      sStar: 2_000,
      binding: "cap",
    });
  });

  it("p barely moves S* under the tail rule: with B unset, S* does not depend on p", () => {
    // Example of the review: T $50, LGD 0.85, LGD_p90 0.97, Ls 0.15, reserve $40k, fee 0.25%.
    const r = 40_000;
    const at = (p: number) =>
      sizePosition({
        p,
        lgd: 0.85,
        lgdP90: 0.97,
        survivorLoss: 0.15,
        reserveT0Usd: r,
        tailLimitUsd: 50,
        elLimitUsd: null,
        ...constantProductSlippage(r, 0.0025),
      });
    const a = at(0.1);
    const b = at(0.44);
    expect(a.sStar).toBe(b.sStar);
    // S ≤ T: $50, not the $51.53 the p90 tail alone would allow. Tail(50) ≈ $48.51, EL(50) ≈ $23.16.
    expect(b.sStar).toBe(50);
    expect(b.tailAtSStar).toBeLessThanOrEqual(50);
    expect(b.elAtSStar).toBeGreaterThan(a.elAtSStar);
  });

  it("sizeFromPrediction carries both limits through", () => {
    const market = { reserveT0Usd: 1_000_000, tailLimitUsd: 30, elLimitUsd: 10, ...noSlip };
    const r = sizeFromPrediction({ p: 0.5, lgd: 0.5, lgdP90: 0.75, survivorLoss: 0.5 }, market);
    expect(r).toMatchObject({ binding: "el", tailLimitUsd: 30, elLimitUsd: 10 });
    expect(r?.sStar).toBeGreaterThanOrEqual(19.99);
  });
});

describe("isEstimateStale", () => {
  it("is stale only past MAX_ESTIMATE_AGE_S = 6 h", () => {
    expect(MAX_ESTIMATE_AGE_S).toBe(21_600);
    expect(isEstimateStale(1_000, 1_000 + 21_600)).toBe(false);
    expect(isEstimateStale(1_000, 1_000 + 21_601)).toBe(true);
  });
});

describe("sizing (properties)", () => {
  const prob = fc.double({ min: 0, max: 1, noNaN: true });
  const reserve = fc.double({ min: 25_000, max: 1e8, noNaN: true });
  const budget = fc.double({ min: 0, max: 50_000, noNaN: true });
  const optBudget = fc.option(budget, { nil: null });
  const size = fc.double({ min: 0, max: 25_000, noNaN: true });
  const fee = fc.double({ min: 0, max: 0.02, noNaN: true });
  const ls = fc.double({ min: -1, max: 1, noNaN: true });
  const sorted = (a: number, b: number): [number, number] => (a <= b ? [a, b] : [b, a]);
  const mk = (
    p: number,
    lgd: number,
    l: number,
    r: number,
    f: number,
    t: number,
    b: number | null,
    p90 = 0.5,
  ): SizingInput => ({
    p,
    lgd,
    lgdP90: p90,
    survivorLoss: l,
    reserveT0Usd: r,
    tailLimitUsd: t,
    elLimitUsd: b,
    ...constantProductSlippage(r, f),
  });

  it("EL and Tail are non-decreasing in S; EL in p and LGD, for any LGD, LGD_p90 and Ls", () => {
    fc.assert(
      fc.property(prob, prob, prob, prob, ls, reserve, fee, size, size, (a, b, lgd, p90, l, r, f, s1, s2) => {
        const [lo, hi] = sorted(a, b);
        const [sa, sb] = sorted(s1, s2);
        const x = mk(lo, lgd, l, r, f, 0, null, p90);
        expect(expectedLoss({ ...x, p: hi }, sa)).toBeGreaterThanOrEqual(expectedLoss(x, sa) - 1e-9);
        expect(expectedLoss({ ...x, lgd: Math.min(1, lgd + 0.1) }, sa)).toBeGreaterThanOrEqual(
          expectedLoss(x, sa) - 1e-9,
        );
        expect(expectedLoss(x, sb)).toBeGreaterThanOrEqual(expectedLoss(x, sa) - 1e-9);
        expect(tailLoss(x, sb)).toBeGreaterThanOrEqual(tailLoss(x, sa) - 1e-9);
      }),
    );
  });

  it("Tail ≥ EL for any LGD, LGD_p90 and Ls", () => {
    fc.assert(
      fc.property(prob, prob, prob, ls, reserve, fee, size, (p, lgd, p90, l, r, f, s) => {
        const x = mk(p, lgd, l, r, f, 0, null, p90);
        expect(tailLoss(x, s)).toBeGreaterThanOrEqual(expectedLoss(x, s) - 1e-9);
      }),
    );
  });

  it("S* ∈ {0} ∪ [S_min, S_cap], S* ≤ T, Tail(S*) ≤ T, EL(S*) ≤ B when set, and S* is maximal to the cent", () => {
    fc.assert(
      fc.property(prob, prob, prob, ls, reserve, fee, budget, optBudget, (p, lgd, p90, l, r, f, t, b) => {
        const x = mk(p, lgd, l, r, f, t, b, p90);
        const res = sizePosition(x);
        const s = res.sStar;
        expect(s).toBeLessThanOrEqual(sizeCap(r));
        expect(s === 0 || s >= S_MIN_USD).toBe(true);
        expect(s).toBeLessThanOrEqual(t);
        expect(tailLoss(x, s)).toBeLessThanOrEqual(t + 1e-9);
        if (b !== null) expect(expectedLoss(x, s)).toBeLessThanOrEqual(b + 1e-9);
        // One more cent breaks the limit named by `binding` (or the cap).
        if (s > 0 && res.binding === "tail") expect(s + 0.02 > t || tailLoss(x, s + 0.02) > t).toBe(true);
        if (s > 0 && res.binding === "el" && b !== null) expect(expectedLoss(x, s + 0.02)).toBeGreaterThan(b);
        if (res.binding === "cap" && sizeCap(r) >= S_MIN_USD) expect(s).toBeGreaterThan(sizeCap(r) - 0.01);
      }),
    );
  });

  it("S* with both limits ≤ S* with either one alone", () => {
    fc.assert(
      fc.property(prob, prob, ls, reserve, fee, budget, budget, (p, lgd, l, r, f, t, b) => {
        const both = maxPositionSize(mk(p, lgd, l, r, f, t, b));
        expect(both).toBeLessThanOrEqual(maxPositionSize(mk(p, lgd, l, r, f, t, null)));
        expect(both).toBeLessThanOrEqual(maxPositionSize(mk(p, lgd, l, r, f, 1e12, b)));
      }),
    );
  });

  it("S* is non-decreasing in T and B and non-increasing in p", () => {
    fc.assert(
      fc.property(prob, prob, prob, ls, reserve, fee, budget, budget, optBudget, (a, c, lgd, l, r, f, v1, v2, b) => {
        const [vlo, vhi] = sorted(v1, v2);
        const [plo, phi] = sorted(a, c);
        const s = (x: SizingInput) => maxPositionSize(x);
        // T up (any B), B up (any T), unset B ≥ any B.
        expect(s(mk(plo, lgd, l, r, f, vhi, b))).toBeGreaterThanOrEqual(s(mk(plo, lgd, l, r, f, vlo, b)));
        expect(s(mk(plo, lgd, l, r, f, vlo, vhi))).toBeGreaterThanOrEqual(s(mk(plo, lgd, l, r, f, vlo, vlo)));
        expect(s(mk(plo, lgd, l, r, f, vlo, null))).toBeGreaterThanOrEqual(s(mk(plo, lgd, l, r, f, vlo, vhi)));
        // p up never raises S*; with B unset p does not move it at all (Tail does not depend on p).
        expect(s(mk(phi, lgd, l, r, f, vhi, b))).toBeLessThanOrEqual(s(mk(plo, lgd, l, r, f, vhi, b)));
        expect(s(mk(phi, lgd, l, r, f, vhi, null))).toBe(s(mk(plo, lgd, l, r, f, vhi, null)));
      }),
    );
  });

  it("S* is non-decreasing in reserve", () => {
    fc.assert(
      fc.property(prob, prob, ls, reserve, reserve, fee, budget, optBudget, (p, lgd, l, r1, r2, f, t, b) => {
        const [rlo, rhi] = sorted(r1, r2);
        // Different caps change the bisection path; allow one cent of rounding.
        expect(maxPositionSize(mk(p, lgd, l, rhi, f, t, b))).toBeGreaterThanOrEqual(
          maxPositionSize(mk(p, lgd, l, rlo, f, t, b)) - 0.01,
        );
      }),
    );
  });

  it("S* = 0 whenever S_min · (p·LGD) > B, or S_min · LGD_p90 > T", () => {
    const small = fc.double({ min: 0, max: 1, noNaN: true });
    fc.assert(
      fc.property(prob, prob, ls, reserve, fee, small, (p, lgd, l, r, f, b) => {
        fc.pre(S_MIN_USD * p * lgd > b);
        expect(maxPositionSize(mk(p, lgd, l, r, f, 1e12, b))).toBe(0);
      }),
    );
    fc.assert(
      fc.property(prob, prob, ls, reserve, fee, small, (p, p90, l, r, f, t) => {
        fc.pre(S_MIN_USD * p90 > t);
        expect(maxPositionSize(mk(p, 0, l, r, f, t, null, p90))).toBe(0);
      }),
    );
  });
});
