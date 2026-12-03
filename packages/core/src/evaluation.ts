/**
 * Track-record evaluation (protocol P1 §7–§8). Pure: no I/O.
 *
 * Point metrics per (head, model hash) cell and pooled cells, the §8 unresolvable bounds, the delisted-as-alive
 * sensitivity, and the pool-grouped percentile bootstrap (seed 20261203).
 */
import { compareUtf8 } from "./batch";
import { brierScore } from "./metrics";

export type ScoredRow = { id: string; p: number; y: 0 | 1 };

export const LOG_LOSS_EPS = 1e-6;
export const ECE_BINS = 10;

/** Log loss with p clipped to [1e-6, 1 − 1e-6]. NaN for an empty set. */
export function logLoss(rows: readonly { p: number; y: 0 | 1 }[]): number {
  if (rows.length === 0) return Number.NaN;
  let s = 0;
  for (const { p, y } of rows) {
    const q = Math.min(1 - LOG_LOSS_EPS, Math.max(LOG_LOSS_EPS, p));
    s -= y === 1 ? Math.log(q) : Math.log(1 - q);
  }
  return s / rows.length;
}

/** ROC-AUC by Mann–Whitney (average ranks, so ties count 0.5). NaN without events or without non-events. */
export function rocAuc(rows: readonly { p: number; y: 0 | 1 }[]): number {
  const pos = rows.filter((r) => r.y === 1).length;
  const neg = rows.length - pos;
  if (pos === 0 || neg === 0) return Number.NaN;
  const sorted = [...rows].sort((a, b) => a.p - b.p);
  let rankSumPos = 0;
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1]?.p === sorted[i]?.p) j++;
    const avgRank = (i + j + 2) / 2; // 1-based ranks
    for (let k = i; k <= j; k++) if (sorted[k]?.y === 1) rankSumPos += avgRank;
    i = j + 1;
  }
  return (rankSumPos - (pos * (pos + 1)) / 2) / (pos * neg);
}

export type ReliabilityBin = { n: number; mean_p: number; mean_y: number; p_min: number; p_max: number };

/**
 * Equal-mass bins (protocol §7): rows sorted by p, ties broken by prediction id (UTF-8 byte order), split into
 * `k` contiguous groups whose sizes differ by at most 1 (the first n mod k groups take the extra row). Empty
 * groups (n < k) are omitted.
 */
export function equalMassBins(rows: readonly ScoredRow[], k = ECE_BINS): ReliabilityBin[] {
  const sorted = [...rows].sort((a, b) => a.p - b.p || compareUtf8(a.id, b.id));
  const q = Math.floor(sorted.length / k);
  const r = sorted.length % k;
  const bins: ReliabilityBin[] = [];
  let at = 0;
  for (let b = 0; b < k; b++) {
    const size = q + (b < r ? 1 : 0);
    if (size === 0) continue;
    const part = sorted.slice(at, at + size);
    at += size;
    bins.push({
      n: size,
      mean_p: part.reduce((s, x) => s + x.p, 0) / size,
      mean_y: part.reduce((s, x) => s + x.y, 0) / size,
      p_min: part[0]?.p ?? Number.NaN,
      p_max: part.at(-1)?.p ?? Number.NaN,
    });
  }
  return bins;
}

/** ECE = Σ (n_b / n) · |mean p_b − mean y_b| over the equal-mass bins. NaN for an empty set. */
export function expectedCalibrationError(rows: readonly ScoredRow[], k = ECE_BINS): number {
  if (rows.length === 0) return Number.NaN;
  return equalMassBins(rows, k).reduce((s, b) => s + (b.n / rows.length) * Math.abs(b.mean_p - b.mean_y), 0);
}

// ---------- cells ----------

/** One committed record with its outcome. `p` is the committed, clipped `p_death`. */
export type EvalRow = {
  id: string;
  pool: string;
  /** UTC day of the commit (YYYY-MM-DD), for the day-bootstrap sensitivity. */
  commitDay: string;
  p: number;
  pA: number | null;
  pB: number | null;
  status: "dead" | "alive" | "unresolvable";
  reason: "ohlcv" | "reserve" | null;
  deathReason: "price" | "reserve" | "delisted" | "inactive" | null;
};

/** Minimum sample for publishing a cell's metric as a result (protocol §7). */
export const MIN_SAMPLE = { rows: 200, pools: 100, deaths: 20, survivals: 20 } as const;
/** A cell with more than 5% unresolvable rows is "incomplete" (protocol §8). */
export const INCOMPLETE_FRAC = 0.05;

