import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  constantRateBrier,
  distinctStated,
  groupByStated,
  levelBand,
  levelVerdict,
  wilsonInterval,
} from "./calibration";

describe("wilsonInterval", () => {
  it("matches a known value (10 of 100)", () => {
    const ci = wilsonInterval(10, 100);
    expect(ci?.lo).toBeCloseTo(0.0552, 3);
    expect(ci?.hi).toBeCloseTo(0.1744, 3);
  });
  it("stays inside [0,1] and brackets the rate, for edge counts too", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5000 }), fc.double({ min: 0, max: 1, noNaN: true }), (n, f) => {
        const k = Math.round(f * n);
        const ci = wilsonInterval(k, n);
        expect(ci).not.toBeNull();
        if (!ci) return;
        expect(ci.lo).toBeGreaterThanOrEqual(0);
        expect(ci.hi).toBeLessThanOrEqual(1);
        expect(ci.lo).toBeLessThanOrEqual(k / n + 1e-12);
        expect(ci.hi).toBeGreaterThanOrEqual(k / n - 1e-12);
      }),
    );
  });
  it("narrows as n grows at a fixed rate", () => {
    const w = (n: number) => {
      const ci = wilsonInterval(n / 4, n);
      return (ci?.hi ?? 0) - (ci?.lo ?? 0);
    };
    expect(w(400)).toBeLessThan(w(40));
    expect(w(4000)).toBeLessThan(w(400));
  });
  it("is undefined for bad input", () => {
    expect(wilsonInterval(1, 0)).toBeNull();
    expect(wilsonInterval(5, 4)).toBeNull();
    expect(wilsonInterval(-1, 4)).toBeNull();
  });
});

describe("groupByStated / constantRateBrier", () => {
  const bins = [
    { n: 100, mean_p: 0.3, mean_y: 0.4 },
    { n: 100, mean_p: 0.3, mean_y: 0.2 },
    { n: 50, mean_p: 0.9, mean_y: 0.8 },
  ];
  it("merges bins with the same stated p", () => {
    const g = groupByStated(bins);
    expect(distinctStated(bins)).toBe(2);
    expect(g[0]).toMatchObject({ p: 0.3, n: 200, deaths: 60, rate: 0.3 });
    expect(g[1]).toMatchObject({ n: 50, deaths: 40, rate: 0.8 });
  });
  it("constant Brier is r(1-r) of the pooled rate", () => {
    const c = constantRateBrier(bins);
    expect(c?.n).toBe(250);
    expect(c?.rate).toBeCloseTo(0.4, 12);
    expect(c?.brier).toBeCloseTo(0.24, 12);
    expect(constantRateBrier([])).toBeNull();
  });
  it("property: the total n and deaths are preserved by grouping", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            n: fc.integer({ min: 1, max: 500 }),
            mean_p: fc.constantFrom(0.1, 0.5, 0.99),
            mean_y: fc.double({ min: 0, max: 1, noNaN: true }),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        (bs) => {
          const g = groupByStated(bs);
          expect(g.reduce((a, r) => a + r.n, 0)).toBe(bs.reduce((a, b) => a + b.n, 0));
          expect(g.reduce((a, r) => a + r.deaths, 0)).toBe(bs.reduce((a, b) => a + Math.round(b.n * b.mean_y), 0));
          for (const r of g) expect(r.lo).toBeLessThanOrEqual(r.hi);
        },
      ),
    );
  });
});

describe("levelBand", () => {
  it("is p ± 0.025 clipped to [0, 1]", () => {
    expect(levelBand(0.2)).toEqual({ lo: 0.175, hi: 0.225 });
    expect(levelBand(0.999)).toEqual({ lo: 0.974, hi: 1 });
    expect(levelBand(0.01)).toEqual({ lo: 0, hi: 0.035 });
  });
});

describe("levelVerdict", () => {
  const r = { n: 51, dead: 22, ci_lo: 0.305, ci_hi: 0.567 };
  it("says too_high, too_low or consistent against the interval", () => {
    expect(levelVerdict(r, 0.833)).toEqual({ rate: 22 / 51, verdict: "too_high" });
    expect(levelVerdict(r, 0.2).verdict).toBe("too_low");
    expect(levelVerdict(r, 0.45).verdict).toBe("consistent");
    expect(levelVerdict({ ...r, n: 0, dead: 0 }, 0.5).rate).toBe(0);
  });
});
