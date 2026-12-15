/**
 * PoolJob consumer: per decision point, tokenInfo → incremental trades/range → liquidity events → F1 → scope →
 * M0 predictions (BUILD_SPEC §6.6 A.3, protocol P1 §2/§4, ADR 002).
 *
 * The consumer never sleeps: a gate wait becomes msg.retry({ delaySeconds }). Every terminal outcome moves the
 * decision point out of `queued` (done or skipped with a reason) in the same D1 transaction that writes its rows,
 * so a redelivered message is a no-op.
 */
import { AuthError, B58, BudgetExceeded, type CoinGeckoClient, CoinGeckoHttpError } from "@rug-actuary/coingecko";
import {
  buildPredictionRecords,
  COMMIT_WINDOW_S,
  canonicalize,
  checkScope,
  computeFeatures,
  DECISION_OFFSETS_H,
  type DecisionSnapshot,
  FEATURE_VERSION,
  featuresCanonicalJson,
  featuresSha256,
  HEADS_H,
  type HeadH,
  type HeadInput,
  LABEL_VERSION,
  leafHash,
  type Model,
  type PredictionRecord,
  predictHead,
  predictionId,
  priceT0,
  type QuoteKind,
  type TokenSignals,
  toHex,
  tokenSignalsOf,
  tradesLast6h,
} from "@rug-actuary/core";
import { activeModelHash } from "@rug-actuary/db";
import { z } from "zod";
import { makeClient, parseBody, TokenInfo } from "../collector/cg";
import {
  CREATION_LEAD_S,
  fetchLiquidityEvents,
  fetchTradesIncremental,
  loadStoredTrades,
  TRADES_OVERLAP_S,
  TradesCapExceeded,
} from "../collector/trades";
import type { Log } from "../committer/ports";
import { jsonLog, redact } from "../committer/runtime";
import { loadActiveModel, modelCommittedOnChain } from "../predictor/model-store";

export const PoolJob = z.object({
  pool: B58,
  offset_h: z.union(DECISION_OFFSETS_H.map((h) => z.literal(h))),
  t0: z.number().int().positive(),
  snapshot_id: z.number().int().positive(),
  mode: z.enum(["forward", "backfill"]),
});
export type PoolJob = z.infer<typeof PoolJob>;

/** Collect cron period: a prediction joins the batch sealed at the next tick. */
export const CYCLE_S = 900;
/** Committer send deadline is t0 + 3600 − 300; the cycle's committer runs after the collector (≈ minutes). */
export const LATEST_CYCLE_AFTER_T0_S = COMMIT_WINDOW_S - 300 - 300;
/** A prediction written less than this before a tick goes to the tick after (avoids `batch_sealed`). */
export const CYCLE_GUARD_S = 120;
export const RATE_RETRY_S = 30;
/** 401 from CoinGecko: retry later without counting a job error (the key may be rotated). */
export const AUTH_RETRY_S = 300;
/**
 * Deliveries after which a gate-wait / auth retry gives up with a recorded reason instead of a silent DLQ
 * (queue max_retries is 20).
 */
export const MAX_DELIVERY_ATTEMPTS = 15;
/** Share of the daily soft cap the consumer may use; the rest is left to the cron (reserve observations first). */
export const CONSUMER_DAY_CAP_FRAC = 0.85;
export const ERROR_RETRY_S = 60;
/** PoolJob errors (D1 counter; gate-wait retries excluded) before `skipped: job_error`. */
export const MAX_ERROR_ATTEMPTS = 3;
/** The consumer may wait this long on the gate inside paging; beyond it, msg.retry (never a long sleep). */
export const GATE_WAIT_MS = 10_000;

export type JobDeps = {
  db: D1Database;
  raw: R2Bucket;
  models: R2Bucket;
  cg: CoinGeckoClient;
  now: () => number;
  log: Log;
  modelHash: string | null;
};

export type JobOutcome =
  | { kind: "ack"; status: "done" | "skipped" | "noop"; reason?: string }
  | { kind: "retry"; delaySeconds: number };

/**
 * Cycle batch id for a prediction written at `now`: the next collect tick (the current tick's committer has
 * already run or is running), plus the model hash prefix so one batch never mixes model hashes.
 */
export function cycleBatchId(cycleStart: number, modelHash: string): string {
  return `c-${new Date(cycleStart * 1000).toISOString().slice(0, 16)}Z-${modelHash.slice(0, 8)}`;
}

