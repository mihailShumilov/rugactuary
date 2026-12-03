/**
 * Track-record evaluation (protocol P1 §7–§8). Pure: no I/O.
 *
 * Point metrics per (head, model hash) cell and pooled cells, the §8 unresolvable bounds, the delisted-as-alive
 * sensitivity, and the pool-grouped percentile bootstrap (seed 20261203).
 */
import {
  CONFIRMATORY_ANALYSIS_AT,
  type ConfirmatoryResult,
  type MetricsSnapshot,
  type MetricsSnapshotCell,
} from "./api-types";
import { compareUtf8 } from "./batch";
import { sha256Hex } from "./hash";
import { canonicalize } from "./jcs";
import { windowEnd } from "./labels";
import { brierScore } from "./metrics";
import { HEADS_H, type HeadH } from "./records";
import { LABEL_VERSION } from "./versions";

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

/** Protocol P1 §7 minimum sample on resolved rows (deaths and survivals counted from n). */
export const meetsMinimumSample = (n: number, pools: number, deaths: number): boolean =>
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
  const sufficient = meetsMinimumSample(n, pools.size, deaths);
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
    sufficient_sample: meetsMinimumSample(resolved.length, pools, deaths),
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

/**
 * CI of the observed death rate of each reliability bin. The bins of `equalMassBins(scoredRows(rows))` are fixed;
 * each replicate of `groupedBootstrapCi` (same groups, seed and paired draws) scores the mean outcome of the
 * resampled rows that belong to the bin (NaN, dropped, when none do). One entry per bin, in bin order.
 */
export function reliabilityBinCis(
  rows: readonly EvalRow[],
  groupOf: (r: EvalRow) => string,
  opts: { resamples?: number; seed?: number; level?: number } = {},
): (Ci | null)[] {
  const sorted = scoredRows(rows).sort((a, b) => a.p - b.p || compareUtf8(a.id, b.id));
  const sizes = equalMassBins(sorted).map((b) => b.n);
  const binOf = new Map<string, number>();
  let at = 0;
  sizes.forEach((size, b) => {
    for (const r of sorted.slice(at, at + size)) binOf.set(r.id, b);
    at += size;
  });
  const stats: Record<string, BootstrapStat> = {};
  sizes.forEach((_, b) => {
    stats[`bin${b}`] = (sample) => {
      let n = 0;
      let y = 0;
      for (const r of sample) {
        if (r.status === "unresolvable" || binOf.get(r.id) !== b) continue;
        n++;
        y += yOf(r);
      }
      return n === 0 ? Number.NaN : y / n;
    };
  });
  const cis = groupedBootstrapCi(rows, groupOf, stats, opts);
  return sizes.map((_, b) => cis[`bin${b}`] ?? null);
}

// ---------- metrics snapshot (the `metrics_snapshots.json` format: MetricsSnapshot in api-types.ts) ----------

export const METRICS_SNAPSHOT_VERSION = 1;
/** Pending records past e + 27 h count as overdue (ADR 003). */
export const OVERDUE_AFTER_S = 27 * 3600;

/** One committed record of a confirmed commit batch, with its outcome as an EvalRow (null while pending). */
export type SnapshotRecord = {
  h: HeadH;
  model_hash: string;
  block_time: number;
  ev: EvalRow | null;
  /** Pending and marked `invalid` by the resolver (permanent failure, logged). */
  invalid?: boolean;
};
export type SnapshotSkip = { h: number; model_hash: string; reason: string | null; n: number };

/**
 * Build a snapshot: per head, one cell per model hash (sorted) and one pooled cell. Hourly = point metrics;
 * nightly (`bootstrap`) adds CIs grouped by pool and by UTC commit day, and per-bin reliability CIs by pool.
 *
 * Baseline A comparison: rows committed by a `rates` model (`ratesHashes`: baseline A itself, e.g. M0, M0.1, whose
 * p_a equals its p) are left out of the paired ΔBrier vs A, in per-hash and pooled cells alike; each cell lists the
 * hashes whose rows the comparison uses (`baseline_a_hashes`).
 */
