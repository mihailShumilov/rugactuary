/**
 * Hourly resolver (BUILD_SPEC §6.6 B, protocol P1 §3 and §8).
 *
 * 1. Seal orphaned resolve batches (outcomes written by a run that died before sealing).
 * 2. Candidates: committed predictions of confirmed commit batches with e ≤ now − 1 h and no outcome.
 * 3. OHLCV: at most 3 attempts per prediction at ≈ e + 1 h, e + 6 h, e + 24 h (core `ohlcvAttemptDue`). The first
 *    valid series is kept (raw response in R2 RAW via the client, carry-forward series in D1) and never replaced.
 *    A budget refusal or a 401 is not an attempt: the row waits for the next hour and is never mislabelled.
 * 4. Reserve: the collector's `end` / `recheck` rows in `reserve_observations` (no CoinGecko call here).
 * 5. core `decideOutcome` → final outcome or wait. Final outcomes are written once (INSERT OR IGNORE) with this
 *    run's resolve batch id for their head, then sealed: one batch per head (protocol §8), Merkle root of the
 *    outcome records, batch Brier over its dead/alive rows, `for=` hash of the referenced commit batches. The
 *    committer sends the `RA1|resolve|…` memo like any other batch.
 */
import { AuthError, BudgetExceeded, type CoinGeckoClient, CoinGeckoHttpError } from "@rug-actuary/coingecko";
import {
  buildBatch,
  buildOutcomeRecord,
  type Candle,
  canonicalize,
  commitBatchesHash,
  decideOutcome,
  HEADS_H,
  type HeadH,
  HOUR_S,
  LABEL_VERSION,
  LabelError,
  type LabelOutcome,
  OHLCV_MAX_ATTEMPTS,
  type OhlcvState,
  OutcomeRecord,
  ohlcvAttemptDue,
  outcomeInput,
  PredictionRecord,
  parseOhlcvList,
  parsePredictionId,
  prepareSeries,
  type ReserveObservation,
  resolveBatchBrier,
  windowEnd,
} from "@rug-actuary/core";
import { resolveMemo } from "@rug-actuary/solana";
import { z } from "zod";
import { batchFileKey } from "../committer/committer";
import { type BatchRow, type CommitterStore, ConcurrencyConflict, type Log } from "../committer/ports";
import { redact } from "../committer/redact";

/** Upper bound of OHLCV calls in one hourly run (resolver budget guard); the rest wait for the next hour. */
export const MAX_OHLCV_CALLS_PER_RUN = 400;
/** Candidates read per run (ordered by e). */
export const CANDIDATE_LIMIT = 5000;
/** Outcomes of a resolve batch id older than this without a batch row are sealed by a later run. */
export const ORPHAN_AFTER_S = 1800;

export class ResolverInvariant extends Error {
  override name = "ResolverInvariant";
}

export type ResolverDeps = {
  db: D1Database;
  cg: CoinGeckoClient;
  store: CommitterStore;
  now: () => number;
  log: Log;
  protocolHash: string | null;
  publicBaseUrl: string | null;
  maxOhlcvCalls?: number;
};

export type ResolveSummary = {
  candidates: number;
  ohlcvCalls: number;
  ohlcvValid: number;
  ohlcvFailedAttempts: number;
  ohlcvStopped: string | null;
  waiting: number;
  dead: number;
  alive: number;
  unresolvable: number;
  invalid: number;
  batches: string[];
};

const errFields = (e: unknown) => ({
  error: e instanceof Error ? e.name : "unknown",
  message: e instanceof Error ? redact(e.message).slice(0, 200) : null,
});

const E_SQL = "((b.block_time + p.h * 3600) / 3600) * 3600";

const CandidateRow = z.object({
  id: z.string(),
  record_jcs: z.string(),
  s: z.number().int(),
  e: z.number().int(),
  ohlcv_status: z.enum(["pending", "valid", "failed", "invalid"]).nullable(),
  attempts: z.number().int().nullable(),
  last_attempt_at: z.number().int().nullable(),
  series_json: z.string().nullable(),
  end_at: z.number().int().nullable(),
  end_present: z.number().int().nullable(),
  end_reserve: z.number().nullable(),
  re_at: z.number().int().nullable(),
  re_present: z.number().int().nullable(),
  re_reserve: z.number().nullable(),
});
type CandidateRow = z.infer<typeof CandidateRow>;