async function nextCycle(db: D1Database, now: number, modelHash: string): Promise<{ id: string; at: number }> {
  let at = Math.floor(now / CYCLE_S) * CYCLE_S + CYCLE_S;
  // Too close to the next tick: the write could land after that tick's committer sealed the batch.
  if (at - now < CYCLE_GUARD_S) at += CYCLE_S;
  for (;;) {
    const id = cycleBatchId(at, modelHash);
    const exists = await db.prepare("SELECT 1 AS x FROM batches WHERE batch_id = ?").bind(id).first();
    if (!exists) return { id, at };
    at += CYCLE_S; // sealed already: never write into a built batch (committer would skip as batch_sealed)
  }
}

type PointRow = { status: string; t0: number | null; snapshot_id: number | null };
type PoolRow = {
  dex_id: string;
  base_mint: string;
  quote_kind: QuoteKind;
  created_at: number;
  developer_address: string | null;
  last_trades_ts: number | null;
  gt_category_pumpfun: number | null;
  launchpad_details_present: number | null;
  trades_capped_at: number | null;
};

function skip(d: JobDeps, job: PoolJob, reason: string): D1PreparedStatement {
  return d.db
    .prepare(
      "UPDATE decision_points SET status = 'skipped', reason = ?, model_hash = ? WHERE pool_address = ? AND offset_h = ? AND status = 'queued' AND t0 = ?",
    )
    .bind(reason, d.modelHash, job.pool, job.offset_h, job.t0);
}

async function skipNow(d: JobDeps, job: PoolJob, reason: string): Promise<JobOutcome> {
  await skip(d, job, reason).run();
  d.log("info", "pool_job.skipped", { pool: job.pool, offset_h: job.offset_h, reason });
  return { kind: "ack", status: "skipped", reason };
}

/** tokenInfo, or null when the token is unknown (404): gt_score/dev/signals unavailable. */
async function tokenInfo(d: JobDeps, mint: string): Promise<TokenInfo | null> {
  try {
    const res = await d.cg.request("tokenInfo", { mint }, { category: "collector" });
    return parseBody(TokenInfo, "tokenInfo", res);
  } catch (e) {
    if (e instanceof CoinGeckoHttpError && e.status === 404) return null;
    throw e;
  }
}

const bit = (x: number | null): 0 | 1 | null => (x === null ? null : x === 1 ? 1 : 0);

/**
 * Counts CoinGecko calls made through the wrapped client: every attempt of a successful request, and one for a
 * request that failed after reaching the API (a gate refusal spends nothing).
 */
export function countingClient(cg: CoinGeckoClient): { cg: CoinGeckoClient; used: () => number } {
  let n = 0;
  const request: CoinGeckoClient["request"] = async (name, params, opts) => {
    try {
      const res = await cg.request(name, params, opts);
      n += res.meta.attempts;
      return res;
    } catch (e) {
      if (!(e instanceof BudgetExceeded)) n += 1;
      throw e;
    }
  };
  return { cg: { request }, used: () => n };
}

export async function processPoolJob(d: JobDeps, job: PoolJob, attempts = 1): Promise<JobOutcome> {
  const point = await d.db
    .prepare("SELECT status, t0, snapshot_id FROM decision_points WHERE pool_address = ? AND offset_h = ?")
    .bind(job.pool, job.offset_h)
    .first<PointRow>();
  if (point?.status !== "queued" || point.t0 !== job.t0) return { kind: "ack", status: "noop" };

  const counter = countingClient(d.cg);
  try {
    return await attempt({ ...d, cg: counter.cg }, job, attempts);
  } finally {
    // Per-point spend for the collector budget review (ADR 002 operations log); summed over deliveries.
    const used = counter.used();
    if (used > 0) {
      try {
        await d.db
          .prepare("UPDATE decision_points SET job_credits = job_credits + ? WHERE pool_address = ? AND offset_h = ?")
          .bind(used, job.pool, job.offset_h)
          .run();
      } catch (e) {
        d.log("error", "pool_job.credits_not_recorded", {
          pool: job.pool,
          offset_h: job.offset_h,
          used,
          error: e instanceof Error ? e.name : "unknown",
        });
      }
    }
  }
}

