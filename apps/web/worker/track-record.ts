/**
 * Assembles GET /api/track-record (protocol P1 §7–§8) from aggregate rows and the latest metrics snapshot.
 * Pure. Counts are always live from D1; metrics come from the snapshot and are published only for cells
 * that meet the protocol minimum sample (otherwise n and events are shown with "insufficient sample").
 */
import {
  type BatchSummary,
  CONFIRMATORY_ANALYSIS_AT,
  CONFIRMATORY_HEAD,
  compareUtf8,
  HEAD_LABEL,
  HEADS_H,
  type HeadH,
  isIncomplete,
  type MetricsCell,
  type MetricsSnapshot,
  type Mode,
  SEVEN_DAY_CAVEAT,
  sampleState,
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
/** Protocol P1 §6: fewer than 100 validation pools → "not yet evaluable". */
const MIN_VALIDATION_POOLS = 100;

export type TrackRecordInputs = {
  mode: Mode;
  now: number;
  predictionCounts: readonly PredictionCountRow[];
  outcomeCounts: readonly OutcomeCountRow[];
  resolvedPools: readonly ResolvedPoolsRow[];
  decisionPointSkips: readonly { reason: string; n: number }[];
  snapshot: MetricsSnapshot | null;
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

function snapshotPublishable(c: MetricsCell): boolean {
  return sampleState({ rows: c.n, pools: c.pools, deaths: c.deaths, survivals: c.survivals }) === "ok";
}

function buildCell(
  h: HeadH,
  modelHash: string | null,
  inputs: TrackRecordInputs,
  snapshotCell: MetricsCell | undefined,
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
  const sample = sampleState({ rows: dead + alive, pools, deaths: dead, survivals: alive });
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
    },
    sample,
    incomplete: isIncomplete({ resolved: dead + alive, unresolvable }),
    metrics: sample === "ok" && snapshotCell && snapshotPublishable(snapshotCell) ? snapshotCell : null,
  };
}

function validationFor(h: HeadH, snapshot: MetricsSnapshot | null): ValidationEntry[] {
  const entries = snapshot?.validation.filter((v) => v.h === h) ?? [];
  if (entries.length === 0) {
    return [
      {
        h,
        model_hash: null,
        status: "not_yet_evaluable",
        pools: 0,
        n: 0,
        brier: null,
        note: "No validation fold has been scored yet (protocol P1 §6).",
      },
    ];
  }
  return entries.map((v) =>
    v.status === "reported" && v.pools < MIN_VALIDATION_POOLS ? { ...v, status: "not_yet_evaluable", brier: null } : v,
  );
}

export function assembleTrackRecord(inputs: TrackRecordInputs): TrackRecord {
  const snap = inputs.snapshot;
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
    return {
      h,
      label: HEAD_LABEL[h],
      caveat: h === 168 ? SEVEN_DAY_CAVEAT : null,
      pooled: buildCell(h, null, inputs, cellOf(null)),
      by_model: hashes.map((hash) => buildCell(h, hash, inputs, cellOf(hash))),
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
    snapshot_at: snap?.computed_at ?? null,
    analysis: snap?.analysis ?? "interim",
    confirmatory: { analysis_at: CONFIRMATORY_ANALYSIS_AT, head: CONFIRMATORY_HEAD },
    heads,
    validation: HEADS_H.flatMap((h) => validationFor(h, snap)),
    scope_unknown: reasonCounts(scopeUnknown),
    out_of_scope: reasonCounts(outOfScope.map((r) => ({ reason: r.reason.slice("scope:".length), n: r.n }))),
    verify: inputs.verify,
  };
}