const SeriesJson = z.array(
  z.object({ t: z.number().int(), o: z.number(), h: z.number(), l: z.number(), c: z.number(), v: z.number() }),
);
const OhlcvBody = z.object({ data: z.object({ attributes: z.object({ ohlcv_list: z.array(z.unknown()) }) }) });

/** `r-<YYYY-MM-DDTHH:MM:SSZ>-<h>h`: unique per run and head (core BatchId charset). */
export function resolveBatchId(now: number, h: HeadH): string {
  return `r-${new Date(now * 1000).toISOString().slice(0, 19)}Z-${h}h`;
}

async function candidates(db: D1Database, now: number): Promise<CandidateRow[]> {
  const res = await db
    .prepare(
      `SELECT p.id AS id, p.record_jcs AS record_jcs, b.block_time AS s, ${E_SQL} AS e,
              r.status AS ohlcv_status, r.attempts AS attempts, r.last_attempt_at AS last_attempt_at,
              r.series_json AS series_json,
              oe.observed_at AS end_at, oe.present AS end_present, oe.reserve_usd AS end_reserve,
              orc.observed_at AS re_at, orc.present AS re_present, orc.reserve_usd AS re_reserve
       FROM predictions p
       JOIN batches b ON b.batch_id = p.batch_id
       LEFT JOIN outcomes o ON o.prediction_id = p.id
       LEFT JOIN resolver_ohlcv r ON r.prediction_id = p.id
       LEFT JOIN reserve_observations oe ON oe.pool_address = p.pool_address AND oe.e = ${E_SQL} AND oe.kind = 'end'
       LEFT JOIN reserve_observations orc ON orc.pool_address = p.pool_address AND orc.e = ${E_SQL} AND orc.kind = 'recheck'
       WHERE p.status = 'committed' AND b.kind = 'commit' AND b.status = 'confirmed' AND b.block_time IS NOT NULL
         AND o.prediction_id IS NULL AND (r.status IS NULL OR r.status <> 'invalid') AND ${E_SQL} + ${HOUR_S} <= ?1
       ORDER BY e, p.id
       LIMIT ${CANDIDATE_LIMIT}`,
    )
    .bind(now)
    .all();
  return z.array(CandidateRow).parse(res.results);
}

const observation = (at: number | null, present: number | null, reserve: number | null): ReserveObservation | null =>
  at === null || present === null ? null : { observedAt: at, present: present === 1, reserveUsd: reserve };

type AttemptResult =
  | { kind: "valid"; series: Candle[] }
  | { kind: "failed"; error: string }
  | { kind: "stop"; why: string };

async function fetchSeries(
  cg: CoinGeckoClient,
  pool: string,
  e: number,
  h: HeadH,
): Promise<AttemptResult & { rawKey?: string | null; fetchedAt?: number }> {
  try {
    const res = await cg.request(
      "poolOhlcv",
      {
        address: pool,
        timeframe: "hour",
        aggregate: 1,
        currency: "usd",
        token: "base",
        include_empty_intervals: true,
        before_timestamp: e,
        limit: h + 2,
      },
      { category: "resolver" },
    );
    const body = OhlcvBody.safeParse(res.data);
    if (!body.success) return { kind: "failed", error: "schema", rawKey: res.meta.rawKey };
    let series: Candle[] | null;
    try {
      series = prepareSeries(parseOhlcvList(body.data.data.attributes.ohlcv_list), e);
    } catch {
      return { kind: "failed", error: "schema", rawKey: res.meta.rawKey };
    }
    if (series === null) return { kind: "failed", error: "empty", rawKey: res.meta.rawKey };
    return { kind: "valid", series, rawKey: res.meta.rawKey, fetchedAt: res.meta.fetchedAt };
  } catch (err) {
    if (err instanceof BudgetExceeded) return { kind: "stop", why: `budget:${err.scope}` };
    if (err instanceof AuthError) return { kind: "stop", why: "auth" };
    // Protocol §3 attempt failures: an HTTP error from CoinGecko, or a 2xx with an invalid body / empty series.
    if (err instanceof CoinGeckoHttpError) return { kind: "failed", error: `http_${err.status}` };
    if (err instanceof SyntaxError) return { kind: "failed", error: "invalid_json" };
    // Anything else (network, timeout, gate / R2 failure) is ours, not CoinGecko's answer: not an attempt.
    return { kind: "stop", why: `infra:${err instanceof Error ? err.name : "unknown"}` };
  }
}

