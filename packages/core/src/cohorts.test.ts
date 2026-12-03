import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CohortError,
  cohortKey,
  isCohortDisplayable,
  KM_HORIZON_S,
  kaplanMeier,
  kmObservationsFromHeads,
  longestResolvedHeads,
  reserveTier,
  type SurvivalObservation,
  survivalAt,
  survivalObservation,
} from "./cohorts";

const ev = (duration: number): SurvivalObservation => ({ duration, event: true });
const cens = (duration: number): SurvivalObservation => ({ duration, event: false });

describe("Kaplan–Meier (hand-computed)", () => {
  // Textbook example: durations 1d, 2c, 3d, 3d, 4c, 5d (d = death, c = censored), n = 6.
  // t=1: n=6, d=1 → Ŝ = 5/6.             Greenwood Σ = 1/(6·5) = 1/30.
  // t=3: n=4, d=2 → Ŝ = 5/6 · 2/4 = 5/12. Σ = 1/30 + 2/(4·2) = 17/60.
  // t=5: n=1, d=1 → Ŝ = 0.
  // Var Ŝ = Ŝ²·Σ: t=1 → 25/36 · 1/30 = 5/216; t=3 → 25/144 · 17/60 = 85/1728.
  // Log-log CI (Kalbfleisch & Prentice): se = √Σ / |ln Ŝ|, [Ŝ^exp(1.96·se), Ŝ^exp(−1.96·se)], evaluated from
  // those numbers: t=1 → se = 0.182574/0.182322 = 1.001385 → [0.273123, 0.974712];
  // t=3 → se = 0.532291/0.875469 = 0.608007 → [0.055992, 0.766522].
  const obs = [ev(1), cens(2), ev(3), ev(3), cens(4), ev(5)];
  const curve = kaplanMeier(obs, 10);

  it("survival and risk sets", () => {
    expect(curve.steps.map((s) => [s.t, s.nAtRisk, s.deaths])).toEqual([
      [1, 6, 1],
      [3, 4, 2],
      [5, 1, 1],
    ]);
    expect(curve.steps[0]?.survival).toBeCloseTo(5 / 6, 15);
    expect(curve.steps[1]?.survival).toBeCloseTo(5 / 12, 15);
    expect(curve.steps[2]?.survival).toBe(0);
    expect(curve).toMatchObject({ n: 6, events: 4, censored: 2 });
  });

  it("Greenwood variance", () => {
    expect(curve.steps[0]?.variance).toBeCloseTo(5 / 216, 15);
    expect(curve.steps[1]?.variance).toBeCloseTo(85 / 1728, 15);
    expect(curve.steps[2]?.variance).toBe(0);
  });

  it("log-log 95% CI", () => {
    expect(curve.steps[0]?.lower).toBeCloseTo(0.273123, 6);
    expect(curve.steps[0]?.upper).toBeCloseTo(0.974712, 6);
    expect(curve.steps[1]?.lower).toBeCloseTo(0.055992, 6);
    expect(curve.steps[1]?.upper).toBeCloseTo(0.766522, 6);
    expect([curve.steps[2]?.lower, curve.steps[2]?.upper]).toEqual([0, 0]);
  });

  it("step function lookup", () => {
    expect(survivalAt(curve, 0.5)).toBe(1);
    expect(survivalAt(curve, 1)).toBeCloseTo(5 / 6, 15);
    expect(survivalAt(curve, 4)).toBeCloseTo(5 / 12, 15);
    expect(survivalAt(curve, 99)).toBe(0);
  });

  it("deaths at t are counted before censorings at t", () => {
    // n=2: death at 1 and censoring at 1 → both at risk at t=1 → Ŝ = 1/2.
    expect(kaplanMeier([ev(1), cens(1)], 10).steps[0]).toMatchObject({ nAtRisk: 2, survival: 0.5, censored: 1 });
  });

  it("right-censors at the horizon", () => {
    // Death after the horizon is censored at the horizon; death exactly at the horizon is an event.
    const c = kaplanMeier([ev(5), ev(11), ev(10), cens(3)], 10);
    expect(c).toMatchObject({ events: 2, censored: 2 });
    expect(c.steps.map((s) => s.t)).toEqual([5, 10]);
    // t=5: n=3 (one censored at 3), d=1 → 2/3; t=10: n=2, d=1 → 1/3.
    expect(c.steps[1]?.survival).toBeCloseTo(1 / 3, 15);
  });

  it("observation from death_time − s; alive censored at min(e − s, horizon)", () => {
    // 24 h head: s = 1,000, e = 1,000 + 86,400. Alive → censored at 86,400 (not at 7 d).
    expect(survivalObservation(1_000, 87_400, null)).toEqual({ duration: 86_400, event: false });
    expect(survivalObservation(0, KM_HORIZON_S + 3_600, null)).toEqual({ duration: KM_HORIZON_S, event: false });
    expect(survivalObservation(1_000, 87_400, 4_600)).toEqual({ duration: 3_600, event: true });
    // Reserve / delisted deaths are dated at e.
    expect(survivalObservation(1_000, 87_400, 87_400)).toEqual({ duration: 86_400, event: true });
    expect(survivalObservation(0, KM_HORIZON_S + 3_600, KM_HORIZON_S + 1)).toEqual({
      duration: KM_HORIZON_S,
      event: false,
    });
    expect(() => survivalObservation(1_000, 87_400, 999)).toThrow(CohortError);
    expect(() => survivalObservation(1_000, 87_400, 87_401)).toThrow(CohortError);
    expect(() => survivalObservation(1_000, 1_000, null)).toThrow(CohortError);
  });

  it("one row per (pool, offset): the longest resolved head", () => {
    const H = 3_600;
    const rows = [
      { pool: "A", offsetH: 1 as const, h: 24, s: 0, e: 24 * H, deathTime: 24 * H }, // dead at 24 h
      { pool: "A", offsetH: 1 as const, h: 72, s: 0, e: 72 * H, deathTime: null }, // alive at 72 h (recovered)
      { pool: "A", offsetH: 6 as const, h: 24, s: 0, e: 24 * H, deathTime: 10 * H },
      { pool: "B", offsetH: 1 as const, h: 168, s: 0, e: 168 * H, deathTime: 100 * H },
      { pool: "B", offsetH: 1 as const, h: 24, s: 0, e: 24 * H, deathTime: null },
    ];
    const kept = longestResolvedHeads(rows);
    expect(kept.map((r) => `${r.pool}|${r.offsetH}|${r.h}`).sort()).toEqual(["A|1|72", "A|6|24", "B|1|168"]);
    expect(kmObservationsFromHeads(rows)).toEqual(
      expect.arrayContaining([
        { duration: 72 * H, event: false },
        { duration: 10 * H, event: true },
        { duration: 100 * H, event: true },
      ]),
    );
    expect(kmObservationsFromHeads(rows)).toHaveLength(3);
  });

  it("empty input and bad durations", () => {
    expect(kaplanMeier([])).toMatchObject({ n: 0, events: 0, steps: [] });
    expect(() => kaplanMeier([ev(-1)])).toThrow(CohortError);
  });
});

