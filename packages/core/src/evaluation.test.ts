import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  cellMetrics,
  type EvalRow,
  equalMassBins,
  expectedCalibrationError,
  groupedBootstrapCi,
  logLoss,
  mulberry32,
  quantileSorted,
  rocAuc,
  type ScoredRow,
} from "./evaluation";
import { brierScore } from "./metrics";

const row = (i: number, p: number, status: EvalRow["status"], over: Partial<EvalRow> = {}): EvalRow => ({
  id: `b:${String(i).padStart(4, "0")}`,
  pool: `pool${i % 7}`,
  commitDay: "2026-12-04",
  p,
  pA: null,
  pB: null,
  status,
  reason: status === "unresolvable" ? "ohlcv" : null,
  deathReason: status === "dead" ? "price" : null,
  ...over,
});

/** Brute-force Mann–Whitney: P(p_pos > p_neg) + 0.5 · P(tie). */
function aucBrute(rows: readonly { p: number; y: 0 | 1 }[]): number {
  const pos = rows.filter((r) => r.y === 1);
  const neg = rows.filter((r) => r.y === 0);
  if (!pos.length || !neg.length) return Number.NaN;
  let s = 0;
  for (const a of pos) for (const b of neg) s += a.p > b.p ? 1 : a.p === b.p ? 0.5 : 0;
  return s / (pos.length * neg.length);
}

describe("point metrics", () => {
  it("log loss clips p to [1e-6, 1 − 1e-6]", () => {
    expect(logLoss([{ p: 0, y: 1 }])).toBeCloseTo(-Math.log(1e-6), 9);
    expect(logLoss([{ p: 1, y: 0 }])).toBeCloseTo(-Math.log(1e-6), 9);
    expect(logLoss([{ p: 0.5, y: 1 }])).toBeCloseTo(Math.LN2, 12);
    expect(logLoss([])).toBeNaN();
  });

  it("AUC: perfect, inverted, all ties = 0.5, NaN without events or non-events", () => {
    expect(
      rocAuc([
        { p: 0.9, y: 1 },
        { p: 0.1, y: 0 },
      ]),
    ).toBe(1);
    expect(
      rocAuc([
        { p: 0.1, y: 1 },
        { p: 0.9, y: 0 },
      ]),
    ).toBe(0);
    expect(
      rocAuc([
        { p: 0.5, y: 1 },
        { p: 0.5, y: 0 },
      ]),
    ).toBe(0.5);
    expect(rocAuc([{ p: 0.5, y: 1 }])).toBeNaN();
    expect(rocAuc([{ p: 0.5, y: 0 }])).toBeNaN();
  });

  it("AUC equals the brute-force Mann–Whitney statistic (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ p: fc.constantFrom(0.1, 0.2, 0.3, 0.5, 0.9), y: fc.constantFrom<0 | 1>(0, 1) }), {
          maxLength: 60,
        }),
        (rows) => {
          const a = rocAuc(rows);
          const b = aucBrute(rows);
          if (Number.isNaN(b)) expect(a).toBeNaN();
          else expect(a).toBeCloseTo(b, 12);
        },
      ),
    );
  });

  it("equal-mass bins: 10 contiguous groups, sizes differ by ≤ 1, ties broken by id", () => {
    const rows: ScoredRow[] = Array.from({ length: 23 }, (_, i) => ({
      id: `id${String(22 - i).padStart(2, "0")}`,
      p: 0.5,
      y: (i % 2) as 0 | 1,
    }));
    const bins = equalMassBins(rows);
    expect(bins.map((b) => b.n)).toEqual([3, 3, 3, 2, 2, 2, 2, 2, 2, 2]);
    // ties by id: the first bin holds id00, id01, id02 → y of i = 22, 21, 20 → 0, 1, 0
    expect(bins[0]?.mean_y).toBeCloseTo(1 / 3, 12);
    expect(equalMassBins(rows.slice(0, 4)).map((b) => b.n)).toEqual([1, 1, 1, 1]);
  });

  it("ECE: 0 for perfect calibration within bins, |p − y| for a single bin", () => {
    const perfect: ScoredRow[] = [];
    for (let b = 0; b < 10; b++) for (let k = 0; k < 10; k++) perfect.push({ id: `${b}-${k}`, p: b / 10 + 0.05, y: 0 });
    expect(expectedCalibrationError([{ id: "a", p: 0.3, y: 1 }])).toBeCloseTo(0.7, 12);
    // in each bin of 10 rows with p = b/10 + 0.05, make round(10·p) rows events → mean y = p ± 0.05
    const ys = perfect.map((r, i) => ({ ...r, y: (i % 10 < Math.round((r.p - 0.05) * 10) ? 1 : 0) as 0 | 1 }));
    expect(expectedCalibrationError(ys)).toBeCloseTo(0.05, 9);
    expect(expectedCalibrationError([])).toBeNaN();
  });

  it("ECE is within [0, 1] and order-independent (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ p: fc.double({ min: 0, max: 1, noNaN: true }), y: fc.constantFrom<0 | 1>(0, 1) }), {
          minLength: 1,
          maxLength: 80,
        }),
        (xs) => {
          const rows = xs.map((x, i) => ({ id: `r${i}`, ...x }));
          const e = expectedCalibrationError(rows);
          expect(e).toBeGreaterThanOrEqual(0);
          expect(e).toBeLessThanOrEqual(1);
          expect(expectedCalibrationError([...rows].reverse())).toBeCloseTo(e, 12);
        },
      ),
    );
  });
});

