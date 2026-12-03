import {
  type BatchSummary,
  type ConfirmatoryResult,
  cellMetrics,
  type EvalRow,
  type MetricsSnapshot,
  type MetricsSnapshotCell,
} from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import type { OutcomeCountRow, PredictionCountRow } from "./data/source";
import { assembleTrackRecord, publishMetrics, type TrackRecordInputs } from "./track-record";

const H = "a".repeat(64);

/**
 * A snapshot cell computed by core's `cellMetrics` over n resolved rows spread over `pools` pools, plus `unres`
 * unresolvable rows. p_a and p_b are committed on every row.
 */
function cell(
  n: number,
  pools: number,
  deaths: number,
  extra: Partial<MetricsSnapshotCell> = {},
  unres = 0,
): MetricsSnapshotCell {
  const rows: EvalRow[] = Array.from({ length: n + unres }, (_, i) => ({
    id: `b:${i}`,
    pool: `pool${i % pools}`,
    commitDay: "2026-12-04",
    p: ((i * 37) % 100) / 100,
    pA: 0.3,
    pB: 0.28,
    status: i >= n ? "unresolvable" : i < deaths ? "dead" : "alive",
    reason: i >= n ? "ohlcv" : null,
    deathReason: i < deaths ? "price" : null,
  }));
  return {
    h: 72,
    model_hash: H,
    first_commit: 100,
    last_commit: 200,
    committed: n + unres,
    pending: 0,
    overdue: 0,
    invalid: 1,
    skipped: {},
    baseline_a_hashes: [H],
    metrics: cellMetrics(rows),
    ...extra,
  };
}

const snap = (kind: "nightly" | "hourly", at: number, c: MetricsSnapshotCell): MetricsSnapshot => ({
  v: 1,
  kind,
  computed_at: at,
  label_version: "L1",
  note: "test",
  cells: [c, { ...c, model_hash: null }],
});