/** Record one attempt; optimistic on `attempts` so a concurrent run cannot double-count. */
async function recordAttempt(
  db: D1Database,
  a: { id: string; pool: string; e: number; attemptsBefore: number; now: number },
  r: AttemptResult & { rawKey?: string | null; fetchedAt?: number },
): Promise<boolean> {
  const attempts = a.attemptsBefore + 1;
  const status = r.kind === "valid" ? "valid" : attempts >= OHLCV_MAX_ATTEMPTS ? "failed" : "pending";
  const vals = [
    a.id,
    a.pool,
    a.e,
    status,
    attempts,
    a.now,
    r.kind === "failed" ? r.error : null,
    r.kind === "valid" ? (r.fetchedAt ?? a.now) : null,
    r.rawKey ?? null,
    r.kind === "valid" ? JSON.stringify(r.series) : null,
    JSON.stringify({ at: a.now, error: r.kind === "failed" ? r.error : null, raw_key: r.rawKey ?? null }),
  ];
  const res =
    a.attemptsBefore === 0
      ? await db
          .prepare(
            `INSERT OR IGNORE INTO resolver_ohlcv (prediction_id, pool_address, e, status, attempts, last_attempt_at,
               last_error, fetched_at, raw_key, series_json, attempts_log)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, json_array(json(?11)))`,
          )
          .bind(...vals)
          .run()
      : await db
          .prepare(
            `UPDATE resolver_ohlcv SET status = ?4, attempts = ?5, last_attempt_at = ?6, last_error = ?7,
               fetched_at = ?8, raw_key = ?9, series_json = ?10,
               attempts_log = json_insert(attempts_log, '$[#]', json(?11))
             WHERE prediction_id = ?1 AND status = 'pending' AND attempts = ?12`,
          )
          .bind(...vals, a.attemptsBefore)
          .run();
  return (res.meta.changes ?? 0) === 1;
}

function ohlcvState(row: CandidateRow): OhlcvState {
  if (row.ohlcv_status === "valid") {
    const series = SeriesJson.safeParse(JSON.parse(row.series_json ?? "null"));
    if (!series.success || series.data.length === 0) throw new ResolverInvariant(`${row.id}: stored series is invalid`);
    return { kind: "valid", series: series.data };
  }
  if (row.ohlcv_status === "failed") return { kind: "failed" };
  return { kind: "pending" };
}

/**
 * Failures that would repeat on every run (bad committed record, impossible stored series, label invariant): the row
 * is marked `invalid` and leaves the candidate set; metrics report it per cell. Anything else (D1, network) retries.
 */
function isPermanent(e: unknown): boolean {
  return (
    e instanceof ResolverInvariant || e instanceof LabelError || e instanceof z.ZodError || e instanceof SyntaxError
  );
}

async function markInvalid(db: D1Database, row: CandidateRow, e: unknown, now: number): Promise<void> {
  let pool = "";
  try {
    pool = parsePredictionId(row.id).pool;
  } catch {
    // keep "" — the prediction id itself is malformed; the row is still excluded by prediction_id
  }
  const error = `invalid:${e instanceof Error ? e.name : "unknown"}:${e instanceof Error ? redact(e.message).slice(0, 160) : ""}`;
  await db
    .prepare(
      `INSERT INTO resolver_ohlcv (prediction_id, pool_address, e, status, attempts, last_attempt_at, last_error)
       VALUES (?1, ?2, ?3, 'invalid', 0, ?4, ?5)
       ON CONFLICT(prediction_id) DO UPDATE SET status = 'invalid', last_error = ?5`,
    )
    .bind(row.id, pool, row.e, now, error)
    .run();
}

type Final = { id: string; h: HeadH; record: OutcomeRecord; pDeath: number };

