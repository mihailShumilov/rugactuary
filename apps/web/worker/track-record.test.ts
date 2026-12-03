import { cellMetrics, type EvalRow, type MetricsSnapshot, type MetricsSnapshotCell } from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import type { OutcomeCountRow, PredictionCountRow } from "./data/source";
import { assembleTrackRecord, publishMetrics, type TrackRecordInputs } from "./track-record";

const H = "a".repeat(64);

/** A snapshot cell computed by core's `cellMetrics` over n resolved rows spread over `pools` pools. */
function cell(n: number, pools: number, deaths: number, extra: Partial<MetricsSnapshotCell> = {}): MetricsSnapshotCell {
  const rows: EvalRow[] = Array.from({ length: n }, (_, i) => ({
    id: `b:${i}`,
    pool: `pool${i % pools}`,
    commitDay: "2026-12-04",
    p: ((i * 37) % 100) / 100,
    pA: 0.3,
    pB: null,
    status: i < deaths ? "dead" : "alive",
    reason: null,
    deathReason: i < deaths ? "price" : null,
  }));
  return {
    h: 72,
    model_hash: H,
    first_commit: 100,
    last_commit: 200,
    committed: n,
    pending: 0,
    overdue: 0,
    invalid: 1,
    skipped: {},
    metrics: cellMetrics(rows),
    ...extra,
  };
}

function inputs(o: {
  dead: number;
  alive: number;
  unresolvable?: number;
  pools: number;
  snapshotCell?: MetricsSnapshotCell;
}): TrackRecordInputs {
  const committed = o.dead + o.alive + (o.unresolvable ?? 0);
  const preds: PredictionCountRow[] = [
    { h: 72, model_hash: H, status: "committed", skip_reason: null, n: committed, first_at: 100, last_at: 200 },
    { h: 72, model_hash: H, status: "skipped", skip_reason: "commit_late", n: 3, first_at: null, last_at: null },
  ];
  const outs: OutcomeCountRow[] = [
    { h: 72, model_hash: H, status: "dead", death_reason: "delisted", n: o.dead },
    { h: 72, model_hash: H, status: "alive", death_reason: null, n: o.alive },
    { h: 72, model_hash: H, status: "unresolvable", death_reason: null, n: o.unresolvable ?? 0 },
  ];
  const snapshot: MetricsSnapshot | null = o.snapshotCell
    ? {
        v: 1,
        kind: "nightly",
        computed_at: 300,
        label_version: "L1",
        note: "test",
        cells: [o.snapshotCell, { ...o.snapshotCell, model_hash: null }],
      }
    : null;
  return {
    mode: "live",
    now: 1000,
    predictionCounts: preds,
    outcomeCounts: outs,
    resolvedPools: [
      { h: 72, model_hash: H, pools: o.pools },
      { h: 72, model_hash: null, pools: o.pools },
    ],
    decisionPointSkips: [
      { reason: "commit_late", n: 1 },
      { reason: "late", n: 2 },
      { reason: "scope:reserve_below_min", n: 4 },
    ],
    snapshot,
    protocol: null,
    latestCommit: null,
    totals: { commit_batches: 1, resolve_batches: 1, committed_records: committed, resolved_records: o.dead + o.alive },
    verify: { base_url: null, committer: null },
  };
}

const head72 = (i: TrackRecordInputs) => assembleTrackRecord(i).heads.find((h) => h.h === 72);