export function buildMetricsSnapshot(
  records: readonly SnapshotRecord[],
  skips: readonly SnapshotSkip[],
  now: number,
  opts: { bootstrap: boolean; resamples?: number; ratesHashes?: ReadonlySet<string> },
): MetricsSnapshot {
  const rates = opts.ratesHashes ?? new Set<string>();
  const cells: MetricsSnapshotCell[] = [];
  for (const h of HEADS_H) {
    const head = records.filter((j) => j.h === h);
    const models = [...new Set(head.map((j) => j.model_hash))].sort();
    for (const model of [...models, null]) {
      const part = model === null ? head : head.filter((j) => j.model_hash === model);
      if (part.length === 0 && model !== null) continue;
      const ev = part.flatMap((j) => (j.ev ? [j.ev] : []));
      const isRates = new Set(part.filter((j) => j.ev && rates.has(j.model_hash)).map((j) => j.ev?.id));
      // Rows of a rates model carry no baseline-A comparison (p_a = p); everything else is unchanged.
      const evA = ev.map((r) => (isRates.has(r.id) ? { ...r, pA: null } : r));
      const times = part.map((j) => j.block_time);
      const skipped: Record<string, number> = {};
      for (const k of skips.filter((x) => x.h === h && (model === null || x.model_hash === model)))
        skipped[k.reason ?? "unknown"] = (skipped[k.reason ?? "unknown"] ?? 0) + k.n;
      const cell: MetricsSnapshotCell = {
        h,
        model_hash: model,
        first_commit: times.length ? Math.min(...times) : null,
        last_commit: times.length ? Math.max(...times) : null,
        committed: part.length,
        pending: part.length - ev.length,
        overdue: part.filter((j) => j.ev === null && windowEnd(j.block_time, h) + OVERDUE_AFTER_S <= now).length,
        invalid: part.filter((j) => j.ev === null && j.invalid === true).length,
        skipped,
        baseline_a_hashes: [...new Set(part.map((j) => j.model_hash))].filter((x) => !rates.has(x)).sort(),
        metrics: cellMetrics(evA),
      };
      if (opts.bootstrap) {
        const o = opts.resamples === undefined ? {} : { resamples: opts.resamples };
        cell.ci_pool = groupedBootstrapCi(evA, (r) => r.pool, undefined, o);
        cell.ci_day = groupedBootstrapCi(evA, (r) => r.commitDay, undefined, o);
        cell.ci_reliability_pool = reliabilityBinCis(ev, (r) => r.pool, o);
      }
      cells.push(cell);
    }
  }
  return {
    v: METRICS_SNAPSHOT_VERSION,
    kind: opts.bootstrap ? "nightly" : "hourly",
    computed_at: now,
    label_version: LABEL_VERSION,
    note: "Rug Actuary estimate. Descriptive only; the one confirmatory test is stored separately (protocol P1 §7).",
    cells,
  };
}

// ---------- the confirmatory test (protocol P1 §7), run once at the analysis time ----------

export const CONFIRMATORY_TEST_HEAD = 72;

/**
 * A committed record with an outcome in a confirmed resolve batch. `resolveConfirmedAt` = that resolve batch's
 * on-chain block time: an outcome counts as known at the analysis time only if it was on-chain by then.
 */
export type ConfirmatoryRow = {
  h: number;
  model_hash: string;
  resolveBatchId: string;
  resolveConfirmedAt: number;
  ev: EvalRow;
};

export type ConfirmatoryOutcome = {
  status: "beats_a" | "does_not_beat_a" | "not_evaluable";
  analysis_at: number;
  head: 72;
  /** Non-rates hashes pooled by the test. */
  hashes: string[];
  /** Rates hashes (baseline A itself: M0, M0.1) whose rows were left out. */
  rates_hashes: string[];
  /** Confirmed resolve batches (block time ≤ analysis_at) holding the outcomes of the paired rows. */
  resolve_batches: string[];
  /** sha256 of the paired rows' prediction ids, sorted (UTF-8 order) and joined with "\n". */
  rows_sha256: string;
  /** Paired rows: resolved (dead | alive) with a committed p_a. */
  n: number;
  pools: number;
  deaths: number;
  unresolvable: number;
  /** Resolved non-rates 72 h rows dropped because they carry no committed p_a. */
  dropped_no_pa: number;
  brier_model: number | null;
  brier_a: number | null;
  delta_brier: number | null;
  ci_pool: Ci | null;
  ci_day: Ci | null;
  /** The interval the claim uses: the wider of pool and day bootstrap (§7: day sensitivity counts if wider). */
  ci_used: "pool" | "day" | null;
  resamples: number;
  seed: number;
};

/**
 * Protocol P1 §7 confirmatory test: 72 h records committed under non-`rates` hashes ("non-M0": `ratesHashes` = M0,
 * M0.1 and any other baseline-A model), whose outcome's resolve batch was confirmed on-chain at or before
 * `analysisAt`, pooled. ΔBrier = Brier(model) − Brier(committed p_a), paired 95% percentile bootstrap. Below the
 * minimum sample on the paired rows: "not_evaluable". "beats_a" iff the upper bound of the wider CI is < 0.
 */
