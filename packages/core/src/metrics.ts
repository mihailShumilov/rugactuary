/** Scoring metrics (protocol P1 §7). Pure. */
import type { OutcomeRecord } from "./records";

/** Brier score = mean (p − y)². NaN for an empty set. */
export function brierScore(rows: readonly { p: number; y: 0 | 1 }[]): number {
  if (rows.length === 0) return Number.NaN;
  let s = 0;
  for (const { p, y } of rows) s += (p - y) ** 2;
  return s / rows.length;
}

/** Memo representation of a Brier score: 4 decimals, or "NaN" when nothing was scored. */
export function formatBrier(x: number): string {
  return Number.isFinite(x) ? x.toFixed(4) : "NaN";
}

/**
 * Brier score of a resolve batch: committed `p_death` of each resolved (dead|alive) outcome;
 * unresolvable rows are excluded (protocol P1 §3). Throws if a resolved outcome has no prediction.
 */
export function resolveBatchBrier(
  outcomes: readonly OutcomeRecord[],
  pDeathByPredictionId: ReadonlyMap<string, number>,
): { brier: number; scored: number } {
  const rows: { p: number; y: 0 | 1 }[] = [];
  for (const o of outcomes) {
    if (o.status === "unresolvable") continue;
    const p = pDeathByPredictionId.get(o.prediction_id);
    if (p === undefined) throw new RangeError(`no committed prediction for ${o.prediction_id}`);
    rows.push({ p, y: o.status === "dead" ? 1 : 0 });
  }
  return { brier: brierScore(rows), scored: rows.length };
}
