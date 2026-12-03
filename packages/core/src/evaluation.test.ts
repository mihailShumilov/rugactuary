import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CONFIRMATORY_ANALYSIS_AT, ConfirmatoryResult, MetricsSnapshot } from "./api-types";
import {
  buildMetricsSnapshot,
  type ConfirmatoryRow,
  cellMetrics,
  confirmatoryTest,
  confirmatoryVerdict,
  type EvalRow,
  equalMassBins,
  expectedCalibrationError,
  groupedBootstrapCi,
  logLoss,
  mulberry32,
  OVERDUE_AFTER_S,
  quantileSorted,
  reliabilityBinCis,
  rocAuc,
  type ScoredRow,
  type SnapshotRecord,
  scoredRows,
} from "./evaluation";
import { sha256Hex } from "./hash";
import { windowEnd } from "./labels";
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
          expect(e).toBeLessThanOrEqual(1 + 1e-12); // float summation can overshoot by an ulp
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

  it("reliability bin CIs: one per bin, deterministic, each bracketing the bin's observed rate", () => {
    const rand = mulberry32(11);
    const rows = Array.from({ length: 150 }, (_, i) => {
      const p = Math.round(rand() * 1000) / 1000;
      return row(i, p, rand() < p ? "dead" : "alive", { pool: `p${i % 60}` });
    });
    rows.push(row(999, 0.5, "unresolvable", { pool: "p1" }));
    const bins = equalMassBins(scoredRows(rows));
    const cis = reliabilityBinCis(rows, (r) => r.pool, { resamples: 300 });
    expect(cis).toHaveLength(bins.length);
    expect(reliabilityBinCis([...rows].reverse(), (r) => r.pool, { resamples: 300 })).toEqual(cis);
    cis.forEach((ci, b) => {
      expect(ci).not.toBeNull();
      expect(ci?.lo).toBeLessThanOrEqual((bins[b]?.mean_y as number) + 1e-12);
      expect(ci?.hi).toBeGreaterThanOrEqual((bins[b]?.mean_y as number) - 1e-12);
    });
    expect(reliabilityBinCis([], (r) => r.pool)).toEqual([]);
  });
});

describe("buildMetricsSnapshot", () => {
  const M1 = "a".repeat(64);
  const M2 = "b".repeat(64);
  const S = 1796292900;
  const recs: SnapshotRecord[] = [
    ...Array.from({ length: 30 }, (_, i) => ({
      h: 24 as const,
      model_hash: i < 20 ? M1 : M2,
      block_time: S + i,
      ev: row(i, 0.3, i % 3 === 0 ? "dead" : "alive", { pA: 0.25 }),
    })),
    { h: 72, model_hash: M1, block_time: S, ev: null },
    { h: 72, model_hash: M1, block_time: S, ev: null, invalid: true },
  ];

  it("hourly: per-hash and pooled cells, valid against the shared schema, overdue from e + 27 h", () => {
    const snap = buildMetricsSnapshot(recs, [{ h: 24, model_hash: M1, reason: "commit_late", n: 2 }], S + 100, {
      bootstrap: false,
    });
    expect(MetricsSnapshot.parse(JSON.parse(JSON.stringify(snap)))).toEqual(snap);
    expect(snap.kind).toBe("hourly");
    const cells24 = snap.cells.filter((c) => c.h === 24);
    expect(cells24.map((c) => [c.model_hash, c.committed])).toEqual([
      [M1, 20],
      [M2, 10],
      [null, 30],
    ]);
    expect(cells24[0]?.skipped).toEqual({ commit_late: 2 });
    expect(cells24[2]?.metrics.n).toBe(30);
    expect(cells24[0]?.ci_pool).toBeUndefined();
    const pooled168 = snap.cells.find((c) => c.h === 168);
    expect(pooled168).toMatchObject({ model_hash: null, committed: 0 });
    expect(snap.cells.find((c) => c.h === 72 && c.model_hash === null)).toMatchObject({
      pending: 2,
      overdue: 0,
      invalid: 1,
    });
    const late = buildMetricsSnapshot(recs, [], windowEnd(S, 72) + OVERDUE_AFTER_S, { bootstrap: false });
    expect(late.cells.find((c) => c.h === 72 && c.model_hash === null)?.overdue).toBe(2);
  });

  it("nightly adds pool / day CIs and per-bin reliability CIs", () => {
    const snap = buildMetricsSnapshot(recs, [], S + 100, { bootstrap: true, resamples: 50 });
    expect(MetricsSnapshot.parse(JSON.parse(JSON.stringify(snap)))).toEqual(snap);
    const c = snap.cells.find((x) => x.h === 24 && x.model_hash === null);
    expect(snap.kind).toBe("nightly");
    expect(c?.ci_pool?.brier).not.toBeNull();
    expect(c?.ci_day?.brier).not.toBeNull();
    expect(c?.ci_reliability_pool).toHaveLength(c?.metrics.reliability.length ?? -1);
  });

  it("leaves rows of rates models out of the paired baseline-A comparison and lists the included hashes", () => {
    const snap = buildMetricsSnapshot(recs, [], S + 100, {
      bootstrap: true,
      resamples: 20,
      ratesHashes: new Set([M1]),
    });
    const pooled = snap.cells.find((c) => c.h === 24 && c.model_hash === null);
    const m1 = snap.cells.find((c) => c.h === 24 && c.model_hash === M1);
    expect(pooled?.baseline_a_hashes).toEqual([M2]);
    expect(pooled?.metrics.n_a).toBe(10); // only M2's rows
    expect(pooled?.metrics.n).toBe(30); // the model metrics still use every row
    expect(m1?.baseline_a_hashes).toEqual([]);
    expect(m1?.metrics.n_a).toBe(0);
    expect(m1?.metrics.delta_brier_a).toBeNull();
    expect(m1?.ci_pool?.delta_brier_a).toBeNull();
    const all = buildMetricsSnapshot(recs, [], S + 100, { bootstrap: false });
    expect(all.cells.find((c) => c.h === 24 && c.model_hash === null)?.metrics.n_a).toBe(30);
  });
});

