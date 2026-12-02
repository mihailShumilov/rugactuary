/**
 * PoolJob consumer: per decision point, tokenInfo → incremental trades/range → liquidity events → F1 → scope →
 * M0 predictions (BUILD_SPEC §6.6 A.3, protocol P1 §2/§4, ADR 002).
 *
 * The consumer never sleeps: a gate wait becomes msg.retry({ delaySeconds }). Every terminal outcome moves the
 * decision point out of `queued` (done or skipped with a reason) in the same D1 transaction that writes its rows,
 * so a redelivered message is a no-op.
 */
import { BudgetExceeded, type CoinGeckoClient, CoinGeckoHttpError } from "@rug-actuary/coingecko";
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
  type Launchpad,
  launchpadOf,
  leafHash,
  type Model,
  type PredictionRecord,
  predictHead,
  predictionId,
  priceT0,
  type QuoteKind,
  toHex,
  tradesLast6h,
} from "@rug-actuary/core";
import { z } from "zod";
import { makeClient, parseBody, TokenInfo } from "../collector/cg";
import {
  CREATION_LEAD_S,
  fetchLiquidityEvents,
  fetchTradesRange,
  loadStoredTrades,
  storeTrades,
  TRADES_OVERLAP_S,
  TradesCapExceeded,
} from "../collector/trades";
import type { Log } from "../committer/ports";
import { jsonLog, redact } from "../committer/runtime";
import { loadActiveModel } from "../predictor/model-store";