/** One hourly resolver run. Never throws for a single row: a bad row is logged and counted as invalid. */
export async function resolveTick(d: ResolverDeps): Promise<ResolveSummary> {
  const now = d.now();
  const s: ResolveSummary = {
    candidates: 0,
    ohlcvCalls: 0,
    ohlcvValid: 0,
    ohlcvFailedAttempts: 0,
    ohlcvStopped: null,
    waiting: 0,
    dead: 0,
    alive: 0,
    unresolvable: 0,
    invalid: 0,
    batches: [],
  };
  s.batches.push(...(await sealOrphans(d, now)));

  const rows = await candidates(d.db, now);
  s.candidates = rows.length;
  if (rows.length === CANDIDATE_LIMIT)
    d.log("warn", "resolver.candidate_limit", { limit: CANDIDATE_LIMIT, note: "later rows wait for the next run" });
  const maxCalls = d.maxOhlcvCalls ?? MAX_OHLCV_CALLS_PER_RUN;
  const finals: Final[] = [];
  for (const row of rows) {
    try {
      const rec = PredictionRecord.parse(JSON.parse(row.record_jcs));
      if (rec.lv !== LABEL_VERSION) throw new ResolverInvariant(`${row.id}: label version ${rec.lv}`);
      if (parsePredictionId(row.id).h !== rec.h || windowEnd(row.s, rec.h) !== row.e)
        throw new ResolverInvariant(`${row.id}: record does not match its row`);
      let state = ohlcvState(row);
      const attempts = row.attempts ?? 0;
      if (
        state.kind === "pending" &&
        s.ohlcvStopped === null &&
        ohlcvAttemptDue(row.e, attempts, row.last_attempt_at, now)
      ) {
        if (s.ohlcvCalls >= maxCalls) s.ohlcvStopped = "run_cap";
        else {
          s.ohlcvCalls++;
          const r = await fetchSeries(d.cg, rec.pool, row.e, rec.h);
          if (r.kind === "stop") {
            s.ohlcvStopped = r.why;
            d.log("warn", "resolver.ohlcv_stopped", { why: r.why, id: row.id });
          } else {
            const recorded = await recordAttempt(
              d.db,
              { id: row.id, pool: rec.pool, e: row.e, attemptsBefore: attempts, now },
              r,
            );
            if (!recorded) {
              d.log("warn", "resolver.attempt_conflict", { id: row.id });
              continue;
            }
            if (r.kind === "valid") {
              s.ohlcvValid++;
              state = { kind: "valid", series: r.series };
            } else {
              s.ohlcvFailedAttempts++;
              d.log("warn", "resolver.ohlcv_attempt_failed", { id: row.id, attempt: attempts + 1, error: r.error });
              if (attempts + 1 >= OHLCV_MAX_ATTEMPTS) state = { kind: "failed" };
            }
          }
        }
      }
      const decision = decideOutcome({
        h: rec.h,
        s: row.s,
        priceRef: rec.price_t0,
        reserveRef: rec.reserve_t0,
        ohlcv: state,
        end: observation(row.end_at, row.end_present, row.end_reserve),
        recheck: observation(row.re_at, row.re_present, row.re_reserve),
        now,
      });
      if (decision.kind === "wait") {
        s.waiting++;
        continue;
      }
      finals.push({ id: row.id, h: rec.h, record: toRecord(row.id, decision.outcome), pDeath: rec.p_death });
    } catch (e) {
      s.invalid++;
      const permanent = isPermanent(e);
      d.log("error", "resolver.row_failed", { id: row.id, permanent, ...errFields(e) });
      if (permanent) {
        try {
          await markInvalid(d.db, row, e, now);
        } catch (inner) {
          d.log("error", "resolver.mark_invalid_failed", { id: row.id, ...errFields(inner) });
        }
      }
    }
  }

  for (const h of HEADS_H) {
    const mine = finals.filter((f) => f.h === h);
    if (mine.length === 0) continue;
    const batchId = resolveBatchId(now, h);
    // resolved_at is the write time (orphan detection measures from it, not from the run start).
    const written = await writeOutcomes(d.db, batchId, mine, d.now());
    for (const f of mine.filter((x) => written.has(x.id))) s[f.record.status]++;
    if (written.size === 0) continue;
    try {
      await sealResolveBatch(d, batchId, now);
      s.batches.push(batchId);
    } catch (e) {
      // Outcomes stay with this batch id; a later run seals them as orphans.
      d.log("error", "resolver.seal_failed", { batchId, ...errFields(e) });
    }
  }
  return s;
}

function toRecord(id: string, o: LabelOutcome): OutcomeRecord {
  return buildOutcomeRecord(outcomeInput(id, o));
}