export async function confirmatoryTest(
  rows: readonly ConfirmatoryRow[],
  ratesHashes: ReadonlySet<string>,
  opts: { analysisAt?: number; resamples?: number; seed?: number } = {},
): Promise<ConfirmatoryOutcome> {
  const analysisAt = opts.analysisAt ?? CONFIRMATORY_ANALYSIS_AT;
  const resamples = opts.resamples ?? BOOTSTRAP_RESAMPLES;
  const seed = opts.seed ?? BOOTSTRAP_SEED;
  const known = rows.filter((r) => r.h === CONFIRMATORY_TEST_HEAD && r.resolveConfirmedAt <= analysisAt);
  const inTest = known.filter((r) => !ratesHashes.has(r.model_hash));
  const resolved = inTest.filter((r) => r.ev.status !== "unresolvable");
  const pairedRows = resolved.filter((r) => r.ev.pA !== null);
  const paired = pairedRows.map((r) => r.ev);
  const deaths = paired.filter((r) => r.status === "dead").length;
  const pools = new Set(paired.map((r) => r.pool)).size;
  const d = pairedDelta(paired, (r) => r.pA);
  const ids = paired.map((r) => r.id).sort(compareUtf8);
  const base = {
    analysis_at: analysisAt,
    head: 72 as const,
    hashes: [...new Set(inTest.map((r) => r.model_hash))].sort(),
    rates_hashes: [...new Set(known.filter((r) => ratesHashes.has(r.model_hash)).map((r) => r.model_hash))].sort(),
    resolve_batches: [...new Set(pairedRows.map((r) => r.resolveBatchId))].sort(compareUtf8),
    rows_sha256: await sha256Hex(ids.join("\n")),
    n: paired.length,
    pools,
    deaths,
    unresolvable: inTest.length - resolved.length,
    dropped_no_pa: resolved.length - pairedRows.length,
    brier_model: paired.length ? fin(brierScore(scoredRows(paired))) : null,
    brier_a: paired.length ? fin(d.brier) : null,
    delta_brier: paired.length ? fin(d.delta) : null,
    resamples,
    seed,
  };
  if (!meetsMinimumSample(paired.length, pools, deaths))
    return { ...base, status: "not_evaluable", ci_pool: null, ci_day: null, ci_used: null };
  const stat = { delta: (rs: readonly EvalRow[]) => pairedDelta(rs, (r) => r.pA).delta };
  const o = { resamples, seed };
  const ciPool = groupedBootstrapCi(paired, (r) => r.pool, stat, o).delta ?? null;
  const ciDay = groupedBootstrapCi(paired, (r) => r.commitDay, stat, o).delta ?? null;
  const width = (c: Ci | null) => (c ? c.hi - c.lo : -1);
  const used = width(ciDay) > width(ciPool) ? "day" : "pool";
  const ci = used === "day" ? ciDay : ciPool;
  return {
    ...base,
    status: ci !== null && ci.hi < 0 ? "beats_a" : "does_not_beat_a",
    ci_pool: ciPool,
    ci_day: ciDay,
    ci_used: ci === null ? null : used,
  };
}

/**
 * sha256 of JCS(the stored confirmatory result): the value committed in its `RA1|confirmatory|<sha256>|at=…` memo.
 * Anyone can recompute it from `/api/track-record` `confirmatory.result`.
 */
export function confirmatoryResultSha256(result: ConfirmatoryResult): Promise<string> {
  return sha256Hex(canonicalize(result));
}

const fmt3 = (x: number | null) => (x === null ? "n/a" : x.toFixed(3));
const pooledNames = (hashes: readonly string[]) =>
  hashes.length ? hashes.map((h) => h.slice(0, 12)).join(", ") : "none committed";

/**
 * The protocol P1 §9 sentence for the confirmatory result, including the negative and not-evaluable cases. With no
 * stored result it says when the test runs, or (`now` past the analysis time) that it is pending.
 */
export function confirmatoryVerdict(
  r: Pick<
    ConfirmatoryOutcome,
    "status" | "hashes" | "n" | "pools" | "delta_brier" | "ci_pool" | "ci_day" | "ci_used"
  > | null,
  opts: { analysisAt?: number; now?: number } = {},
): string {
  const analysisAt = opts.analysisAt ?? CONFIRMATORY_ANALYSIS_AT;
  const when = new Date(analysisAt * 1000).toISOString().replace(".000Z", " UTC").replace("T", " ");
  if (r === null) {
    if (opts.now !== undefined && opts.now >= analysisAt)
      return `Pending: the confirmatory test is computed at the first nightly run after ${when}. Until it is stored, every number here is descriptive.`;
    return `The confirmatory test runs once at ${when} on the 72 h head. Until then every number here is descriptive, and nothing supports a "beats baseline A" claim.`;
  }
  const who = `the committed non-baseline models (pooled: ${pooledNames(r.hashes)})`;
  if (r.status === "not_evaluable")
    return `Not evaluable: at ${when} the 72 h rows of ${who} paired with baseline A (${r.n} rows, ${r.pools} pools) were below the protocol minimum sample, so no claim is made either way.`;
  const ci = r.ci_used === "day" ? r.ci_day : r.ci_pool;
  const range = ci ? `95% CI ${fmt3(ci.lo)} to ${fmt3(ci.hi)}, ${r.ci_used} bootstrap` : "no interval";
  const Who = who.charAt(0).toUpperCase() + who.slice(1);
  if (r.status === "beats_a")
    return `${Who} beat baseline A on the pre-registered test: ΔBrier ${fmt3(r.delta_brier)} (${range}) over ${r.n} rows from ${r.pools} pools; the whole interval is below zero.`;
  return `${Who} do not beat baseline A on the pre-registered test: ΔBrier ${fmt3(r.delta_brier)} (${range}) over ${r.n} rows from ${r.pools} pools; the interval does not lie below zero. Protocol §9 then calls for shipping the best-calibrated model.`;
}