async function attempt(d: JobDeps, job: PoolJob, attempts: number): Promise<JobOutcome> {
  try {
    return await run(d, job);
  } catch (e) {
    if (e instanceof BudgetExceeded) {
      // A gate wait is not an error: it does not count towards MAX_ERROR_ATTEMPTS.
      if (e.scope === "rate_wait") {
        if (attempts >= MAX_DELIVERY_ATTEMPTS) return skipNow(d, job, "rate_wait_exhausted");
        return { kind: "retry", delaySeconds: RATE_RETRY_S };
      }
      return skipNow(d, job, "budget");
    }
    if (e instanceof AuthError) {
      d.log("error", "pool_job.auth_error", { pool: job.pool, offset_h: job.offset_h, attempts });
      if (attempts >= MAX_DELIVERY_ATTEMPTS) return skipNow(d, job, "auth_error");
      return { kind: "retry", delaySeconds: AUTH_RETRY_S }; // not a job error
    }
    if (e instanceof TradesCapExceeded) {
      // Sticky: later decision points of this pool skip with no CoinGecko call.
      await d.db
        .prepare("UPDATE pools SET trades_capped_at = COALESCE(trades_capped_at, ?) WHERE pool_address = ?")
        .bind(d.now(), job.pool)
        .run();
      d.log("warn", "pool_job.trades_cap", { pool: job.pool, offset_h: job.offset_h, message: e.message });
      return skipNow(d, job, "budget:trades_cap");
    }
    const row = await d.db
      .prepare(
        "UPDATE decision_points SET job_errors = job_errors + 1 WHERE pool_address = ? AND offset_h = ? RETURNING job_errors",
      )
      .bind(job.pool, job.offset_h)
      .first<{ job_errors: number }>();
    const errors = row?.job_errors ?? MAX_ERROR_ATTEMPTS;
    d.log("error", "pool_job.error", {
      pool: job.pool,
      offset_h: job.offset_h,
      errors,
      error: e instanceof Error ? e.name : "unknown",
      message: e instanceof Error ? redact(e.message).slice(0, 200) : null,
    });
    if (errors >= MAX_ERROR_ATTEMPTS) return skipNow(d, job, "job_error");
    return { kind: "retry", delaySeconds: ERROR_RETRY_S };
  }
}

