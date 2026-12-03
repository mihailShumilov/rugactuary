/**
 * The one confirmatory test (protocol P1 §7), run once for the analysis time. Pure: no I/O.
 *
 * Eligible rows for head H: (a) the record's model hash has `kind` ≠ `rates` and its head H is not `baseline_a`;
 * (b) window end e = floor_hour(s + H) ≤ analysis time − 30 h, s = the commit batch's block time (as the resolver
 * uses); (c) outcome dead / alive in a resolve batch confirmed on-chain at or before the analysis time (the latest
 * such outcome when a record has corrections); (d) a committed p_a. The 72 h head is primary; only if its eligible
 * rows miss the minimum sample is the same test run on the 24 h rows (never both). Exactly one result is returned.
 */
import {
  CONFIRMATORY_ANALYSIS_AT,
  CONFIRMATORY_FALLBACK_HEAD,
  CONFIRMATORY_HEAD,
  CONFIRMATORY_WINDOW_END_LAG_S,
  type ConfirmatoryResult,
  type ConfirmatorySample,
  type ModelOrderViolation,
} from "./api-types";
import { compareUtf8 } from "./batch";
import {
  BOOTSTRAP_RESAMPLES,
  BOOTSTRAP_SEED,
  type Ci,
  type EvalRow,
  fin,
  groupedBootstrapCi,
  meetsMinimumSample,
  pairedDelta,
  scoredRows,
} from "./evaluation";
import { sha256Hex } from "./hash";
import { canonicalize } from "./jcs";
import { windowEnd } from "./labels";
import { brierScore } from "./metrics";

export class ConfirmatoryInputError extends Error {
  override name = "ConfirmatoryInputError";
}

export const CONFIRMATORY_TEST_HEAD = CONFIRMATORY_HEAD;
export const CONFIRMATORY_TEST_FALLBACK_HEAD = CONFIRMATORY_FALLBACK_HEAD;
export type ConfirmatoryHead = typeof CONFIRMATORY_HEAD | typeof CONFIRMATORY_FALLBACK_HEAD;
const ORDER_HEADS: readonly ConfirmatoryHead[] = [CONFIRMATORY_HEAD, CONFIRMATORY_FALLBACK_HEAD];

/** What §7 needs from a committed, verified model.json. `rates` models are baseline A on every head. */
export type ConfirmatoryModel = { kind: "rates" | "lightgbm" | "logistic"; baselineAHeads: readonly number[] };

/** A model head that is neither a rates table nor a `baseline_a` head. */
export const headTrained = (m: ConfirmatoryModel, h: number): boolean =>
  m.kind !== "rates" && !m.baselineAHeads.includes(h);

/** One committed outcome of a record, in a confirmed resolve batch (block time `resolveConfirmedAt`). */
export type ConfirmatoryOutcomeRow = { ev: EvalRow; resolveBatchId: string; resolveConfirmedAt: number };

/**
 * A committed record (any head, any state). `committedAt` = its commit batch's on-chain block time (s). A record with
 * corrected outcomes may appear once per outcome version (same `id`); the latest outcome confirmed at or before the
 * analysis time is used.
 */
export type ConfirmatoryRow = {
  id: string;
  h: number;
  model_hash: string;
  committedAt: number;
  outcome: ConfirmatoryOutcomeRow | null;
};

/** The stored result without its envelope (`v`, `computed_at`). */
export type ConfirmatoryOutcome = Omit<ConfirmatoryResult, "v" | "computed_at">;

const modelOf = (models: ReadonlyMap<string, ConfirmatoryModel>, hash: string): ConfirmatoryModel => {
  const m = models.get(hash);
  if (!m) throw new ConfirmatoryInputError(`model ${hash.slice(0, 12)}: kind not verified`);
  return m;
};

/**
 * Protocol P1 §7 no-revert rule over commits before `analysisAt`: once a non-rates hash committed, no rates hash
 * commits; once a hash with head H ∈ {24, 72} trained committed, no hash with head H `baseline_a` (or rates)
 * commits. Returns every offending (hash, rule, head), sorted. Also used to refuse an `RA1|model` commit up front.
 */