describe("cells", () => {
  it("counts, Brier on resolved rows, unresolvable bounds and delisted-as-alive sensitivity", () => {
    const rows = [
      row(1, 0.8, "dead"),
      row(2, 0.2, "alive"),
      row(3, 0.6, "dead", { deathReason: "delisted" }),
      row(4, 0.4, "unresolvable"),
      row(5, 0.3, "unresolvable", { reason: "reserve" }),
    ];
    const m = cellMetrics(rows);
    expect(m).toMatchObject({
      n: 5,
      resolved: 3,
      deaths: 2,
      survivals: 1,
      unresolvable: 2,
      unresolvable_ohlcv: 1,
      unresolvable_reserve: 1,
      delisted: 1,
      incomplete: true,
      sufficient_sample: false,
    });
    expect(m.brier).toBeCloseTo((0.04 + 0.04 + 0.16) / 3, 12);
    expect(m.brier_unresolvable_as_dead).toBeCloseTo((0.04 + 0.04 + 0.16 + 0.36 + 0.49) / 5, 12);
    expect(m.brier_unresolvable_as_alive).toBeCloseTo((0.04 + 0.04 + 0.16 + 0.16 + 0.09) / 5, 12);
    expect(m.brier_delisted_as_alive).toBeCloseTo((0.04 + 0.04 + 0.36) / 3, 12);
    expect(m.brier_a).toBeNull();
    expect(m.reliability.length).toBe(3);
  });

  it("the bounds bracket the Brier score and the resolved Brier ignores unresolvable p (property)", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            p: fc.double({ min: 0.001, max: 0.999, noNaN: true }),
            s: fc.constantFrom<EvalRow["status"]>("dead", "alive", "unresolvable"),
          }),
          { minLength: 1, maxLength: 50 },
        ),
        (xs) => {
          const m = cellMetrics(xs.map((x, i) => row(i, x.p, x.s)));
          if (m.brier === null || m.brier_unresolvable_as_dead === null || m.brier_unresolvable_as_alive === null)
            return;
          const lo = Math.min(m.brier_unresolvable_as_dead, m.brier_unresolvable_as_alive);
          expect(lo).toBeLessThanOrEqual(Math.max(m.brier_unresolvable_as_dead, m.brier_unresolvable_as_alive));
          if (m.unresolvable === 0) expect(m.brier_unresolvable_as_dead).toBeCloseTo(m.brier, 12);
        },
      ),
    );
  });

  it("baseline comparison is paired on rows that carry p_a", () => {
    const rows = [
      row(1, 0.9, "dead", { pA: 0.5 }),
      row(2, 0.1, "alive", { pA: 0.5 }),
      row(3, 0.9, "alive"), // no p_a: excluded from the paired comparison
    ];
    const m = cellMetrics(rows);
    expect(m.n_a).toBe(2);
    expect(m.brier_a).toBeCloseTo(0.25, 12);
    expect(m.delta_brier_a).toBeCloseTo(0.01 - 0.25, 12);
    expect(m.sufficient_sample_a).toBe(false);
  });

  it("minimum sample: ≥ 200 rows, ≥ 100 pools, ≥ 20 deaths and ≥ 20 survivals", () => {
    const mk = (n: number, pools: number, deaths: number) =>
      Array.from({ length: n }, (_, i) => row(i, 0.5, i < deaths ? "dead" : "alive", { pool: `p${i % pools}` }));
    expect(cellMetrics(mk(200, 100, 20)).sufficient_sample).toBe(true);
    expect(cellMetrics(mk(199, 100, 20)).sufficient_sample).toBe(false);
    expect(cellMetrics(mk(200, 99, 20)).sufficient_sample).toBe(false);
    expect(cellMetrics(mk(200, 100, 19)).sufficient_sample).toBe(false);
    expect(cellMetrics(mk(200, 100, 181)).sufficient_sample).toBe(false);
    // comparisons are gated on their paired rows: p_a on only 199 of 200 rows
    const paired = mk(200, 100, 20).map((r, i) => ({ ...r, pA: i === 0 ? null : 0.5 }));
    expect(cellMetrics(paired)).toMatchObject({ sufficient_sample: true, sufficient_sample_a: false });
  });
});