async function run(d: JobDeps, job: PoolJob): Promise<JobOutcome> {
  const { t0 } = job;
  if (!d.modelHash) return skipNow(d, job, "no_model");
  // No records under a hash before a confirmed protocol / model memo names it (protocol P1 §2, §5).
  if (!(await modelCommittedOnChain(d.db, d.modelHash))) return skipNow(d, job, "model_not_committed");
  // t0 freshness: the committer would skip it as commit_late anyway; do not spend credits on it.
  if ((await nextCycle(d.db, d.now(), d.modelHash)).at > t0 + LATEST_CYCLE_AFTER_T0_S)
    return skipNow(d, job, "commit_late");

  let model: Model;
  try {
    model = await loadActiveModel(d.models, d.modelHash);
  } catch (e) {
    d.log("error", "pool_job.model_unavailable", {
      error: e instanceof Error ? e.name : "unknown",
      message: e instanceof Error ? redact(e.message).slice(0, 200) : null,
    });
    return skipNow(d, job, "model_invalid");
  }

  const pool = await d.db
    .prepare(
      `SELECT dex_id, base_mint, quote_kind, created_at, developer_address, last_trades_ts, gt_category_pumpfun,
         launchpad_details_present, trades_capped_at FROM pools WHERE pool_address = ?`,
    )
    .bind(job.pool)
    .first<PoolRow>();
  const snap = await d.db
    .prepare("SELECT reserve_usd FROM snapshots WHERE id = ? AND pool_address = ? AND ts = ?")
    .bind(job.snapshot_id, job.pool, t0)
    .first<{ reserve_usd: number | null }>();
  if (!pool || !snap) return skipNow(d, job, "missing_state");
  if (pool.trades_capped_at !== null) return skipNow(d, job, "budget:trades_cap"); // sticky, no API call

  // 1. Trades first (ascending chunks, resumable, never beyond t0), then the exact scope check: a point out of
  //    scope by activity or price spends no tokenInfo / liquidity credits.
  const start =
    pool.last_trades_ts !== null ? pool.last_trades_ts - TRADES_OVERLAP_S : pool.created_at - CREATION_LEAD_S;
  if (start < t0) await fetchTradesIncremental(d, job.pool, start, t0);
  const trades = await loadStoredTrades(d.raw, job.pool); // most recently fetched copy first
  const price = priceT0(trades, pool.base_mint, t0);
  const scope = checkScope({
    dex: pool.dex_id,
    quote: pool.quote_kind,
    baseMint: pool.base_mint,
    createdAt: pool.created_at,
    t0,
    trades6h: tradesLast6h(trades, t0),
    reserveT0: snap.reserve_usd,
    priceT0: price,
  });
  const scopeRow = d.db
    .prepare("UPDATE pools SET in_scope = ?, scope_reason = ? WHERE pool_address = ?")
    .bind(scope.inScope ? 1 : 0, scope.reason, job.pool);
  if (!scope.inScope) {
    await d.db.batch([scopeRow, skip(d, job, `scope:${scope.reason}`)]);
    d.log("info", "pool_job.out_of_scope", { pool: job.pool, offset_h: job.offset_h, reason: scope.reason });
    return { kind: "ack", status: "skipped", reason: `scope:${scope.reason}` };
  }
  if (price === null || snap.reserve_usd === null) return skipNow(d, job, "scope:no_price"); // unreachable after scope
  if (pool.dex_id !== "pumpswap" && pool.dex_id !== "meteora-damm-v2") return skipNow(d, job, "scope:dex");
  if (pool.quote_kind === "OTHER") return skipNow(d, job, "scope:quote");

  // 2. tokenInfo fresh for this point (gt_score_t0, baseline C only); developer and the literal launchpad signals
  //    are read at the pool's first prediction job and stored once.
  const info = await tokenInfo(d, pool.base_mint);
  const attrs = info?.data.attributes;
  const gtScore = attrs?.gt_score ?? null;
  const storedSignals =
    pool.gt_category_pumpfun !== null && pool.launchpad_details_present !== null
      ? {
          gtCategoryPumpfun: bit(pool.gt_category_pumpfun) ?? 0,
          launchpadDetailsPresent: bit(pool.launchpad_details_present) ?? 0,
        }
      : null;
  const signals: TokenSignals | null =
    storedSignals ?? (attrs ? tokenSignalsOf(attrs.gt_category_ids, attrs.launchpad_details) : null);
  const developer = pool.developer_address ?? attrs?.developer_address ?? null;

  // 3. Liquidity events (filtered to before t0 in features).
  const liq = await fetchLiquidityEvents(d.cg, job.pool);
  if (!liq.complete) d.log("warn", "pool_job.liquidity_capped", { pool: job.pool, n: liq.events.length });

  const snaps = (
    await d.db
      .prepare(
        "SELECT ts, offset_h AS offsetH, reserve_usd AS reserveUsd FROM snapshots WHERE pool_address = ? AND offset_h IS NOT NULL AND ts <= ? ORDER BY ts",
      )
      .bind(job.pool, t0)
      .all<DecisionSnapshot>()
  ).results;
  const vector = computeFeatures({
    t0,
    offsetH: job.offset_h,
    createdAt: pool.created_at,
    dex: pool.dex_id,
    quote: pool.quote_kind,
    tokenSignals: signals,
    baseMint: pool.base_mint,
    developer,
    reserveT0: snap.reserve_usd,
    trades,
    liquidityEvents: liq.events,
    liquidityComplete: liq.complete,
    snapshots: snaps,
  });
  const fJson = featuresCanonicalJson(vector);
  const fSha = await featuresSha256(vector);

  // The cycle is chosen right before the write (fetching may have taken minutes), then freshness is re-checked.
  const cycle = await nextCycle(d.db, d.now(), d.modelHash);
  if (cycle.at > t0 + LATEST_CYCLE_AFTER_T0_S) return skipNow(d, job, "commit_late");
  const heads = {} as Record<HeadH, HeadInput>;
  for (const h of HEADS_H) {
    const r = predictHead(model, {
      h,
      dex: pool.dex_id,
      quote: pool.quote_kind,
      offsetH: job.offset_h,
      features: vector.values,
    });
    // p_a / p_b come from the model's frozen baselines (a rates model IS baseline A: p_a = its p, p_b = null).
    heads[h] = { pDeath: r.p, pA: r.pA, pB: r.pB, lgd: r.lgd, elFrac: r.elFrac };
  }
  const records: PredictionRecord[] = buildPredictionRecords(
    {
      batch: cycle.id,
      pool: job.pool,
      mint: pool.base_mint,
      dex: pool.dex_id,
      quote: pool.quote_kind,
      t0,
      offsetH: job.offset_h,
      model: model.model_hash,
      fv: FEATURE_VERSION,
      lv: LABEL_VERSION,
      featuresSha256: fSha,
      gtScoreT0: gtScore,
      priceT0: price,
      reserveT0: snap.reserve_usd,
    },
    heads,
  );

  const guard =
    "EXISTS (SELECT 1 FROM decision_points WHERE pool_address = ? AND offset_h = ? AND status = 'queued' AND t0 = ?)";
  const inserts: D1PreparedStatement[] = [];
  for (const r of records) {
    const jcs = canonicalize(r);
    inserts.push(
      d.db
        .prepare(
          `INSERT INTO predictions (id, batch_id, pool_address, t0, offset_h, h, status, model_hash, feature_version,
             label_version, p_death, el_frac, lgd, price_t0, reserve_t0, gt_score_t0, record_jcs, leaf_hash)
           SELECT ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`,
        )
        .bind(
          predictionId(r.batch, r.pool, r.h),
          r.batch,
          r.pool,
          r.t0,
          r.offset_h,
          r.h,
          r.model,
          r.fv,
          r.lv,
          r.p_death,
          r.el_frac,
          r.lgd,
          r.price_t0,
          r.reserve_t0,
          r.gt_score_t0,
          jcs,
          toHex(await leafHash(new TextEncoder().encode(jcs))),
          job.pool,
          job.offset_h,
          t0,
        ),
    );
  }
  await d.db.batch([
    scopeRow,
    d.db
      .prepare("INSERT OR IGNORE INTO features (pool_address, t0, feature_version, json) VALUES (?, ?, ?, ?)")
      .bind(job.pool, t0, FEATURE_VERSION, fJson),
    d.db
      .prepare(
        `UPDATE pools SET developer_address = COALESCE(developer_address, ?),
           gt_category_pumpfun = COALESCE(gt_category_pumpfun, ?),
           launchpad_details_present = COALESCE(launchpad_details_present, ?) WHERE pool_address = ?`,
      )
      .bind(developer, signals?.gtCategoryPumpfun ?? null, signals?.launchpadDetailsPresent ?? null, job.pool),
    ...inserts,
    d.db
      .prepare(
        "UPDATE decision_points SET status = 'done', reason = NULL, model_hash = ? WHERE pool_address = ? AND offset_h = ? AND status = 'queued' AND t0 = ?",
      )
      .bind(model.model_hash, job.pool, job.offset_h, t0),
  ]);
  d.log("info", "pool_job.predicted", { pool: job.pool, offset_h: job.offset_h, batch: cycle.id, t0 });
  return { kind: "ack", status: "done" };
}