export const PoolJob = z.object({
  pool: z.string().min(32).max(44),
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
export const ERROR_RETRY_S = 60;
export const MAX_ERROR_ATTEMPTS = 3;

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
  launchpad: string | null;
  developer_address: string | null;
  last_trades_ts: number | null;
};

const LaunchpadZ = z.enum(["pumpfun", "letsbonk", "bags", "other"]).nullable();

function skip(db: D1Database, job: PoolJob, reason: string): D1PreparedStatement {
  return db
    .prepare(
      "UPDATE decision_points SET status = 'skipped', reason = ? WHERE pool_address = ? AND offset_h = ? AND status = 'queued' AND t0 = ?",
    )
    .bind(reason, job.pool, job.offset_h, job.t0);
}

async function skipNow(d: JobDeps, job: PoolJob, reason: string): Promise<JobOutcome> {
  await skip(d.db, job, reason).run();
  d.log("info", "pool_job.skipped", { pool: job.pool, offset_h: job.offset_h, reason });
  return { kind: "ack", status: "skipped", reason };
}

async function tokenInfo(d: JobDeps, mint: string): Promise<TokenInfo | null> {
  try {
    const res = await d.cg.request("tokenInfo", { mint }, { category: "collector" });
    return parseBody(TokenInfo, "tokenInfo", res);
  } catch (e) {
    if (e instanceof CoinGeckoHttpError && e.status === 404) return null; // token unknown: gt_score/dev absent
    throw e;
  }
}

export async function processPoolJob(d: JobDeps, job: PoolJob, attempts: number): Promise<JobOutcome> {
  const point = await d.db
    .prepare("SELECT status, t0, snapshot_id FROM decision_points WHERE pool_address = ? AND offset_h = ?")
    .bind(job.pool, job.offset_h)
    .first<PointRow>();
  if (point?.status !== "queued" || point.t0 !== job.t0) return { kind: "ack", status: "noop" };

  try {
    return await run(d, job);
  } catch (e) {
    if (e instanceof BudgetExceeded) {
      if (e.scope === "rate_wait") return { kind: "retry", delaySeconds: RATE_RETRY_S };
      return skipNow(d, job, "budget");
    }
    if (e instanceof TradesCapExceeded) return skipNow(d, job, "budget:trades_cap");
    d.log("error", "pool_job.error", {
      pool: job.pool,
      offset_h: job.offset_h,
      attempts,
      error: e instanceof Error ? e.name : "unknown",
      message: e instanceof Error ? redact(e.message).slice(0, 200) : null,
    });
    if (attempts >= MAX_ERROR_ATTEMPTS) return skipNow(d, job, "job_error");
    return { kind: "retry", delaySeconds: ERROR_RETRY_S };
  }
}

async function run(d: JobDeps, job: PoolJob): Promise<JobOutcome> {
  const { t0 } = job;
  if (!d.modelHash) return skipNow(d, job, "no_model");
  // t0 freshness: the committer would skip it as commit_late anyway; do not spend credits on it.
  if ((await nextCycle(d.db, d.now(), d.modelHash)).at > t0 + LATEST_CYCLE_AFTER_T0_S)
    return skipNow(d, job, "commit_late");

  let model: Model;
  try {
    model = await loadActiveModel(d.models, d.modelHash);
  } catch (e) {
    d.log("error", "pool_job.model_unavailable", {
      error: e instanceof Error ? e.name : "unknown",
      message: e instanceof Error ? e.message : null,
    });
    return skipNow(d, job, "model_invalid");
  }

  const pool = await d.db
    .prepare(
      "SELECT dex_id, base_mint, quote_kind, created_at, launchpad, developer_address, last_trades_ts FROM pools WHERE pool_address = ?",
    )
    .bind(job.pool)
    .first<PoolRow>();
  const snap = await d.db
    .prepare("SELECT reserve_usd FROM snapshots WHERE id = ? AND pool_address = ? AND ts = ?")
    .bind(job.snapshot_id, job.pool, t0)
    .first<{ reserve_usd: number | null }>();
  if (!pool || !snap) return skipNow(d, job, "missing_state");
  const snaps = (
    await d.db
      .prepare(
        "SELECT ts, offset_h AS offsetH, reserve_usd AS reserveUsd FROM snapshots WHERE pool_address = ? AND offset_h IS NOT NULL AND ts <= ?",
      )
      .bind(job.pool, t0)
      .all<DecisionSnapshot>()
  ).results;

  // GT Score fresh at every decision point (baseline C only); launchpad/developer are stored once per pool.
  const info = await tokenInfo(d, pool.base_mint);
  const attrs = info?.data.attributes;
  const gtScore = attrs?.gt_score ?? null;
  const launchpad: Launchpad | null =
    pool.launchpad !== null
      ? LaunchpadZ.parse(pool.launchpad)
      : attrs
        ? launchpadOf(
            [...(attrs.gt_category_ids ?? []), ...(attrs.categories ?? [])],
            attrs.launchpad_details !== null && attrs.launchpad_details !== undefined,
          )
        : null;
  const developer = pool.developer_address ?? attrs?.developer_address ?? null;

  // Trades: incremental, never beyond t0.
  const stored = await loadStoredTrades(d.raw, job.pool);
  const from =
    pool.last_trades_ts !== null ? pool.last_trades_ts - TRADES_OVERLAP_S : pool.created_at - CREATION_LEAD_S;
  if (from < t0) {
    const fresh = await fetchTradesRange(d.cg, job.pool, from, t0);
    await storeTrades(d.raw, job.pool, from, t0, fresh);
    stored.push(...fresh);
    await d.db
      .prepare("UPDATE pools SET last_trades_ts = MAX(COALESCE(last_trades_ts, 0), ?) WHERE pool_address = ?")
      .bind(t0, job.pool)
      .run();
  }
  const events = await fetchLiquidityEvents(d.cg, job.pool);

  const vector = computeFeatures({
    t0,
    offsetH: job.offset_h,
    createdAt: pool.created_at,
    dex: pool.dex_id,
    quote: pool.quote_kind,
    launchpad,
    baseMint: pool.base_mint,
    developer,
    reserveT0: snap.reserve_usd,
    trades: stored,
    liquidityEvents: events,
    snapshots: snaps,
  });
  const fJson = featuresCanonicalJson(vector);
  const fSha = await featuresSha256(vector);
  const price = priceT0(stored, pool.base_mint, t0);
  const scope = checkScope({
    dex: pool.dex_id,
    quote: pool.quote_kind,
    baseMint: pool.base_mint,
    createdAt: pool.created_at,
    t0,
    trades6h: tradesLast6h(stored, t0),
    reserveT0: snap.reserve_usd,
    priceT0: price,
  });

  const common: D1PreparedStatement[] = [
    d.db
      .prepare("INSERT OR IGNORE INTO features (pool_address, t0, feature_version, json) VALUES (?, ?, ?, ?)")
      .bind(job.pool, t0, FEATURE_VERSION, fJson),
    d.db
      .prepare(
        `UPDATE pools SET launchpad = COALESCE(launchpad, ?), developer_address = COALESCE(developer_address, ?),
           in_scope = ?, scope_reason = ? WHERE pool_address = ?`,
      )
      .bind(launchpad, developer, scope.inScope ? 1 : 0, scope.reason, job.pool),
  ];
  if (!scope.inScope) {
    await d.db.batch([...common, skip(d.db, job, `scope:${scope.reason}`)]);
    d.log("info", "pool_job.out_of_scope", { pool: job.pool, offset_h: job.offset_h, reason: scope.reason });
    return { kind: "ack", status: "skipped", reason: `scope:${scope.reason}` };
  }
  if (price === null || snap.reserve_usd === null) return skipNow(d, job, "scope:no_price"); // unreachable after scope
  if (pool.dex_id !== "pumpswap" && pool.dex_id !== "meteora-damm-v2") return skipNow(d, job, "scope:dex");
  if (pool.quote_kind === "OTHER") return skipNow(d, job, "scope:quote");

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
    // M0 IS baseline A (protocol P1 §5), so p_a is M0's own p. For a non-rates model the frozen A version is
    // not wired yet: p_a = null. No frozen baseline B exists yet: p_b = null.
    heads[h] = { pDeath: r.p, pA: model.kind === "rates" ? r.p : null, pB: null, lgd: r.lgd, elFrac: r.elFrac };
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
    ...common,
    ...inserts,
    d.db
      .prepare(
        "UPDATE decision_points SET status = 'done', reason = NULL WHERE pool_address = ? AND offset_h = ? AND status = 'queued' AND t0 = ?",
      )
      .bind(job.pool, job.offset_h, t0),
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
    // maxGateWaitMs 0: a gate wait surfaces as BudgetExceeded("rate_wait") → msg.retry, never a sleep.
    cg: makeClient({
      apiKey: env.COINGECKO_API_KEY ?? "",
      gate,
      raw: env.RAW,
      maxGateWaitMs: 0,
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
  const deps = jobDeps(env, opts);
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
    const out = await processPoolJob(deps, parsed.data, msg.attempts);
    if (out.kind === "retry") msg.retry({ delaySeconds: out.delaySeconds });
    else msg.ack();
  }
}