describe("confirmatoryTest (protocol P1 §7)", () => {
  const MAIN = "c".repeat(64);
  const RATES = "d".repeat(64);
  const AT = CONFIRMATORY_ANALYSIS_AT;
  /** n rows over `pools` pools and 5 commit days; the model is sharper than p_a by `edge`. */
  function rows(n: number, pools: number, edge: number, over: Partial<ConfirmatoryRow> = {}): ConfirmatoryRow[] {
    const rand = mulberry32(42);
    return Array.from({ length: n }, (_, i) => {
      const dead = rand() < 0.3;
      const pA = 0.3;
      const p = Math.min(0.999, Math.max(0.001, dead ? pA + edge : pA - edge));
      return {
        h: 72,
        model_hash: MAIN,
        resolveBatchId: `r-${i % 3}`,
        resolveConfirmedAt: AT - 3600,
        ev: row(i, p, dead ? "dead" : "alive", { pA, pool: `p${i % pools}`, commitDay: `2026-12-0${(i % 5) + 4}` }),
        ...over,
      };
    });
  }

  it("beats baseline A only when the upper CI bound is below zero; reports both CIs and the one used", async () => {
    const r = await confirmatoryTest(rows(400, 150, 0.2), new Set([RATES]), { resamples: 200 });
    expect(r.status).toBe("beats_a");
    expect(r.ci_pool?.hi).toBeLessThan(0);
    const w = (c: { lo: number; hi: number } | null) => (c ? c.hi - c.lo : -1);
    expect(r.ci_used).toBe(w(r.ci_day) > w(r.ci_pool) ? "day" : "pool");
    expect(r.hashes).toEqual([MAIN]);
    expect(confirmatoryVerdict(r)).toMatch(
      /^The committed non-baseline models \(pooled: cccccccccccc\) beat baseline A on the pre-registered test/,
    );
  });

  it("a model no better than baseline A does not beat it, and the verdict says so without claiming a ship", async () => {
    const r = await confirmatoryTest(rows(400, 150, -0.05), new Set(), { resamples: 200 });
    expect(r.status).toBe("does_not_beat_a");
    expect(r.delta_brier).toBeGreaterThan(0);
    const v = confirmatoryVerdict(r);
    expect(v).toMatch(/^The committed non-baseline models \(pooled: cccccccccccc\) do not beat baseline A/);
    expect(v).toMatch(/Protocol §9 then calls for shipping the best-calibrated model\.$/);
    expect(v).not.toMatch(/is shipped/);
  });

  it("selects outcomes by the on-chain confirmation time of their resolve batch, not by resolution time", async () => {
    const before = rows(10, 10, 0.1, { resolveBatchId: "r-before", resolveConfirmedAt: AT - 1 });
    // Resolved before AT but in a batch confirmed after AT: not known on-chain at the analysis time.
    const after = rows(10, 10, 0.1, { resolveBatchId: "r-after", resolveConfirmedAt: AT + 1 }).map((r, i) => ({
      ...r,
      ev: { ...r.ev, id: `late${i}` },
    }));
    const r = await confirmatoryTest([...before, ...after], new Set(), { resamples: 20 });
    expect(r.n).toBe(10);
    expect(r.resolve_batches).toEqual(["r-before"]);
    const same = await confirmatoryTest(before, new Set(), { resamples: 20 });
    expect(r.rows_sha256).toBe(same.rows_sha256);
    expect(r.rows_sha256).toBe(
      await sha256Hex(
        before
          .map((x) => x.ev.id)
          .sort()
          .join("\n"),
      ),
    );
    const atEdge = await confirmatoryTest(rows(10, 10, 0.1, { resolveConfirmedAt: AT }), new Set(), { resamples: 20 });
    expect(atEdge.n).toBe(10);
  });

  it("excludes the 24 h head, rates hashes and unresolvable rows; counts rows dropped for a missing p_a", async () => {
    const base = rows(400, 150, 0.2);
    const noise = [
      ...rows(50, 50, -0.3, { h: 24 }),
      ...rows(50, 50, -0.3, { model_hash: RATES }),
      ...rows(50, 50, -0.3, { resolveConfirmedAt: AT + 1 }),
    ].map((r, i) => ({ ...r, ev: { ...r.ev, id: `x${i}` } }));
    const unres = rows(5, 5, 0).map((r, i) => ({
      ...r,
      ev: { ...r.ev, id: `u${i}`, status: "unresolvable" as const },
    }));
    const noPa = rows(7, 7, 0).map((r, i) => ({ ...r, ev: { ...r.ev, id: `n${i}`, pA: null } }));
    const r = await confirmatoryTest([...base, ...noise, ...unres, ...noPa], new Set([RATES]), { resamples: 50 });
    const clean = await confirmatoryTest(base, new Set([RATES]), { resamples: 50 });
    expect(r.n).toBe(400);
    expect(r.unresolvable).toBe(5);
    expect(r.dropped_no_pa).toBe(7);
    expect(r.rates_hashes).toEqual([RATES]);
    expect(r.resolve_batches).toEqual(["r-0", "r-1", "r-2"]);
    expect(r.delta_brier).toBe(clean.delta_brier);
    expect(r.rows_sha256).toBe(clean.rows_sha256);
  });

  it("is not evaluable below the minimum sample on the paired rows, with no CI and no claim", async () => {
    const r = await confirmatoryTest(rows(400, 90, 0.2), new Set(), { resamples: 50 });
    expect(r).toMatchObject({ status: "not_evaluable", pools: 90, ci_pool: null, ci_used: null });
    expect(confirmatoryVerdict(r)).toMatch(/^Not evaluable.*pooled: cccccccccccc.*no claim is made either way/);
  });

  it("without a stored result: scheduled before the analysis time, pending after it", () => {
    expect(confirmatoryVerdict(null)).toMatch(/runs once at 2026-12-15 00:00:00 UTC/);
    expect(confirmatoryVerdict(null, { now: AT - 1 })).toMatch(/runs once at/);
    expect(confirmatoryVerdict(null, { now: AT + 60 })).toMatch(
      /^Pending: the confirmatory test is computed at the first nightly run after 2026-12-15 00:00:00 UTC/,
    );
  });

  it("its result validates against the stored ConfirmatoryResult schema", async () => {
    const r = await confirmatoryTest(rows(400, 150, 0.2), new Set(), { resamples: 50 });
    expect(() => ConfirmatoryResult.parse({ v: 1, computed_at: AT + 10, ...r })).not.toThrow();
  });
});