export type ConsumerOptions = { fetchImpl?: typeof fetch; now?: () => number; log?: Log };

export function jobDeps(env: Env, opts: ConsumerOptions = {}): JobDeps | null {
  if (!env.COINGECKO_API_KEY && !opts.fetchImpl) return null;
  const gate = env.CG_GATE.get(env.CG_GATE.idFromName("global"));
  return {
    db: env.DB,
    raw: env.RAW,
    models: env.PUBLIC,
    // A gate wait above GATE_WAIT_MS surfaces as BudgetExceeded("rate_wait") → msg.retry.
    cg: makeClient({
      apiKey: env.COINGECKO_API_KEY ?? "",
      gate,
      raw: env.RAW,
      maxGateWaitMs: GATE_WAIT_MS,
      dayCapFrac: CONSUMER_DAY_CAP_FRAC,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    }),
    now: opts.now ?? (() => Math.floor(Date.now() / 1000)),
    log: opts.log ?? jsonLog,
    modelHash: env.MODEL_HASH ?? null,
  };
}

export async function handlePoolJobs(
  batch: MessageBatch<unknown>,
  env: Env,
  opts: ConsumerOptions = {},
): Promise<void> {
  const base = jobDeps(env, opts);
  let deps = base;
  if (base) {
    try {
      deps = { ...base, modelHash: await activeModelHash(env.DB, env.MODEL_HASH) };
    } catch (e) {
      // Never predict under a guessed model. Delay every message, so a D1 outage does not use up their attempts.
      base.log("error", "pool_job.active_model_failed", { error: e instanceof Error ? e.name : "unknown" });
      for (const msg of batch.messages) msg.retry({ delaySeconds: ERROR_RETRY_S });
      return;
    }
  }
  for (const msg of batch.messages) {
    const parsed = PoolJob.safeParse(msg.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ level: "error", event: "pool_job.invalid", id: msg.id }));
      msg.ack(); // invalid messages never become valid; do not retry
      continue;
    }
    if (!deps) {
      jsonLog("error", "pool_job.no_api_key", { pool: parsed.data.pool });
      msg.retry({ delaySeconds: 300 });
      continue;
    }
    try {
      const out = await processPoolJob(deps, parsed.data, msg.attempts);
      if (out.kind === "retry") msg.retry({ delaySeconds: out.delaySeconds });
      else msg.ack();
    } catch (e) {
      // Infrastructure failure outside processPoolJob's own handling (e.g. D1 down): never fail the whole batch.
      deps.log("error", "pool_job.unhandled", {
        pool: parsed.data.pool,
        offset_h: parsed.data.offset_h,
        error: e instanceof Error ? e.name : "unknown",
        message: e instanceof Error ? redact(e.message).slice(0, 200) : null,
      });
      msg.retry({ delaySeconds: ERROR_RETRY_S });
    }
  }
}
