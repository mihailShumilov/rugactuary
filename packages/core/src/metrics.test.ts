import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  equalMassBins,
  expectedCalibrationError,
  isIncomplete,
  logLoss,
  MIN_SAMPLE,
  mulberry32,
  poolBootstrap,
  reliabilityBins,
  rocAuc,
  type ScoredRow,
  sampleState,
} from "./metrics";

const row = (i: number, p: number, y: 0 | 1, pool = `pool${i}`): ScoredRow => ({ id: `id${i}`, pool, p, y });

const rowsArb = fc
  .array(fc.tuple(fc.double({ min: 0, max: 1, noNaN: true }), fc.boolean(), fc.integer({ min: 0, max: 30 })), {
    minLength: 1,
    maxLength: 120,
  })
  .map((xs) => xs.map(([p, y, pool], i) => row(i, p, y ? 1 : 0, `pool${pool}`)));

describe("sampleState / isIncomplete (protocol P1 §7–§8)", () => {
  it("needs every threshold", () => {
    const ok = { rows: MIN_SAMPLE.rows, pools: MIN_SAMPLE.pools, deaths: 20, survivals: 20 };
    expect(sampleState(ok)).toBe("ok");
    expect(sampleState({ ...ok, rows: 199 })).toBe("insufficient_sample");
    expect(sampleState({ ...ok, pools: 99 })).toBe("insufficient_sample");
    expect(sampleState({ ...ok, deaths: 19 })).toBe("insufficient_sample");
    expect(sampleState({ ...ok, survivals: 19 })).toBe("insufficient_sample");
    expect(sampleState({ rows: 0, pools: 0, deaths: 0, survivals: 0 })).toBe("no_data");
  });

  it("flags more than 5% unresolvable", () => {
    expect(isIncomplete({ resolved: 95, unresolvable: 5 })).toBe(false);
    expect(isIncomplete({ resolved: 94, unresolvable: 6 })).toBe(true);
    expect(isIncomplete({ resolved: 0, unresolvable: 0 })).toBe(false);
  });
});

describe("logLoss", () => {
  it("matches the definition and clips", () => {
    expect(logLoss([{ p: 0.5, y: 1 }])).toBeCloseTo(Math.LN2, 12);
    expect(logLoss([{ p: 0, y: 1 }])).toBeCloseTo(-Math.log(1e-6), 9);
    expect(logLoss([])).toBeNaN();
  });
});

describe("rocAuc", () => {
  it("is 1 for a perfect ranking, 0.5 for all ties, NaN without both classes", () => {
    expect(rocAuc([row(0, 0.1, 0), row(1, 0.9, 1)])).toBe(1);
    expect(rocAuc([row(0, 0.9, 0), row(1, 0.1, 1)])).toBe(0);
    expect(rocAuc([row(0, 0.5, 0), row(1, 0.5, 1), row(2, 0.5, 0)])).toBe(0.5);
    expect(rocAuc([row(0, 0.5, 1)])).toBeNaN();
  });

  it("equals the pairwise Mann–Whitney count with ties as 0.5", () => {
    fc.assert(
      fc.property(rowsArb, (rows) => {
        const pos = rows.filter((r) => r.y === 1);
        const neg = rows.filter((r) => r.y === 0);
        if (pos.length === 0 || neg.length === 0) return Number.isNaN(rocAuc(rows));
        let s = 0;
        for (const a of pos) for (const b of neg) s += a.p > b.p ? 1 : a.p === b.p ? 0.5 : 0;
        return Math.abs(rocAuc(rows) - s / (pos.length * neg.length)) < 1e-12;
      }),
    );
  });
});

describe("equalMassBins", () => {
  it("covers every row once, sizes differ by at most 1, sorted by p then id", () => {
    fc.assert(
      fc.property(rowsArb, (rows) => {
        const bins = equalMassBins(rows);
        const sizes = bins.map((b) => b.length);
        const flat = bins.flat();
        const sortedOk = flat.every((r, i) => i === 0 || (flat[i - 1] as ScoredRow).p <= r.p);
        return (
          flat.length === rows.length &&
          Math.max(...sizes) - Math.min(...sizes) <= 1 &&
          bins.length === Math.min(10, rows.length) &&
          sortedOk
        );
      }),
    );
  });

  it("breaks ties by id in UTF-8 byte order", () => {
    const rows = [row(2, 0.5, 0), row(1, 0.5, 1)];
    expect(equalMassBins(rows, 2).map((b) => b[0]?.id)).toEqual(["id1", "id2"]);
  });
});

describe("expectedCalibrationError", () => {
  it("is 0 when every bin is calibrated and |p − y| for one row", () => {
    const rows = Array.from({ length: 20 }, (_, i) => row(i, 0.5, (i % 2) as 0 | 1));
    // bins of 2 sorted by id: id0,id1 | id10,id11 | … each holds one event → mean y = 0.5
    expect(expectedCalibrationError(rows)).toBeCloseTo(0, 12);
    expect(expectedCalibrationError([row(0, 0.2, 1)])).toBeCloseTo(0.8, 12);
  });

  it("lies in [0, 1]", () => {
    fc.assert(
      fc.property(rowsArb, (rows) => {
        const e = expectedCalibrationError(rows);
        return e >= 0 && e <= 1;
      }),
    );
  });
});

describe("poolBootstrap / reliabilityBins", () => {
  it("is deterministic for a seed and brackets the statistic range", () => {
    fc.assert(
      fc.property(rowsArb, (rows) => {
        const stat = (rs: readonly ScoredRow[]) => rs.reduce((a, r) => a + r.y, 0) / rs.length;
        const a = poolBootstrap(rows, stat, { resamples: 50 });
        const b = poolBootstrap(rows, stat, { resamples: 50 });
        return a.lo === b.lo && a.hi === b.hi && a.lo <= a.hi && a.lo >= 0 && a.hi <= 1;
      }),
      { numRuns: 30 },
    );
  });

  it("resamples whole pools: one pool means a zero-width interval", () => {
    const rows = [row(0, 0.3, 1, "p"), row(1, 0.4, 0, "p")];
    expect(poolBootstrap(rows, (rs) => rs.length)).toEqual({ lo: 2, hi: 2 });
  });

  it("returns one bin per equal-mass group with its interval", () => {
    const rand = mulberry32(1);
    const rows = Array.from({ length: 100 }, (_, i) => {
      const p = rand();
      return row(i, p, rand() < p ? 1 : 0);
    });
    const bins = reliabilityBins(rows, { resamples: 100 });
    expect(bins).toHaveLength(10);
    for (const b of bins) {
      expect(b.n).toBe(10);
      expect(b.lo).toBeLessThanOrEqual(b.mean_y + 1e-12);
      expect(b.hi).toBeGreaterThanOrEqual(b.mean_y - 1e-12);
    }
  });
});
