import type { MetricsCell, MetricsSnapshot } from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import type { OutcomeCountRow, PredictionCountRow } from "./data/source";
import { assembleTrackRecord, type TrackRecordInputs } from "./track-record";

const H = "a".repeat(64);
const est = { value: 0.2, lo: 0.18, hi: 0.22 };

function cell(n: number, pools: number, deaths: number): MetricsCell {
  return {
    h: 72,
    model_hash: H,
    n,
    pools,
    deaths,
    survivals: n - deaths,
    unresolvable: 0,
    brier: est,
    log_loss: 0.6,
    auc: est,
    ece: est,
    reliability: [],
    brier_bounds: { unresolvable_dead: 0.2, unresolvable_alive: 0.2 },
    baseline_a: null,
  };
}

function inputs(o: {
  dead: number;
  alive: number;
  unresolvable?: number;
  pools: number;
  snapshotCell?: MetricsCell;
  validationPools?: number;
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
        protocol: "P1",
        computed_at: 300,
        analysis: "interim",
        bootstrap: { resamples: 1000, seed: 20261203, unit: "pool" },
        cells: [o.snapshotCell, { ...o.snapshotCell, model_hash: null }],
        validation:
          o.validationPools === undefined
            ? []
            : [{ h: 72, model_hash: H, status: "reported", pools: o.validationPools, n: 400, brier: est, note: null }],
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
    expect(ok?.by_model[0]?.metrics?.brier).toEqual(est);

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

  it("reports validation with < 100 pools as not yet evaluable, and defaults every head to it", () => {
    const tr = assembleTrackRecord(
      inputs({ dead: 60, alive: 160, pools: 150, snapshotCell: cell(220, 150, 60), validationPools: 40 }),
    );
    const v72 = tr.validation.find((v) => v.h === 72);
    expect(v72?.status).toBe("not_yet_evaluable");
    expect(v72?.brier).toBeNull();
    expect(tr.validation.filter((v) => v.h !== 72).every((v) => v.status === "not_yet_evaluable")).toBe(true);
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