export type CellMetrics = {
  n: number;
  resolved: number;
  deaths: number;
  survivals: number;
  pools: number;
  unresolvable: number;
  unresolvable_ohlcv: number;
  unresolvable_reserve: number;
  delisted: number;
  death_reasons: Record<"price" | "reserve" | "delisted" | "inactive", number>;
  brier: number | null;
  log_loss: number | null;
  auc: number | null;
  ece: number | null;
  reliability: ReliabilityBin[];
  /** Brier with unresolvable rows set to y = 1 and to y = 0 (§8 bounds). */
  brier_unresolvable_as_dead: number | null;
  brier_unresolvable_as_alive: number | null;
  /** Sensitivity: `delisted` counted as alive (§3). */
  brier_delisted_as_alive: number | null;
  /** Baselines on the committed p_a / p_b, scored on the resolved rows that carry them (paired). */
  brier_a: number | null;
  n_a: number;
  delta_brier_a: number | null;
  brier_b: number | null;
  n_b: number;
  delta_brier_b: number | null;
  sufficient_sample: boolean;
  /** Minimum sample on the paired rows of each comparison (gates any comparison claim, protocol §7). */
  sufficient_sample_a: boolean;
  sufficient_sample_b: boolean;
  incomplete: boolean;
};

const fin = (x: number): number | null => (Number.isFinite(x) ? x : null);
const yOf = (r: EvalRow): 0 | 1 => (r.status === "dead" ? 1 : 0);

/** Resolved rows as (id, p, y). */
export function scoredRows(rows: readonly EvalRow[]): ScoredRow[] {
  return rows.filter((r) => r.status !== "unresolvable").map((r) => ({ id: r.id, p: r.p, y: yOf(r) }));
}

const isSufficient = (n: number, pools: number, deaths: number): boolean =>
  n >= MIN_SAMPLE.rows &&
  pools >= MIN_SAMPLE.pools &&
  deaths >= MIN_SAMPLE.deaths &&
  n - deaths >= MIN_SAMPLE.survivals;

/** Paired comparison on resolved rows that carry a baseline probability: Brier(model) − Brier(baseline). */
function pairedDelta(rows: readonly EvalRow[], pick: (r: EvalRow) => number | null) {
  let n = 0;
  let deaths = 0;
  let model = 0;
  let base = 0;
  const pools = new Set<string>();
  for (const r of rows) {
    if (r.status === "unresolvable") continue;
    const q = pick(r);
    if (q === null) continue;
    const y = yOf(r);
    n++;
    deaths += y;
    pools.add(r.pool);
    model += (r.p - y) ** 2;
    base += (q - y) ** 2;
  }
  const sufficient = isSufficient(n, pools.size, deaths);
  return n === 0
    ? { n, brier: Number.NaN, delta: Number.NaN, sufficient }
    : { n, brier: base / n, delta: (model - base) / n, sufficient };
}

/** Point metrics of one (head, model hash) cell or a pooled cell. No bootstrap. */
export function cellMetrics(rows: readonly EvalRow[]): CellMetrics {
  const resolved = rows.filter((r) => r.status !== "unresolvable");
  const scored = scoredRows(rows);
  const unres = rows.filter((r) => r.status === "unresolvable");
  const deaths = resolved.filter((r) => r.status === "dead").length;
  const reasons = { price: 0, reserve: 0, delisted: 0, inactive: 0 };
  for (const r of resolved) if (r.status === "dead" && r.deathReason) reasons[r.deathReason]++;
  const pools = new Set(resolved.map((r) => r.pool)).size;
  const bound = (y: 0 | 1) => fin(brierScore([...scored, ...unres.map((r) => ({ p: r.p, y }))]));
  const a = pairedDelta(rows, (r) => r.pA);
  const b = pairedDelta(rows, (r) => r.pB);
  return {
    n: rows.length,
    resolved: resolved.length,
    deaths,
    survivals: resolved.length - deaths,
    pools,
    unresolvable: unres.length,
    unresolvable_ohlcv: unres.filter((r) => r.reason === "ohlcv").length,
    unresolvable_reserve: unres.filter((r) => r.reason === "reserve").length,
    delisted: reasons.delisted,
    death_reasons: reasons,
    brier: fin(brierScore(scored)),
    log_loss: fin(logLoss(scored)),
    auc: fin(rocAuc(scored)),
    ece: fin(expectedCalibrationError(scored)),
    reliability: equalMassBins(scored),
    brier_unresolvable_as_dead: bound(1),
    brier_unresolvable_as_alive: bound(0),
    brier_delisted_as_alive: fin(
      brierScore(resolved.map((r) => ({ p: r.p, y: r.deathReason === "delisted" ? 0 : yOf(r) }))),
    ),
    brier_a: fin(a.brier),
    n_a: a.n,
    delta_brier_a: fin(a.delta),
    brier_b: fin(b.brier),
    n_b: b.n,
    delta_brier_b: fin(b.delta),
    sufficient_sample: isSufficient(resolved.length, pools, deaths),
    sufficient_sample_a: a.sufficient,
    sufficient_sample_b: b.sufficient,
    incomplete: rows.length > 0 && unres.length / rows.length > INCOMPLETE_FRAC,
  };
}