describe("Kaplan–Meier (properties)", () => {
  const horizon = 100;
  const obsArb = fc.array(fc.record({ duration: fc.integer({ min: 0, max: 150 }), event: fc.boolean() }), {
    maxLength: 80,
  });

  it("survival non-increasing, in [0, 1], CI in [0, 1] and contains the estimate", () => {
    fc.assert(
      fc.property(obsArb, (obs) => {
        const c = kaplanMeier(obs, horizon);
        let prev = 1;
        for (const s of c.steps) {
          expect(s.survival).toBeGreaterThanOrEqual(0);
          expect(s.survival).toBeLessThanOrEqual(prev + 1e-15);
          expect(s.lower).toBeGreaterThanOrEqual(0);
          expect(s.upper).toBeLessThanOrEqual(1);
          expect(s.lower).toBeLessThanOrEqual(s.survival + 1e-12);
          expect(s.upper).toBeGreaterThanOrEqual(s.survival - 1e-12);
          expect(s.t).toBeLessThanOrEqual(horizon);
          prev = s.survival;
        }
        expect(c.events + c.censored).toBe(obs.length);
      }),
    );
  });

  it("without censoring Ŝ(t) = 1 − deaths(≤ t) / n", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: horizon }), { minLength: 1, maxLength: 80 }), (ds) => {
        const c = kaplanMeier(ds.map(ev), horizon);
        for (const s of c.steps) {
          const dead = ds.filter((d) => d <= s.t).length;
          expect(s.survival).toBeCloseTo(1 - dead / ds.length, 12);
        }
      }),
    );
  });
});

describe("cohort keys", () => {
  it("reserve tiers, lower bound inclusive", () => {
    expect(reserveTier(10_000)).toBeNull();
    expect(reserveTier(24_999.99)).toBeNull();
    expect(reserveTier(25_000)).toBe("25-100k");
    expect(reserveTier(99_999)).toBe("25-100k");
    expect(reserveTier(100_000)).toBe("100k+");
  });

  it("dex × quote_kind × reserve_tier × offset_bucket", () => {
    expect(cohortKey({ dex: "pumpswap", quoteKind: "SOL", reserveUsd: 40_000, offsetH: 6 })).toBe(
      "pumpswap|SOL|25-100k|6",
    );
    expect(cohortKey({ dex: "meteora-damm-v2", quoteKind: "USDC", reserveUsd: 2e6, offsetH: 72 })).toBe(
      "meteora-damm-v2|USDC|100k+|72",
    );
    expect(cohortKey({ dex: "pumpswap", quoteKind: "SOL", reserveUsd: 500, offsetH: 1 })).toBeNull();
  });

  it("min-n display rule", () => {
    expect(isCohortDisplayable(29)).toBe(false);
    expect(isCohortDisplayable(30)).toBe(true);
  });
});