function inputs(o: {
  dead: number;
  alive: number;
  unresolvable?: number;
  pools: number;
  snapshotCell?: MetricsSnapshotCell;
  hourlyCell?: MetricsSnapshotCell;
  confirmatory?: ConfirmatoryResult;
  mode?: TrackRecordInputs["mode"];
  latestCommit?: BatchSummary;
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
  const nightly = o.snapshotCell ? snap("nightly", 300, o.snapshotCell) : null;
  const hourly = o.hourlyCell ? snap("hourly", 400, o.hourlyCell) : null;
  return {
    mode: o.mode ?? "live",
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
    snapshot: hourly ?? nightly,
    nightly,
    confirmatory: o.confirmatory ?? null,
    validation: [],
    protocol: null,
    latestCommit: o.latestCommit ?? null,
    totals: { commit_batches: 1, resolve_batches: 1, committed_records: committed, resolved_records: o.dead + o.alive },
    verify: { base_url: null, committer: null },
  };
}

const head72 = (i: TrackRecordInputs) => assembleTrackRecord(i).heads.find((h) => h.h === 72);

describe("assembleTrackRecord", () => {
  it("publishes metrics only when both the live counts and the snapshot cell meet the minimum sample", () => {
    const ok = head72(inputs({ dead: 60, alive: 160, pools: 150, snapshotCell: cell(220, 150, 60, {}, 5) }));
    expect(ok?.pooled.sample).toBe("ok");
    const m = ok?.by_model[0]?.metrics;
    expect(m?.n).toBe(220); // resolved rows only
    expect(m?.unresolvable).toBe(5);
    expect(m?.brier.value).toBe(cell(220, 150, 60, {}, 5).metrics.brier);
    expect(m?.brier.lo).toBeNull(); // no nightly CI in this cell
    expect(m?.baseline_a).toMatchObject({ n: 220, hashes: [H] });
    expect(ok?.by_model[0]?.counts.overdue).toBe(0);
    expect(ok?.by_model[0]?.counts.invalid).toBe(1);

    const smallSnap = head72(inputs({ dead: 60, alive: 160, pools: 150, snapshotCell: cell(150, 90, 40) }));
    expect(smallSnap?.by_model[0]?.metrics).toBeNull();

    const fewPools = head72(inputs({ dead: 60, alive: 160, pools: 99, snapshotCell: cell(220, 150, 60) }));
    expect(fewPools?.by_model[0]?.sample).toBe("insufficient_sample");
    expect(fewPools?.by_model[0]?.metrics).toBeNull();
  });

  it("takes estimates from the latest nightly snapshot and counts from a newer hourly one, exposing both times", () => {
    const nightly = cell(220, 150, 60, { ci_pool: { brier: { lo: 0.1, hi: 0.3, valid: 1000 } }, overdue: 0 });
    const hourly = cell(230, 150, 62, { overdue: 4, invalid: 2 });
    const tr = assembleTrackRecord(
      inputs({ dead: 62, alive: 168, pools: 150, snapshotCell: nightly, hourlyCell: hourly }),
    );
    const c = tr.heads.find((h) => h.h === 72)?.by_model[0];
    expect(c?.metrics?.brier).toEqual({ value: nightly.metrics.brier, lo: 0.1, hi: 0.3 });
    expect(c?.counts).toMatchObject({ overdue: 4, invalid: 2 });
    expect(tr.snapshots).toEqual({ nightly_at: 300, hourly_at: 400, metrics_from: "nightly" });

    const hourlyOnly = assembleTrackRecord(inputs({ dead: 62, alive: 168, pools: 150, hourlyCell: hourly }));
    expect(hourlyOnly.snapshots).toEqual({ nightly_at: null, hourly_at: 400, metrics_from: "hourly" });
    expect(hourlyOnly.heads.find((h) => h.h === 72)?.by_model[0]?.metrics?.brier.lo).toBeNull();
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

  it("never labels anything confirmatory from a timestamp: only the stored result carries a verdict", () => {
    const before = assembleTrackRecord(inputs({ dead: 60, alive: 160, pools: 150, snapshotCell: cell(220, 150, 60) }));
    expect(before.confirmatory.result).toBeNull();
    expect(before.confirmatory.verdict).toMatch(/runs once at 2026-12-15/);
    expect(before).not.toHaveProperty("analysis");
    const result: ConfirmatoryResult = {
      v: 1,
      computed_at: 1797306000,
      status: "does_not_beat_a",
      analysis_at: 1797292800,
      window_end_cutoff: 1797184800,
      head: 72,
      fallback_used: false,
      primary_sample: null,
      hashes: [H],
      rates_hashes: [],
      baseline_a_head_hashes: [],
      unverified_hashes: [],
      order_violations: [],
      resolve_batches: ["r-2026-12-13T03:07Z-72-aaaaaaaa"],
      rows_sha256: "1".repeat(64),
      n: 400,
      pools: 150,
      deaths: 120,
      unresolvable: 4,
      unresolved: 2,
      dropped_no_pa: 0,
      brier_model: 0.2,
      brier_a: 0.19,
      delta_brier: 0.01,
      ci_pool: { lo: -0.004, hi: 0.02, valid: 1000 },
      ci_day: { lo: -0.006, hi: 0.03, valid: 1000 },
      ci_used: "day",
      resamples: 1000,
      seed: 20261203,
    };
    const after = assembleTrackRecord(inputs({ dead: 1, alive: 1, pools: 2, confirmatory: result }));
    expect(after.confirmatory.result).toEqual(result);
    expect(after.confirmatory.verdict).toMatch(
      /^72 h: The committed non-baseline models \(pooled: aaaaaaaaaaaa\) do not beat baseline A.*-0\.006 to 0\.030, day bootstrap/,
    );
    expect(after.confirmatory).toMatchObject({ head: 72, fallback_head: 24 });
    // A 24 h fallback result is always labelled as the fallback.
    const fb = assembleTrackRecord(
      inputs({
        dead: 1,
        alive: 1,
        pools: 2,
        confirmatory: {
          ...result,
          head: 24,
          fallback_used: true,
          primary_sample: { n: 150, pools: 90, deaths: 40, survivals: 110 },
        },
      }),
    );
    expect(fb.confirmatory.verdict).toMatch(/^24 h \(fallback\): .*The 72 h rows \(150 rows, 90 pools, 40 deaths\)/);
    // Past the analysis time without a stored result: pending, not "runs once".
    const pending = assembleTrackRecord({ ...inputs({ dead: 1, alive: 1, pools: 2 }), now: 1797292800 + 600 });
    expect(pending.confirmatory.verdict).toMatch(
      /^Pending: the confirmatory test is computed at the first nightly run/,
    );
  });

  it("replay mode exposes the freeze time (latest commit); other modes do not", () => {
    const latest = { block_time: 1796900000 } as BatchSummary;
    expect(
      assembleTrackRecord(inputs({ dead: 0, alive: 0, pools: 0, mode: "replay", latestCommit: latest })).frozen_at,
    ).toBe(1796900000);
    expect(assembleTrackRecord(inputs({ dead: 0, alive: 0, pools: 0, latestCommit: latest })).frozen_at).toBeNull();
  });

  it("publishMetrics: pool and day CIs, ECE point only, per-bin CIs, baselines gated on their own minimum sample", () => {
    const c = cell(220, 150, 60);
    const bins = c.metrics.reliability.length;
    const withCi = publishMetrics({
      ...c,
      ci_pool: {
        brier: { lo: 0.1, hi: 0.3, valid: 1000 },
        ece: { lo: 0.5, hi: 0.6, valid: 1000 },
        delta_brier_a: null,
      },
      ci_day: { brier: { lo: 0.05, hi: 0.35, valid: 1000 }, delta_brier_a: { lo: -0.1, hi: 0.1, valid: 1000 } },
      ci_reliability_pool: Array.from({ length: bins }, () => ({ lo: 0, hi: 1, valid: 1000 })),
    });
    expect(withCi?.brier).toEqual({ value: c.metrics.brier, lo: 0.1, hi: 0.3 });
    expect(withCi?.brier_day_ci).toEqual({ lo: 0.05, hi: 0.35 });
    expect(withCi?.ece).toBe(c.metrics.ece); // no interval, even when one was bootstrapped
    expect(withCi?.baseline_a?.delta_brier.lo).toBeNull();
    expect(withCi?.baseline_a?.delta_brier_day_ci).toEqual({ lo: -0.1, hi: 0.1 });
    expect(withCi?.baseline_b).toMatchObject({ n: 220, brier: c.metrics.brier_b });
    expect(withCi?.reliability).toHaveLength(bins);
    expect(withCi?.reliability.every((b) => b.lo === 0 && b.hi === 1)).toBe(true);
    expect(withCi?.brier_bounds.unresolvable_dead).toBe(c.metrics.brier_unresolvable_as_dead);
    expect(publishMetrics(cell(150, 90, 40))).toBeNull();
    const noA = cell(220, 150, 60);
    expect(publishMetrics({ ...noA, metrics: { ...noA.metrics, sufficient_sample_a: false } })?.baseline_a).toBeNull();
    expect(publishMetrics({ ...noA, metrics: { ...noA.metrics, sufficient_sample_b: false } })?.baseline_b).toBeNull();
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
