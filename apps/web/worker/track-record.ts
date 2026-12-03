/**
 * Assembles GET /api/track-record (protocol P1 §7–§9) from aggregate rows, the metrics snapshots and the stored
 * confirmatory result. Pure. Counts are always live from D1. Estimates and intervals come from the latest nightly
 * snapshot (the hourly one only until a nightly exists); pending / overdue / invalid from the latest snapshot of either
 * kind. Metrics are published only when both the live counts and the snapshot cell meet the protocol minimum sample;
 * below it, only n and events are shown with "insufficient sample": no Brier, no bounds, no baseline.
 * Everything here is descriptive; the only claim-bearing number is `confirmatory.result`, computed once by the engine.
 * Derived from D1, not from the snapshot: scope-unknown / out-of-scope counts (decision_points; ADR 003 gap).
 */
import {
  type BatchSummary,
  CONFIRMATORY_ANALYSIS_AT,
  CONFIRMATORY_FALLBACK_HEAD,
  CONFIRMATORY_HEAD,
  type ConfirmatoryResult,
  compareUtf8,
  confirmatoryVerdict,
  HEAD_LABEL,
  HEADS_H,
  type HeadH,
  INCOMPLETE_FRAC,
  type MetricsSnapshot,
  type MetricsSnapshotCell,
  type Mode,
  meetsMinimumSample,
  type PublishedMetrics,
  SEVEN_DAY_CAVEAT,
  type TrackRecord,
  type TrackRecordCell,
  type ValidationEntry,
} from "@rug-actuary/core";
import type { OutcomeCountRow, PredictionCountRow, ResolvedPoolsRow } from "./data/source";

/** Skip reasons recorded on prediction rows (in-scope points); counted inside the (head, model) cells. */
export const PREDICTION_SKIP_REASONS = new Set([
  "commit_late",
  "batch_sealed",
  "invalid_record",
  "invalid_t0",
  "commit_error",
]);

export type TrackRecordInputs = {
  mode: Mode;
  now: number;
  predictionCounts: readonly PredictionCountRow[];
  outcomeCounts: readonly OutcomeCountRow[];
  resolvedPools: readonly ResolvedPoolsRow[];
  decisionPointSkips: readonly { reason: string; n: number }[];
  /** Latest snapshot of either kind (counts). */
  snapshot: MetricsSnapshot | null;
  /** Latest nightly snapshot (estimates and intervals), or null before the first nightly run. */
  nightly: MetricsSnapshot | null;
  confirmatory: ConfirmatoryResult | null;
  validation: ValidationEntry[];
  protocol: BatchSummary | null;
  latestCommit: BatchSummary | null;
  totals: TrackRecord["totals"];
  verify: TrackRecord["verify"];
};

const sum = (xs: readonly { n: number }[]) => xs.reduce((s, x) => s + x.n, 0);

function reasonCounts(rows: readonly { reason: string; n: number }[]) {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.reason, (m.get(r.reason) ?? 0) + r.n);
  return [...m].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n || compareUtf8(a.reason, b.reason));
}

type SampleState = TrackRecordCell["sample"];

function sampleState(resolved: number, pools: number, deaths: number): SampleState {
  if (resolved === 0) return "no_data";
  return meetsMinimumSample(resolved, pools, deaths) ? "ok" : "insufficient_sample";
}

type CiLike = { lo: number; hi: number } | null | undefined;
const est = (value: number, ci: CiLike) => ({ value, lo: ci?.lo ?? null, hi: ci?.hi ?? null });
const interval = (ci: CiLike) => (ci ? { lo: ci.lo, hi: ci.hi } : null);

/** Snapshot cell to published metrics; null unless the cell itself meets the minimum sample with finite metrics. */
export function publishMetrics(cell: MetricsSnapshotCell): PublishedMetrics | null {
  const m = cell.metrics;
  if (!m.sufficient_sample) return null;
  if (
    m.brier === null ||
    m.log_loss === null ||
    m.ece === null ||
    m.brier_unresolvable_as_dead === null ||
    m.brier_unresolvable_as_alive === null
  )
    return null;
  const ci = cell.ci_pool ?? {};
  const day = cell.ci_day ?? {};
  const binCis = cell.ci_reliability_pool ?? [];
  return {
    n: m.resolved,
    pools: m.pools,
    deaths: m.deaths,
    survivals: m.survivals,
    unresolvable: m.unresolvable,
    brier: est(m.brier, ci.brier),
    brier_day_ci: interval(day.brier),
    log_loss: est(m.log_loss, ci.log_loss),
    auc: m.auc === null ? null : est(m.auc, ci.auc),
    // Point only: the binned ECE is biased upward under the bootstrap, so its percentile CI can exclude the
    // point value; no interval is published (ADR 003).
    ece: m.ece,
    reliability: m.reliability.map((b, i) => ({
      n: b.n,
      mean_p: b.mean_p,
      mean_y: b.mean_y,
      lo: binCis[i]?.lo ?? null,
      hi: binCis[i]?.hi ?? null,
    })),
    brier_bounds: {
      unresolvable_dead: m.brier_unresolvable_as_dead,
      unresolvable_alive: m.brier_unresolvable_as_alive,
    },
    brier_delisted_as_alive: m.brier_delisted_as_alive,
    baseline_a:
      m.sufficient_sample_a && m.brier_a !== null && m.delta_brier_a !== null
        ? {
            n: m.n_a,
            brier: m.brier_a,
            delta_brier: est(m.delta_brier_a, ci.delta_brier_a),
            delta_brier_day_ci: interval(day.delta_brier_a),
            hashes: cell.baseline_a_hashes,
          }
        : null,
    baseline_b:
      m.sufficient_sample_b && m.brier_b !== null && m.delta_brier_b !== null
        ? {
            n: m.n_b,
            brier: m.brier_b,
            delta_brier: est(m.delta_brier_b, ci.delta_brier_b),
            delta_brier_day_ci: interval(day.delta_brier_b),
          }
        : null,
  };
}

