/** Scoring metrics (protocol P1 §7). Pure. */
import { compareUtf8 } from "./batch";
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

// ---------- protocol P1 §7–§8: evaluation metrics ----------

type PY = { p: number; y: 0 | 1 };
/** One scored row: committed probability, outcome, pool (bootstrap cluster) and record id (tie-break). */
export type ScoredRow = PY & { id: string; pool: string };

/** Protocol P1 §7 minimum sample for publishing a metric of a (head, model hash) or pooled cell. */
export const MIN_SAMPLE = { rows: 200, pools: 100, deaths: 20, survivals: 20 } as const;
/** Protocol P1 §8: a cell with more than 5% `unresolvable` rows is labelled "incomplete". */
export const INCOMPLETE_UNRESOLVABLE_FRAC = 0.05;
/** Protocol P1 §7: percentile bootstrap, 1,000 resamples of pools, seed 20261203. */
export const BOOTSTRAP_RESAMPLES = 1000;
export const BOOTSTRAP_SEED = 20261203;

export type SampleState = "no_data" | "insufficient_sample" | "ok";

/** Counts are over resolved (dead|alive) rows. `no_data` when nothing is resolved. */
export function sampleState(c: { rows: number; pools: number; deaths: number; survivals: number }): SampleState {
  if (c.rows === 0) return "no_data";
  const ok =
    c.rows >= MIN_SAMPLE.rows &&
    c.pools >= MIN_SAMPLE.pools &&
    c.deaths >= MIN_SAMPLE.deaths &&
    c.survivals >= MIN_SAMPLE.survivals;
  return ok ? "ok" : "insufficient_sample";
}

/** True when `unresolvable` rows exceed 5% of the cell's rows with an outcome (protocol P1 §8). */
export function isIncomplete(c: { resolved: number; unresolvable: number }): boolean {
  const total = c.resolved + c.unresolvable;
  return total > 0 && c.unresolvable / total > INCOMPLETE_UNRESOLVABLE_FRAC;
}

/** Log loss with p clipped to [1e-6, 1 − 1e-6]. NaN for an empty set. */
export function logLoss(rows: readonly PY[]): number {
  if (rows.length === 0) return Number.NaN;
  let s = 0;
  for (const { p, y } of rows) {
    const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
    s -= y === 1 ? Math.log(q) : Math.log(1 - q);
  }
  return s / rows.length;
}

/** ROC-AUC by Mann–Whitney with ties counted 0.5 (average ranks). NaN without events or non-events. */
export function rocAuc(rows: readonly PY[]): number {
  const n1 = rows.reduce((n, r) => n + r.y, 0);
  const n0 = rows.length - n1;
  if (n1 === 0 || n0 === 0) return Number.NaN;
  const sorted = [...rows].sort((a, b) => a.p - b.p);
  let rankSumPos = 0;
  let i = 0;
  while (i < sorted.length) {
    const p = (sorted[i] as PY).p;
    let j = i;
    while (j + 1 < sorted.length && (sorted[j + 1] as PY).p === p) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) rankSumPos += (sorted[k] as PY).y * avgRank;
    i = j + 1;
  }
  return (rankSumPos - (n1 * (n1 + 1)) / 2) / (n1 * n0);
}

/**
 * Equal-mass bins (protocol P1 §7): rows sorted by p, ties broken by record id (UTF-8 byte order),
 * split into `k` contiguous groups whose sizes differ by at most 1 (the first `n mod k` groups get the
 * extra row). Empty groups (n < k) are dropped.
 */
export function equalMassBins<R extends { id: string; p: number }>(rows: readonly R[], k = 10): R[][] {
  const sorted = [...rows].sort((a, b) => a.p - b.p || compareUtf8(a.id, b.id));
  const base = Math.floor(sorted.length / k);
  const extra = sorted.length % k;
  const bins: R[][] = [];
  let o = 0;
  for (let b = 0; b < k; b++) {
    const size = base + (b < extra ? 1 : 0);
    if (size > 0) bins.push(sorted.slice(o, o + size));
    o += size;
  }
  return bins;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** ECE over 10 equal-mass bins: Σ (n_b / n) · |mean p_b − mean y_b|. NaN for an empty set. */
export function expectedCalibrationError(rows: readonly (PY & { id: string })[], k = 10): number {
  if (rows.length === 0) return Number.NaN;
  let s = 0;
  for (const bin of equalMassBins(rows, k)) {
    s += (bin.length / rows.length) * Math.abs(mean(bin.map((r) => r.p)) - mean(bin.map((r) => r.y)));
  }
  return s;
}

/** Deterministic 32-bit PRNG (mulberry32); floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Linear-interpolated percentile (q in [0, 1]) of an ascending array. */
function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const a = sorted[lo] as number;
  const b = sorted[Math.ceil(pos)] as number;
  return a + (b - a) * (pos - lo);
}

export type Interval = { lo: number; hi: number };

/**
 * Percentile bootstrap 95% interval, resampling pools with replacement (all rows of a pool together).
 * Non-finite replicates (e.g. AUC of a resample without events) are dropped. For a paired comparison
 * pass a statistic that scores model and baseline on the same resampled rows.
 */
export function poolBootstrap<R extends { pool: string }>(
  rows: readonly R[],
  stat: (rows: readonly R[]) => number,
  opts: { resamples?: number; seed?: number } = {},
): Interval {
  const byPool = new Map<string, R[]>();
  for (const r of rows) {
    const g = byPool.get(r.pool);
    if (g) g.push(r);
    else byPool.set(r.pool, [r]);
  }
  const pools = [...byPool.keys()].sort(compareUtf8);
  if (pools.length === 0) return { lo: Number.NaN, hi: Number.NaN };
  const rand = mulberry32(opts.seed ?? BOOTSTRAP_SEED);
  const reps: number[] = [];
  for (let b = 0; b < (opts.resamples ?? BOOTSTRAP_RESAMPLES); b++) {
    const sample: R[] = [];
    for (let i = 0; i < pools.length; i++) {
      sample.push(...(byPool.get(pools[Math.floor(rand() * pools.length)] as string) as R[]));
    }
    const v = stat(sample);
    if (Number.isFinite(v)) reps.push(v);
  }
  reps.sort((a, b) => a - b);
  return { lo: percentile(reps, 0.025), hi: percentile(reps, 0.975) };
}

export type ReliabilityBin = { n: number; mean_p: number; mean_y: number; lo: number; hi: number };

/**
 * Reliability diagram over the ECE bins. The interval of each bin's observed rate is a pool bootstrap of
 * the rows in that bin (bin membership fixed).
 */
export function reliabilityBins(
  rows: readonly ScoredRow[],
  opts: { k?: number; resamples?: number; seed?: number } = {},
): ReliabilityBin[] {
  return equalMassBins(rows, opts.k ?? 10).map((bin) => ({
    n: bin.length,
    mean_p: mean(bin.map((r) => r.p)),
    mean_y: mean(bin.map((r) => r.y)),
    ...poolBootstrap(bin, (rs) => mean(rs.map((r) => r.y)), opts),
  }));
}