export function modelOrderViolations(
  commits: readonly { model_hash: string; committedAt: number }[],
  models: ReadonlyMap<string, ConfirmatoryModel>,
  analysisAt: number = CONFIRMATORY_ANALYSIS_AT,
): ModelOrderViolation[] {
  const firstAt = new Map<string, number>();
  for (const c of commits) {
    if (c.committedAt >= analysisAt) continue;
    const t = firstAt.get(c.model_hash);
    if (t === undefined || c.committedAt < t) firstAt.set(c.model_hash, c.committedAt);
  }
  const hashes = [...firstAt.keys()].sort(compareUtf8);
  const firstCommitOf = (pred: (m: ConfirmatoryModel) => boolean) => {
    // First commit time of any hash meeting `pred` (+Infinity if none).
    let first = Number.POSITIVE_INFINITY;
    for (const h of hashes) if (pred(modelOf(models, h))) first = Math.min(first, firstAt.get(h) ?? first);
    return first;
  };
  const out: ModelOrderViolation[] = [];
  const add = (
    rule: ModelOrderViolation["rule"],
    h: ConfirmatoryHead | null,
    bad: (m: ConfirmatoryModel) => boolean,
    since: number,
  ) => {
    for (const hash of hashes) {
      if (!bad(modelOf(models, hash))) continue;
      const after = commits
        .filter((c) => c.model_hash === hash && c.committedAt > since && c.committedAt < analysisAt)
        .map((c) => c.committedAt);
      if (after.length) out.push({ model_hash: hash, rule, h, first_at: Math.min(...after) });
    }
  };
  add(
    "rates_after_non_rates",
    null,
    (m) => m.kind === "rates",
    firstCommitOf((m) => m.kind !== "rates"),
  );
  for (const h of ORDER_HEADS)
    add(
      "baseline_a_head_after_trained",
      h,
      (m) => !headTrained(m, h),
      firstCommitOf((m) => headTrained(m, h)),
    );
  return out.sort(
    (a, b) => compareUtf8(a.model_hash, b.model_hash) || compareUtf8(a.rule, b.rule) || (a.h ?? 0) - (b.h ?? 0),
  );
}

type Record1 = {
  id: string;
  h: number;
  model_hash: string;
  committedAt: number;
  outcome: ConfirmatoryOutcomeRow | null;
};

/** One entry per record id: the latest outcome confirmed at or before `analysisAt` (corrections, §7 (c)). */
function latestOutcomes(rows: readonly ConfirmatoryRow[], analysisAt: number): Record1[] {
  const byId = new Map<string, Record1>();
  for (const r of [...rows].sort((a, b) => compareUtf8(a.id, b.id))) {
    const o = r.outcome && r.outcome.resolveConfirmedAt <= analysisAt ? r.outcome : null;
    const cur = byId.get(r.id);
    if (!cur) {
      byId.set(r.id, { id: r.id, h: r.h, model_hash: r.model_hash, committedAt: r.committedAt, outcome: o });
      continue;
    }
    if (cur.h !== r.h || cur.model_hash !== r.model_hash || cur.committedAt !== r.committedAt)
      throw new ConfirmatoryInputError(`record ${r.id}: rows disagree on the committed record`);
    if (
      o &&
      (!cur.outcome ||
        o.resolveConfirmedAt > cur.outcome.resolveConfirmedAt ||
        (o.resolveConfirmedAt === cur.outcome.resolveConfirmedAt &&
          compareUtf8(o.resolveBatchId, cur.outcome.resolveBatchId) > 0))
    )
      cur.outcome = o;
  }
  return [...byId.values()];
}

/** Eligible rows of one head, with the counts of rows that meet (a)+(b) but fail (c) or (d). */
function selectHead(
  records: readonly Record1[],
  models: ReadonlyMap<string, ConfirmatoryModel>,
  head: ConfirmatoryHead,
  cutoff: number,
) {
  const ofHead = records.filter((r) => r.h === head);
  const ab = ofHead.filter(
    (r) => headTrained(modelOf(models, r.model_hash), head) && windowEnd(r.committedAt, head) <= cutoff,
  );
  const unresolved = ab.filter((r) => r.outcome === null).length;
  const unresolvable = ab.filter((r) => r.outcome?.ev.status === "unresolvable").length;
  const abc = ab.flatMap((r) => (r.outcome && r.outcome.ev.status !== "unresolvable" ? [r.outcome] : []));
  const eligible = abc.filter((o) => o.ev.pA !== null);
  const paired = eligible.map((o) => o.ev);
  const deaths = paired.filter((r) => r.status === "dead").length;
  const sample: ConfirmatorySample = {
    n: paired.length,
    pools: new Set(paired.map((r) => r.pool)).size,
    deaths,
    survivals: paired.length - deaths,
  };
  const hashesOf = (pred: (m: ConfirmatoryModel) => boolean) =>
    [...new Set(ofHead.map((r) => r.model_hash))].filter((x) => pred(modelOf(models, x))).sort(compareUtf8);
  return {
    sample,
    paired,
    eligible,
    unresolved,
    unresolvable,
    dropped_no_pa: abc.length - eligible.length,
    hashes: [...new Set(ab.map((r) => r.model_hash))].sort(compareUtf8),
    baseline_a_head_hashes: hashesOf((m) => m.kind !== "rates" && !headTrained(m, head)),
  };
}