function buildCell(
  h: HeadH,
  modelHash: string | null,
  inputs: TrackRecordInputs,
  snapshotCell: MetricsSnapshotCell | undefined,
  metricsCell: MetricsSnapshotCell | undefined,
): TrackRecordCell {
  const match = (r: { h: number; model_hash: string }) =>
    r.h === h && (modelHash === null || r.model_hash === modelHash);
  const preds = inputs.predictionCounts.filter(match);
  const outs = inputs.outcomeCounts.filter(match);
  const committedRows = preds.filter((r) => r.status === "committed");
  const firsts = committedRows.flatMap((r) => (r.first_at === null ? [] : [r.first_at]));
  const lasts = committedRows.flatMap((r) => (r.last_at === null ? [] : [r.last_at]));
  const committed = sum(committedRows);
  const inFlight = sum(preds.filter((r) => r.status === "pending" || r.status === "batched"));
  const skipped = reasonCounts(
    preds.filter((r) => r.status === "skipped").map((r) => ({ reason: r.skip_reason ?? "unknown", n: r.n })),
  );
  const dead = sum(outs.filter((r) => r.status === "dead"));
  const alive = sum(outs.filter((r) => r.status === "alive"));
  const unresolvable = sum(outs.filter((r) => r.status === "unresolvable"));
  const delisted = sum(outs.filter((r) => r.status === "dead" && r.death_reason === "delisted"));
  const pools = inputs.resolvedPools.find((r) => r.h === h && r.model_hash === modelHash)?.pools ?? 0;
  const sample = sampleState(dead + alive, pools, dead);
  const all = dead + alive + unresolvable;
  return {
    h,
    model_hash: modelHash,
    first_commit_at: firsts.length ? Math.min(...firsts) : null,
    last_commit_at: lasts.length ? Math.max(...lasts) : null,
    counts: {
      due: committed + inFlight + sum(skipped),
      committed,
      in_flight: inFlight,
      skipped,
      resolved: dead + alive,
      dead,
      alive,
      unresolvable,
      delisted,
      pools,
      overdue: snapshotCell?.overdue ?? null,
      invalid: snapshotCell?.invalid ?? null,
    },
    sample,
    incomplete: all > 0 && unresolvable / all > INCOMPLETE_FRAC,
    metrics: sample === "ok" && metricsCell ? publishMetrics(metricsCell) : null,
  };
}

export function assembleTrackRecord(inputs: TrackRecordInputs): TrackRecord {
  const snap = inputs.snapshot;
  const metricsSnap = inputs.nightly ?? snap;
  const heads = HEADS_H.map((h) => {
    const firstAt = new Map<string, number>();
    for (const r of inputs.predictionCounts) {
      if (r.h !== h) continue;
      const t = r.first_at ?? Number.MAX_SAFE_INTEGER;
      firstAt.set(r.model_hash, Math.min(firstAt.get(r.model_hash) ?? Number.MAX_SAFE_INTEGER, t));
    }
    const hashes = [...firstAt.keys()].sort(
      (a, b) => (firstAt.get(a) as number) - (firstAt.get(b) as number) || compareUtf8(a, b),
    );
    const cellOf = (hash: string | null) => snap?.cells.find((c) => c.h === h && c.model_hash === hash);
    const metricsOf = (hash: string | null) => metricsSnap?.cells.find((c) => c.h === h && c.model_hash === hash);
    return {
      h,
      label: HEAD_LABEL[h],
      caveat: h === 168 ? SEVEN_DAY_CAVEAT : null,
      pooled: buildCell(h, null, inputs, cellOf(null), metricsOf(null)),
      by_model: hashes.map((hash) => buildCell(h, hash, inputs, cellOf(hash), metricsOf(hash))),
    };
  });

  const predictionReasons = new Set(
    inputs.predictionCounts.flatMap((r) => (r.skip_reason === null ? [] : [r.skip_reason])),
  );
  const outOfScope = inputs.decisionPointSkips.filter((r) => r.reason.startsWith("scope:"));
  const scopeUnknown = inputs.decisionPointSkips.filter(
    (r) => !r.reason.startsWith("scope:") && !PREDICTION_SKIP_REASONS.has(r.reason) && !predictionReasons.has(r.reason),
  );

  return {
    generated_at: inputs.now,
    mode: inputs.mode,
    protocol_version: "P1",
    empty: inputs.totals.committed_records === 0,
    protocol: inputs.protocol,
    latest_commit: inputs.latestCommit,
    totals: inputs.totals,
    snapshots: {
      nightly_at: inputs.nightly?.computed_at ?? null,
      hourly_at: snap?.kind === "hourly" ? snap.computed_at : null,
      metrics_from: metricsSnap?.kind ?? null,
    },
    confirmatory: {
      analysis_at: CONFIRMATORY_ANALYSIS_AT,
      head: CONFIRMATORY_HEAD,
      fallback_head: CONFIRMATORY_FALLBACK_HEAD,
      result: inputs.confirmatory,
      verdict: confirmatoryVerdict(inputs.confirmatory, { now: inputs.now }),
    },
    frozen_at: inputs.mode === "replay" ? (inputs.latestCommit?.block_time ?? null) : null,
    heads,
    validation: inputs.validation,
    scope_unknown: reasonCounts(scopeUnknown),
    out_of_scope: reasonCounts(outOfScope.map((r) => ({ reason: r.reason.slice("scope:".length), n: r.n }))),
    verify: inputs.verify,
  };
}