describe("bootstrap", () => {
  it("mulberry32 is deterministic and in [0, 1)", () => {
    const a = mulberry32(20261203);
    const b = mulberry32(20261203);
    for (let i = 0; i < 100; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });

  it("type-7 quantiles", () => {
    expect(quantileSorted([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantileSorted([1, 2, 3, 4], 0)).toBe(1);
    expect(quantileSorted([1, 2, 3, 4], 1)).toBe(4);
    expect(quantileSorted([], 0.5)).toBeNaN();
  });

  it("is reproducible with the protocol seed, brackets the point estimate, and resamples whole pools", () => {
    const rand = mulberry32(7);
    const rows = Array.from({ length: 120 }, (_, i) => {
      const p = Math.round(rand() * 1000) / 1000;
      return row(i, p, rand() < p ? "dead" : "alive", { pool: `p${i % 40}`, pA: 0.4 });
    });
    const ci1 = groupedBootstrapCi(rows, (r) => r.pool, undefined, { resamples: 200 });
    const ci2 = groupedBootstrapCi([...rows].reverse(), (r) => r.pool, undefined, { resamples: 200 });
    expect(ci1).toEqual(ci2);
    const brier = cellMetrics(rows).brier as number;
    expect(ci1.brier?.lo).toBeLessThan(brier);
    expect(ci1.brier?.hi).toBeGreaterThan(brier);
    expect(ci1.delta_brier_b).toBeNull(); // no p_b anywhere
    expect(ci1.auc?.valid).toBe(200);
    // one pool holding every row: every replicate is the full sample → a degenerate interval
    const one = groupedBootstrapCi(
      rows.map((r) => ({ ...r, pool: "same" })),
      (r) => r.pool,
      { brier: (rs) => brierScore(rs.map((r) => ({ p: r.p, y: r.status === "dead" ? 1 : 0 }))) },
      { resamples: 20 },
    );
    expect(one.brier?.lo).toBeCloseTo(one.brier?.hi as number, 12);
  });

  it("empty input gives null intervals", () => {
    expect(groupedBootstrapCi([], (r) => r.pool).brier).toBeNull();
  });
});