async function writeOutcomes(
  db: D1Database,
  batchId: string,
  finals: readonly Final[],
  now: number,
): Promise<Set<string>> {
  const stmts = finals.map((f) => {
    const r = f.record;
    return db
      .prepare(
        `INSERT OR IGNORE INTO outcomes (prediction_id, label_version, h, status, reason, died, death_time, death_reason,
           end_price, end_price_ratio, end_reserve_usd, tail_volume_usd, reserve_observed_at, resolved_at,
           resolve_batch_id, record_jcs)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16
         WHERE NOT EXISTS (SELECT 1 FROM batches WHERE batch_id = ?15)`,
      )
      .bind(
        r.prediction_id,
        LABEL_VERSION,
        r.h,
        r.status,
        r.reason,
        r.died === null ? null : r.died ? 1 : 0,
        r.death_time,
        r.death_reason,
        r.end_price,
        r.end_price_ratio,
        r.end_reserve_usd,
        r.tail_volume_usd,
        r.reserve_observed_at,
        now,
        batchId,
        canonicalize(r),
      );
  });
  // One D1 batch = one transaction: a batch id's membership is complete before anyone can seal it. The NOT EXISTS
  // guard means an outcome can never join a resolve batch that another (overlapping) run has already sealed.
  const written = new Set<string>();
  for (let i = 0; i < stmts.length; i += 500) {
    const res = await db.batch(stmts.slice(i, i + 500));
    res.forEach((x, k) => {
      if ((x.meta.changes ?? 0) === 1) written.add((finals[i + k] as Final).id);
    });
  }
  return written;
}

/** Build the resolve batch of `batchId` from its stored outcomes and insert it as `built` for the committer. */
export async function sealResolveBatch(d: ResolverDeps, batchId: string, now: number): Promise<BatchRow | null> {
  if (await d.store.getBatch(batchId)) return null;
  const rows = await d.store.resolveOutcomes(batchId);
  const records = rows.map((r) => {
    if (r.recordJcs === null) throw new ResolverInvariant(`${batchId}: outcome ${r.predictionId} has no record`);
    return OutcomeRecord.parse(JSON.parse(r.recordJcs));
  });
  if (records.length === 0) return null;
  const built = await buildBatch(records);
  const pDeath = await committedPDeath(d.db, batchId);
  const { brier } = resolveBatchBrier(records, pDeath);
  const forHash = await commitBatchesHash(records.map((r) => parsePredictionId(r.prediction_id).batch));
  const memo = resolveMemo({ batchId, root: built.root, n: built.n, brier, forHash });
  const row: BatchRow = {
    batchId,
    kind: "resolve",
    createdAt: now,
    n: built.n,
    merkleRoot: built.root,
    protocolHash: d.protocolHash,
    modelHash: null,
    memo,
    txSig: null,
    slot: null,
    blockTime: null,
    publicUrl: d.publicBaseUrl ? `${d.publicBaseUrl}/${batchFileKey(batchId)}` : null,
    status: "built",
    lastValidBlockHeight: null,
    sentAt: null,
    error: null,
    failures: 0,
  };
  try {
    await d.store.insertBuiltBatch(row, []);
  } catch (e) {
    if (e instanceof ConcurrencyConflict) return null;
    throw e;
  }
  d.log("info", "resolver.sealed", {
    batchId,
    n: built.n,
    root: built.root,
    brier: Number.isFinite(brier) ? brier : null,
  });
  return row;
}

/** Committed p_death of every prediction referenced by a resolve batch (from the committed record bytes). */
async function committedPDeath(db: D1Database, batchId: string): Promise<Map<string, number>> {
  const res = await db
    .prepare(
      `SELECT p.id AS id, p.record_jcs AS record_jcs FROM outcomes o JOIN predictions p ON p.id = o.prediction_id
       WHERE o.resolve_batch_id = ?`,
    )
    .bind(batchId)
    .all();
  const rows = z.array(z.object({ id: z.string(), record_jcs: z.string() })).parse(res.results);
  return new Map(rows.map((r) => [r.id, PredictionRecord.parse(JSON.parse(r.record_jcs)).p_death]));
}

/** Resolve batch ids with outcomes but no batch row, older than ORPHAN_AFTER_S (their run died before sealing). */
async function sealOrphans(d: ResolverDeps, now: number): Promise<string[]> {
  const res = await d.db
    .prepare(
      `SELECT DISTINCT o.resolve_batch_id AS id FROM outcomes o
       LEFT JOIN batches b ON b.batch_id = o.resolve_batch_id
       WHERE b.batch_id IS NULL AND o.resolved_at <= ?`,
    )
    .bind(now - ORPHAN_AFTER_S)
    .all();
  const ids = z
    .array(z.object({ id: z.string() }))
    .parse(res.results)
    .map((r) => r.id);
  const sealed: string[] = [];
  for (const id of ids) {
    try {
      if (await sealResolveBatch(d, id, now)) sealed.push(id);
    } catch (e) {
      d.log("error", "resolver.orphan_seal_failed", { batchId: id, ...errFields(e) });
    }
  }
  return sealed;
}