describe("assembleTrackRecord", () => {
  it("publishes metrics only when both the live counts and the snapshot cell meet the minimum sample", () => {
    const ok = head72(inputs({ dead: 60, alive: 160, pools: 150, snapshotCell: cell(220, 150, 60) }));
    expect(ok?.pooled.sample).toBe("ok");
    const m = ok?.by_model[0]?.metrics;
    expect(m?.brier.value).toBe(cell(220, 150, 60).metrics.brier);
    expect(m?.brier.lo).toBeNull(); // no nightly CI in this cell
    expect(m?.baseline_a?.n).toBe(220);
    expect(ok?.by_model[0]?.counts.overdue).toBe(0);
    expect(ok?.by_model[0]?.counts.invalid).toBe(1);

    const smallSnap = head72(inputs({ dead: 60, alive: 160, pools: 150, snapshotCell: cell(150, 90, 40) }));
    expect(smallSnap?.by_model[0]?.metrics).toBeNull();

    const fewPools = head72(inputs({ dead: 60, alive: 160, pools: 99, snapshotCell: cell(220, 150, 60) }));
    expect(fewPools?.by_model[0]?.sample).toBe("insufficient_sample");
    expect(fewPools?.by_model[0]?.metrics).toBeNull();
  });

  it("counts due / skipped / delisted / unresolvable and flags incomplete cells", () => {
    const h = head72(inputs({ dead: 10, alive: 80, unresolvable: 10, pools: 50 }));
    const c = h?.by_model[0];
    expect(c?.counts).toMatchObject({ committed: 100, due: 103, resolved: 90, delisted: 10, unresolvable: 10 });
    expect(c?.counts.skipped).toEqual([{ reason: "commit_late", n: 3 }]);
    expect(c?.incomplete).toBe(true);
    expect(c?.first_commit_at).toBe(100);
    expect(c?.last_commit_at).toBe(200);
  });

  it("separates scope-unknown and out-of-scope skips from in-scope record skips", () => {
    const tr = assembleTrackRecord(inputs({ dead: 1, alive: 1, pools: 2 }));
    expect(tr.scope_unknown).toEqual([{ reason: "late", n: 2 }]);
    expect(tr.out_of_scope).toEqual([{ reason: "reserve_below_min", n: 4 }]);
  });

  it("reports every head's out-of-sample validation as not yet evaluable", () => {
    const tr = assembleTrackRecord(inputs({ dead: 60, alive: 160, pools: 150, snapshotCell: cell(220, 150, 60) }));
    expect(tr.validation.map((v) => [v.h, v.status, v.brier])).toEqual([
      [24, "not_yet_evaluable", null],
      [72, "not_yet_evaluable", null],
      [168, "not_yet_evaluable", null],
    ]);
    expect(tr.snapshot_kind).toBe("nightly");
    expect(tr.analysis).toBe("interim");
  });

  it("publishMetrics: CIs from ci_pool and per-bin CIs; strict null below the minimum; baseline only when sufficient", () => {
    const c = cell(220, 150, 60);
    const bins = c.metrics.reliability.length;
    const withCi = publishMetrics({
      ...c,
      ci_pool: { brier: { lo: 0.1, hi: 0.3, valid: 1000 }, delta_brier_a: null },
      ci_reliability_pool: Array.from({ length: bins }, () => ({ lo: 0, hi: 1, valid: 1000 })),
    });
    expect(withCi?.brier).toEqual({ value: c.metrics.brier, lo: 0.1, hi: 0.3 });
    expect(withCi?.baseline_a?.delta_brier.lo).toBeNull();
    expect(withCi?.reliability).toHaveLength(bins);
    expect(withCi?.reliability.every((b) => b.lo === 0 && b.hi === 1)).toBe(true);
    expect(withCi?.brier_bounds.unresolvable_dead).toBe(c.metrics.brier_unresolvable_as_dead);
    expect(publishMetrics(cell(150, 90, 40))).toBeNull();
    const noA = cell(220, 150, 60);
    expect(publishMetrics({ ...noA, metrics: { ...noA.metrics, sufficient_sample_a: false } })?.baseline_a).toBeNull();
  });

  it("labels heads as end states and puts the 7-day caveat on the 7-day head only", () => {
    const tr = assembleTrackRecord(inputs({ dead: 0, alive: 0, pools: 0 }));
    expect(tr.heads.map((h) => [h.label, h.caveat !== null])).toEqual([
      ["dead at hour 24", false],
      ["dead at hour 72", false],
      ["dead at day 7", true],
    ]);
    expect(tr.heads[0]?.pooled.sample).toBe("no_data");
  });
});