// ---------- bootstrap ----------

export const BOOTSTRAP_RESAMPLES = 1000;
export const BOOTSTRAP_SEED = 20261203;

/** mulberry32: small deterministic PRNG with values in [0, 1). */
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

/** Linear-interpolation quantile (type 7) of an ascending array. */
export function quantileSorted(xs: readonly number[], q: number): number {
  if (xs.length === 0) return Number.NaN;
  const h = (xs.length - 1) * q;
  const lo = Math.floor(h);
  const a = xs[lo] ?? Number.NaN;
  const b = xs[Math.ceil(h)] ?? Number.NaN;
  return a + (h - lo) * (b - a);
}

export type Ci = { lo: number; hi: number; valid: number };
export type BootstrapStat = (rows: readonly EvalRow[]) => number;

/** Bootstrapped by default: model metrics and the paired ΔBrier against baselines A and B. */
export const DEFAULT_BOOTSTRAP_STATS: Readonly<Record<string, BootstrapStat>> = {
  brier: (rows) => brierScore(scoredRows(rows)),
  log_loss: (rows) => logLoss(scoredRows(rows)),
  auc: (rows) => rocAuc(scoredRows(rows)),
  ece: (rows) => expectedCalibrationError(scoredRows(rows)),
  delta_brier_a: (rows) => pairedDelta(rows, (r) => r.pA).delta,
  delta_brier_b: (rows) => pairedDelta(rows, (r) => r.pB).delta,
};

/**
 * Percentile bootstrap that resamples groups (pools, or UTC commit days) with replacement, all rows of a group
 * together. Paired: every statistic is computed on the same resampled rows in each replicate. Replicates where a
 * statistic is NaN (e.g. AUC without events) are dropped for that statistic; `valid` counts the rest. Groups are
 * ordered by key (UTF-8 bytes) before drawing, so the result depends only on the rows and the seed.
 */
export function groupedBootstrapCi(
  rows: readonly EvalRow[],
  groupOf: (r: EvalRow) => string,
  stats: Readonly<Record<string, BootstrapStat>> = DEFAULT_BOOTSTRAP_STATS,
  opts: { resamples?: number; seed?: number; level?: number } = {},
): Record<string, Ci | null> {
  const resamples = opts.resamples ?? BOOTSTRAP_RESAMPLES;
  const alpha = (1 - (opts.level ?? 0.95)) / 2;
  const groups = new Map<string, EvalRow[]>();
  // Rows sorted by id first: float sums then do not depend on the input order.
  for (const r of [...rows].sort((a, b) => compareUtf8(a.id, b.id))) {
    const k = groupOf(r);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const keys = [...groups.keys()].sort(compareUtf8);
  const entries = Object.entries(stats);
  const draws = new Map<string, number[]>(entries.map(([n]) => [n, []]));
  if (keys.length > 0) {
    const rand = mulberry32(opts.seed ?? BOOTSTRAP_SEED);
    for (let b = 0; b < resamples; b++) {
      const sample: EvalRow[] = [];
      for (let i = 0; i < keys.length; i++) {
        const g = groups.get(keys[Math.floor(rand() * keys.length)] as string) ?? [];
        for (const r of g) sample.push(r);
      }
      for (const [n, f] of entries) {
        const v = f(sample);
        if (Number.isFinite(v)) draws.get(n)?.push(v);
      }
    }
  }
  const out: Record<string, Ci | null> = {};
  for (const [n] of entries) {
    const xs = (draws.get(n) ?? []).sort((x, y) => x - y);
    out[n] =
      xs.length === 0 ? null : { lo: quantileSorted(xs, alpha), hi: quantileSorted(xs, 1 - alpha), valid: xs.length };
  }
  return out;
}