const sampleSufficient = (s: ConfirmatorySample): boolean => meetsMinimumSample(s.n, s.pools, s.deaths);

/**
 * Protocol P1 §7 confirmatory test. `models` must hold a verified entry for every committed hash in `rows` (fail
 * closed: a missing one throws `ConfirmatoryInputError`). ΔBrier = Brier(p_death) − Brier(p_a) on the eligible rows;
 * 95% CI = the wider of the pool and the commit-day percentile bootstrap (seed 20261203); "beats_a" iff its upper
 * bound is < 0. 72 h first; the 24 h rows are selected only when the 72 h rows miss the minimum sample. Neither:
 * "not_evaluable" (head 24, fallback used). No-revert breaches are reported in `order_violations`.
 */
export async function confirmatoryTest(
  rows: readonly ConfirmatoryRow[],
  models: ReadonlyMap<string, ConfirmatoryModel>,
  opts: { analysisAt?: number; resamples?: number; seed?: number } = {},
): Promise<ConfirmatoryOutcome> {
  const analysisAt = opts.analysisAt ?? CONFIRMATORY_ANALYSIS_AT;
  const resamples = opts.resamples ?? BOOTSTRAP_RESAMPLES;
  const seed = opts.seed ?? BOOTSTRAP_SEED;
  const cutoff = analysisAt - CONFIRMATORY_WINDOW_END_LAG_S;
  const records = latestOutcomes(rows, analysisAt);
  const committedBefore = records.filter((r) => r.committedAt < analysisAt);
  for (const r of committedBefore) modelOf(models, r.model_hash);

  const primary = selectHead(committedBefore, models, CONFIRMATORY_TEST_HEAD, cutoff);
  const fallbackUsed = !sampleSufficient(primary.sample);
  const head: ConfirmatoryHead = fallbackUsed ? CONFIRMATORY_TEST_FALLBACK_HEAD : CONFIRMATORY_TEST_HEAD;
  // The 24 h rows are only ever selected when the 72 h rows miss the minimum sample.
  const sel = fallbackUsed ? selectHead(committedBefore, models, head, cutoff) : primary;
  const { paired, sample } = sel;
  const d = pairedDelta(paired, (r) => r.pA);
  const ids = paired.map((r) => r.id).sort(compareUtf8);
  const base = {
    analysis_at: analysisAt,
    window_end_cutoff: cutoff,
    head,
    fallback_used: fallbackUsed,
    primary_sample: fallbackUsed ? primary.sample : null,
    hashes: sel.hashes,
    rates_hashes: [...new Set(committedBefore.map((r) => r.model_hash))]
      .filter((x) => modelOf(models, x).kind === "rates")
      .sort(compareUtf8),
    baseline_a_head_hashes: sel.baseline_a_head_hashes,
    unverified_hashes: [],
    order_violations: modelOrderViolations(committedBefore, models, analysisAt),
    resolve_batches: [...new Set(sel.eligible.map((o) => o.resolveBatchId))].sort(compareUtf8),
    rows_sha256: await sha256Hex(ids.join("\n")),
    n: sample.n,
    pools: sample.pools,
    deaths: sample.deaths,
    unresolvable: sel.unresolvable,
    unresolved: sel.unresolved,
    dropped_no_pa: sel.dropped_no_pa,
    brier_model: paired.length ? fin(brierScore(scoredRows(paired))) : null,
    brier_a: paired.length ? fin(d.brier) : null,
    delta_brier: paired.length ? fin(d.delta) : null,
    resamples,
    seed,
  };
  if (!sampleSufficient(sample))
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

/** §7: not every committed model.json verified by the deadline. No rows are scored; the hashes are listed. */
export async function confirmatoryProtocolFailure(
  unverifiedHashes: readonly string[],
  opts: { analysisAt?: number; resamples?: number; seed?: number } = {},
): Promise<ConfirmatoryOutcome> {
  const analysisAt = opts.analysisAt ?? CONFIRMATORY_ANALYSIS_AT;
  return {
    status: "protocol_failure",
    analysis_at: analysisAt,
    window_end_cutoff: analysisAt - CONFIRMATORY_WINDOW_END_LAG_S,
    head: CONFIRMATORY_TEST_HEAD,
    fallback_used: false,
    primary_sample: null,
    hashes: [],
    rates_hashes: [],
    baseline_a_head_hashes: [],
    unverified_hashes: [...new Set(unverifiedHashes)].sort(compareUtf8),
    order_violations: [],
    resolve_batches: [],
    rows_sha256: await sha256Hex(""),
    n: 0,
    pools: 0,
    deaths: 0,
    unresolvable: 0,
    unresolved: 0,
    dropped_no_pa: 0,
    brier_model: null,
    brier_a: null,
    delta_brier: null,
    ci_pool: null,
    ci_day: null,
    ci_used: null,
    resamples: opts.resamples ?? BOOTSTRAP_RESAMPLES,
    seed: opts.seed ?? BOOTSTRAP_SEED,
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

/** "72 h" or "24 h (fallback)": the label every reported result carries (§7). */
export const confirmatoryHeadLabel = (r: Pick<ConfirmatoryOutcome, "head" | "fallback_used">): string =>
  r.fallback_used ? `${r.head} h (fallback)` : `${r.head} h`;

/**
 * The protocol P1 §9 sentence for the confirmatory result, including the negative, not-evaluable and
 * protocol-failure cases, labelled with its head ("72 h" or "24 h (fallback)"). With no stored result it says when
 * the test runs, or (`now` past the analysis time) that it is pending.
 */
export function confirmatoryVerdict(
  r: Pick<
    ConfirmatoryOutcome,
    | "status"
    | "head"
    | "fallback_used"
    | "primary_sample"
    | "hashes"
    | "unverified_hashes"
    | "order_violations"
    | "n"
    | "pools"
    | "delta_brier"
    | "ci_pool"
    | "ci_day"
    | "ci_used"
  > | null,
  opts: { analysisAt?: number; now?: number } = {},
): string {
  const analysisAt = opts.analysisAt ?? CONFIRMATORY_ANALYSIS_AT;
  const when = new Date(analysisAt * 1000).toISOString().replace(".000Z", " UTC").replace("T", " ");
  if (r === null) {
    if (opts.now !== undefined && opts.now >= analysisAt)
      return `Pending: the confirmatory test is computed at the first nightly run after ${when}. Until it is stored, every number here is descriptive.`;
    return `The confirmatory test runs once at ${when} on the 72 h head (on the 24 h head only if the 72 h rows miss the minimum sample). Until then every number here is descriptive, and nothing supports a "beats baseline A" claim.`;
  }
  if (r.status === "protocol_failure")
    return `Protocol failure: not every committed model.json verified against its hash (${pooledNames(r.unverified_hashes)}), so the confirmatory test was not computed and no claim is made either way.`;
  const who = `the committed non-baseline models (pooled: ${pooledNames(r.hashes)})`;
  const ps = r.primary_sample;
  const breach = r.order_violations.length
    ? ` Protocol breach: ${r.order_violations.length} no-revert violation(s) of §7 are listed with the result.`
    : "";
  if (r.status === "not_evaluable") {
    if (r.fallback_used && ps)
      return `Not evaluable: at ${when} neither the 72 h rows (${ps.n} rows, ${ps.pools} pools) nor the 24 h fallback rows (${r.n} rows, ${r.pools} pools) of ${who} paired with baseline A met the protocol minimum sample, so no claim is made either way.${breach}`;
    return `Not evaluable: at ${when} the ${r.head} h rows of ${who} paired with baseline A (${r.n} rows, ${r.pools} pools) were below the protocol minimum sample, so no claim is made either way.${breach}`;
  }
  const label = confirmatoryHeadLabel(r);
  const why =
    r.fallback_used && ps
      ? ` The 72 h rows (${ps.n} rows, ${ps.pools} pools, ${ps.deaths} deaths) missed the minimum sample, so the pre-registered fallback ran on the 24 h head.`
      : "";
  const ci = r.ci_used === "day" ? r.ci_day : r.ci_pool;
  const range = ci ? `95% CI ${fmt3(ci.lo)} to ${fmt3(ci.hi)}, ${r.ci_used} bootstrap` : "no interval";
  const Who = who.charAt(0).toUpperCase() + who.slice(1);
  if (r.status === "beats_a")
    return `${label}: ${Who} beat baseline A on the pre-registered test: ΔBrier ${fmt3(r.delta_brier)} (${range}) over ${r.n} rows from ${r.pools} pools; the whole interval is below zero.${why}${breach}`;
  return `${label}: ${Who} do not beat baseline A on the pre-registered test: ΔBrier ${fmt3(r.delta_brier)} (${range}) over ${r.n} rows from ${r.pools} pools; the interval does not lie below zero.${why}${breach} Protocol §9 then calls for shipping the best-calibrated model.`;
}
