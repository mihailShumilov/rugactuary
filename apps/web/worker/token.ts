/**
 * Token screen API (BUILD_SPEC §11–§12, ADR 005): /api/token/:mint, /api/token/:mint/size, /api/cohorts and the SPA
 * entry for /t/*. Read-only. Every number is either a committed record value or a Rug Actuary estimate computed by
 * core (sizing only through `sizeFromPrediction`).
 */
import {
  BUY_P_DEATH_BLOCK,
  BudgetUsd,
  BuyableResponse,
  BuyQuote,
  type CohortCurve,
  CohortsResponse,
  cohortCurveView,
  cohortKey,
  computeDrivers,
  constantProductSlippage,
  DEFAULT_MAX_LOSS_USD,
  DRIVERS_CAVEAT,
  type DriversView,
  ESTIMATE_LABEL,
  F1_FEATURES,
  type F1Feature,
  FEATURE_META,
  type FeatureRow,
  formatFeatureValue,
  HEAD_END_STATE,
  type HeadView,
  isEstimateStale,
  isScopeDex,
  isTooRisky,
  kaplanMeier,
  kmObservationsFromHeads,
  LatestResponse,
  type LatestRow,
  LEVEL_BAND,
  LEVEL_MIN_N,
  type LevelRecord,
  levelBand,
  loadModel,
  lossHeadOf,
  MAX_BUDGET_USD,
  MAX_ESTIMATE_AGE_S,
  MIN_COHORT_N,
  type Model,
  ModelError,
  PRIMARY_HEAD,
  PredictionRecord,
  poolFee,
  predictHead,
  type QuoteKind,
  RATES_LOSS_CAVEAT,
  type Receipt,
  type ResolvedHead,
  reserveTier,
  type ScopeDex,
  SEVEN_DAY_NOTE,
  SIZING_UNAVAILABLE,
  SizeResponse,
  SizingError,
  type SizingView,
  type SlippageView,
  SURVIVAL_CAPTION,
  scopeReasonText,
  sizeFromPrediction,
  skipReasonText,
  slippageCurve,
  type TokenDataSource,
  TokenMode,
  TokenReport,
  tooRiskyMessage,
  wilsonInterval,
} from "@rug-actuary/core";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  batchFileKey,
  type CommittedRow,
  d1TokenSource,
  type PoolRow,
  packTokenSource,
  type ResolvedRow,
  TokenPack,
  type TokenSource,
} from "./data/token-source";
import { cachedValue, edgeCached } from "./edge-cache";

export type TokenBindings = {
  MODE: string;
  ASSETS?: Fetcher;
  DB?: D1Database;
  PUBLIC?: R2Bucket;
  PUBLIC_BASE_URL?: string;
  /** Public fee-payer address of the committer, shown in the verify one-liner (absent in fixtures). */
  COMMITTER_ADDRESS?: string;
};
type C = Context<{ Bindings: TokenBindings }>;

class ApiFailure extends Error {
  override name = "ApiFailure";
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const CACHE = {
  token: "public, max-age=60, stale-while-revalidate=300",
  size: "public, max-age=30",
  cohorts: "public, max-age=3600",
  latest: "public, max-age=60, stale-while-revalidate=120",
} as const;

const MintParam = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 token address");
/** Same bounds as the capped buy (1–1,000 USD), so the page never shows an S* the buy would refuse. */
const BudgetParam = BudgetUsd;

// ---------- source ----------

let packSource: Promise<TokenSource> | null = null;

export async function sourceOf(env: TokenBindings): Promise<TokenSource> {
  if (env.MODE === "fixtures") {
    packSource ??= import("../../../fixtures/web/token-pack.json").then((m) =>
      packTokenSource(TokenPack.parse(m.default)),
    );
    return packSource;
  }
  if (!env.DB || !env.PUBLIC) throw new ApiFailure(503, "unavailable", "Storage bindings are not configured");
  return d1TokenSource(env.DB, env.PUBLIC);
}

// Verified models are immutable for their hash.
const modelCache = new Map<string, Model>();

async function modelFor(source: TokenSource, hash: string): Promise<Model | null> {
  const hit = modelCache.get(hash);
  if (hit) return hit;
  const text = await source.modelJson(hash);
  if (text === null) return null;
  try {
    const model = await loadModel(JSON.parse(text), hash);
    if (modelCache.size >= 8) modelCache.delete(modelCache.keys().next().value as string);
    modelCache.set(hash, model);
    return model;
  } catch (e) {
    if (e instanceof ModelError || e instanceof SyntaxError) return null;
    throw e;
  }
}

// ---------- context ----------

type Ctx =
  | { kind: "unknown" }
  | { kind: "out_of_scope" | "no_forecast"; pool: PoolRow; reason: string | null }
  | {
      kind: "ok";
      pool: PoolRow;
      rows: CommittedRow[];
      records: Map<number, PredictionRecord>;
      model: Model;
      features: Record<string, number | null> | null;
    };

const FeatureJson = z.record(z.string(), z.number().nullable());

/** The latest in-scope pool of the mint with a committed forecast, else an honest "why not". */
async function resolveContext(source: TokenSource, mint: string): Promise<Ctx> {
  const pools = await source.poolsForMint(mint);
  if (pools.length === 0) return { kind: "unknown" };
  let best: { pool: PoolRow; rows: CommittedRow[] } | null = null;
  for (const pool of pools.slice(0, 5)) {
    const rows = await source.latestCommitted(pool.pool_address);
    const t0 = rows[0]?.t0;
    if (t0 !== undefined && (best === null || t0 > (best.rows[0]?.t0 ?? 0))) best = { pool, rows };
  }
  if (best === null) {
    const pool = pools.find((p) => p.in_scope === 1) ?? (pools[0] as PoolRow);
    const point = await source.lastPoint(pool.pool_address);
    const reason = point?.status === "skipped" ? point.reason : pool.in_scope === 0 ? pool.scope_reason : null;
    const outOfScope = pool.in_scope === 0 || (reason?.startsWith("scope:") ?? false);
    return {
      kind: outOfScope ? "out_of_scope" : "no_forecast",
      pool,
      reason: reason?.startsWith("scope:") ? reason.slice(6) : reason,
    };
  }
  const { pool, rows } = best;
  const records = new Map<number, PredictionRecord>();
  for (const r of rows) {
    const parsed = PredictionRecord.safeParse(JSON.parse(r.record_jcs));
    if (parsed.success) records.set(r.h, parsed.data);
  }
  const hash = rows[0]?.model_hash;
  const model = hash ? await modelFor(source, hash) : null;
  if (!hash || rows.length !== 3 || records.size !== 3 || model === null)
    return { kind: "no_forecast", pool, reason: "incomplete_record" };
  const t0 = rows[0]?.t0 ?? 0;
  const fj = await source.featuresJson(pool.pool_address, t0);
  const features = fj === null ? null : (FeatureJson.safeParse(JSON.parse(fj)).data ?? null);
  return { kind: "ok", pool, rows, records, model, features };
}

const featureValues = (f: Record<string, number | null> | null): number[] =>
  F1_FEATURES.map((n) => f?.[n] ?? Number.NaN);

/**
 * The head the page leads with: the protocol's primary head (72 h) unless it is a placeholder (a copy of a shorter
 * head's baseline A, e.g. M1's) while the loss head has a real estimate; then the loss head, which also feeds sizing.
 * Display only: the confirmatory test's head order (§7) does not change.
 */
export function displayHead(
  heads: ReadonlyArray<{ h: 24 | 72 | 168; placeholder: string | null }>,
  lossHead: 24 | 72 | 168,
): 24 | 72 | 168 {
  const primary = heads.find((x) => x.h === PRIMARY_HEAD);
  if (primary && primary.placeholder === null) return PRIMARY_HEAD;
  const loss = heads.find((x) => x.h === lossHead);
  return loss && loss.placeholder === null ? lossHead : PRIMARY_HEAD;
}

// ---------- sizing / slippage ----------

type Ok = Extract<Ctx, { kind: "ok" }>;

function marketOf(ctx: Ok): { dex: ScopeDex; reserve: number; price: number; fee: number; feeAssumed: boolean } | null {
  const t = ctx.records.get(PRIMARY_HEAD) ?? [...ctx.records.values()][0];
  if (!t || !isScopeDex(ctx.pool.dex_id)) return null;
  const f = poolFee(ctx.pool.dex_id, null); // pool_fee_percentage is not stored: the DEX default, flagged
  return { dex: ctx.pool.dex_id, reserve: t.reserve_t0, price: t.price_t0, ...f, feeAssumed: f.feeAssumed };
}

function slippageOf(ctx: Ok): SlippageView {
  const mk = marketOf(ctx);
  if (!mk) throw new ApiFailure(500, "bad_state", "Pool DEX is outside the model scope");
  return {
    fee: mk.fee,
    fee_assumed: mk.feeAssumed,
    reserve_t0: mk.reserve,
    method: "constant-product estimate",
    label: ESTIMATE_LABEL,
    points: slippageCurve(mk.reserve, mk.fee).map((p) => ({
      size_usd: p.sizeUsd,
      buy: p.buy,
      sell: p.sell,
      sell_at_death: p.sellAtDeath,
    })),
  };
}

type SizingInputs =
  | {
      ok: true;
      head: 24 | 72 | 168;
      p: number;
      losses: { lgd: number; lgdP90: number | null; survivorLoss: number };
      mk: NonNullable<ReturnType<typeof marketOf>>;
      batchId: string;
      t0: number;
    }
  | { ok: false; reason: string };

/**
 * The inputs of `sizeFromPrediction`, shared by the page (`sizingOf`) and the capped buy (`buyQuoteFor`, ADR 008):
 * p is the committed p_death of the model's loss head (rule S1), the losses come from the model's cohort tables.
 */
function sizingInputsOf(ctx: Ok): SizingInputs {
  const mk = marketOf(ctx);
  if (!mk) return { ok: false, reason: "Sizing is only defined for PumpSwap and Meteora DAMM v2 pools." };
  const head = lossHeadOf(ctx.model);
  const rec = ctx.records.get(head);
  const point = ctx.rows[0];
  if (!rec || !point) return { ok: false, reason: "The committed forecast for the loss head is missing." };
  if (ctx.model.kind !== "rates" && ctx.features === null)
    return {
      ok: false,
      reason: "The committed feature vector is not available, so the losses cannot be recomputed.",
    };
  const pred = predictHead(ctx.model, {
    h: head,
    dex: ctx.pool.dex_id,
    quote: ctx.pool.quote_kind,
    offsetH: point.offset_h,
    features: featureValues(ctx.features),
  });
  return {
    ok: true,
    head,
    p: rec.p_death,
    losses: { lgd: pred.lgd, lgdP90: pred.lgdP90, survivorLoss: pred.survivorLoss },
    mk,
    batchId: point.batch_id,
    t0: point.t0,
  };
}

/** The user's limits for the page's sizing (ADR 005 rev. 2): T always, B optional. */
type Limits = { tail: number; el: number | null };

/**
 * Page sizing. `asOf` is the staleness clock (the frozen pack's `now` in fixtures, as for the buy): past
 * MAX_ESTIMATE_AGE_S the numbers are still returned for reference but flagged `stale`, and the buy is refused.
 */
function sizingOf(ctx: Ok, limits: Limits, asOf: number): SizingView {
  const lim = { tail_limit_usd: limits.tail, el_limit_usd: limits.el };
  const none = (reason: string): SizingView => ({ available: false, reason, ...lim });
  const inputs = sizingInputsOf(ctx);
  if (!inputs.ok) return none(inputs.reason);
  const { head, mk } = inputs;
  try {
    // p is the committed p_death of the loss head (rule S1): the number that was published before the outcome.
    const res = sizeFromPrediction(
      { p: inputs.p, ...inputs.losses },
      {
        ...constantProductSlippage(mk.reserve, mk.fee),
        reserveT0Usd: mk.reserve,
        tailLimitUsd: limits.tail,
        elLimitUsd: limits.el,
      },
    );
    if (res === null) return none(SIZING_UNAVAILABLE);
    return {
      available: true,
      ...lim,
      binding: res.binding,
      age_s: Math.max(0, asOf - inputs.t0),
      stale: isEstimateStale(inputs.t0, asOf),
      buy_block: isTooRisky(inputs.p) ? tooRiskyMessage(head, inputs.p) : null,
      head,
      s_star: res.sStar,
      el_at_s_star: res.elAtSStar,
      tail_at_s_star: res.tailAtSStar,
      s_cap: res.sCap,
      losses_adjusted: res.lossesAdjusted,
      fee: mk.fee,
      fee_assumed: mk.feeAssumed,
      reserve_t0: mk.reserve,
      method: "constant-product estimate",
      exit_at_death: "at the collapse threshold",
      label: ESTIMATE_LABEL,
      curve: res.curve.map((p) => ({
        size_usd: p.sizeUsd,
        el: p.el,
        tail: p.tail,
        slip_in: p.slipIn,
        slip_out: p.slipOut,
        slip_out_dead: p.slipOutDead,
        above_cap: p.aboveCap,
      })),
    };
  } catch (e) {
    if (e instanceof SizingError) return none(`Sizing is not defined for this pool: ${e.message}`);
    throw e;
  }
}

// ---------- capped buy (Blink, /api/buy/build) ----------

/**
 * Capped-buy inputs from the same context and the same `sizeFromPrediction` inputs as the page's sizing (ADR 008),
 * so the page's S*, the Blink's S* and the buy cap are one number for given limits (T, B).
 */
export async function buyQuoteFor(env: TokenBindings, mint: string, nowS: number): Promise<BuyQuote> {
  return BuyQuote.parse(await rawBuyQuote(env, mint, nowS));
}

/** Evaluation time for staleness: the frozen pack's `now` in fixtures (a synthetic snapshot), else the clock. */
async function asOfFor(env: TokenBindings, nowS: number): Promise<number> {
  if (env.MODE !== "fixtures") return nowS;
  const m = await import("../../../fixtures/web/token-pack.json");
  return TokenPack.parse(m.default).now;
}

async function rawBuyQuote(env: TokenBindings, mint: string, nowS: number): Promise<BuyQuote> {
  const ctx = await resolveContext(await sourceOf(env), mint);
  const base = {
    mint,
    symbol: ctx.kind === "unknown" ? null : (ctx.pool.base_symbol ?? null),
    synthetic: env.MODE === "fixtures",
    sizingBlock: null,
    asOf: await asOfFor(env, nowS),
  };
  if (ctx.kind === "unknown")
    return {
      ...base,
      pool: null,
      scope: { in: false, reason: "not a token Rug Actuary tracks" },
      prediction: null,
      market: null,
    };
  if (ctx.kind !== "ok")
    return {
      ...base,
      pool: ctx.pool.pool_address,
      scope:
        ctx.kind === "out_of_scope" ? { in: false, reason: scopeReasonText(ctx.reason) } : { in: true, reason: null },
      prediction: null,
      market: null,
    };
  const inputs = sizingInputsOf(ctx);
  if (!inputs.ok) {
    // A forecast exists but sizing is undefined: keep p for the description, block the buy with the page's reason.
    const head = lossHeadOf(ctx.model);
    const rec = ctx.records.get(head);
    return {
      ...base,
      pool: ctx.pool.pool_address,
      scope: { in: true, reason: null },
      prediction: rec
        ? {
            h: head,
            p: rec.p_death,
            lgd: 0,
            lgdP90: null,
            survivorLoss: 0,
            t0: rec.t0,
            batchId: rec.batch,
            modelHash: ctx.model.model_hash,
          }
        : null,
      market: null,
      sizingBlock: inputs.reason,
    };
  }
  return {
    ...base,
    pool: ctx.pool.pool_address,
    scope: { in: true, reason: null },
    prediction: {
      h: inputs.head,
      p: inputs.p,
      ...inputs.losses,
      t0: inputs.t0,
      batchId: inputs.batchId,
      modelHash: ctx.model.model_hash,
    },
    market: {
      reserveT0Usd: inputs.mk.reserve,
      priceT0Usd: inputs.mk.price,
      fee: inputs.mk.fee,
      feeAssumed: inputs.mk.feeAssumed,
    },
  };
}

export { ApiFailure as TokenApiFailure };

// ---------- cohorts ----------

const QUOTES: readonly QuoteKind[] = ["SOL", "USDC", "RWA_STOCK", "OTHER"];

function resolvedHeads(rows: readonly ResolvedRow[]): { key: string; head: ResolvedHead }[] {
  const out: { key: string; head: ResolvedHead }[] = [];
  for (const r of rows) {
    if (!isScopeDex(r.dex) || !QUOTES.includes(r.quote)) continue;
    const key = cohortKey({ dex: r.dex, quoteKind: r.quote, reserveUsd: r.reserve_t0, offsetH: r.offset_h });
    if (key === null) continue;
    const e = Math.floor((r.s + r.h * 3600) / 3600) * 3600;
    const death = r.died ? (r.death_time ?? e) : null;
    if (e <= r.s || (death !== null && (death < r.s || death > e))) continue; // inconsistent row: left out
    out.push({ key, head: { pool: r.pool, offsetH: r.offset_h, h: r.h, s: r.s, e, deathTime: death } });
  }
  return out;
}

function curvesOf(rows: readonly ResolvedRow[]): CohortCurve[] {
  const byKey = new Map<string, ResolvedHead[]>();
  for (const { key, head } of resolvedHeads(rows)) {
    const heads = byKey.get(key);
    if (heads) heads.push(head);
    else byKey.set(key, [head]);
  }
  return [...byKey]
    .map(([key, heads]) => {
      const obs = kmObservationsFromHeads(heads);
      const followUpH = obs.reduce((m, o) => Math.max(m, o.duration), 0) / 3600;
      return cohortCurveView(key, kaplanMeier(obs), followUpH);
    })
    .sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
}

/** Curves over every resolved forecast. Outcomes arrive once an hour, and reading all rows is heavy for D1. */
const CURVES_TTL_S = 3_600;
const cohortCurves = (c: C, source: TokenSource): Promise<CohortCurve[]> =>
  cachedValue(c, c.env.MODE, "cohort-curves", CURVES_TTL_S, async () => curvesOf(await source.resolved()));

// ---------- report ----------

function cardPlaceholders(model: Model): Record<string, string> {
  const card = z
    .object({ placeholder_heads: z.record(z.string(), z.string()) })
    .safeParse((model as { card?: unknown }).card);
  return card.success ? card.data.placeholder_heads : {};
}

const solscan = (sig: string) => `https://solscan.io/tx/${sig}`;

async function buildReport(
  source: TokenSource,
  curves: () => Promise<CohortCurve[]>,
  ctx: Ok,
  mint: string,
  base: string,
  now: number,
  mode: TokenMode,
  committer: string | null,
  asOf: number,
) {
  const live = mode !== "fixtures";
  const first = ctx.rows[0] as CommittedRow;
  const t0 = first.t0;
  const placeholders = cardPlaceholders(ctx.model);
  const levelRecords = new Map<number, LevelRecord | null>();
  for (const h of [24, 72, 168] as const) {
    const rec = ctx.records.get(h) as PredictionRecord;
    let lr: LevelRecord | null = null;
    if (ctx.model.kind !== "rates" && placeholders[String(h)] === undefined) {
      const band = levelBand(rec.p_death, LEVEL_BAND);
      const c = await source.levelCounts(ctx.model.model_hash, h, band.lo, band.hi);
      const ci = c.n >= LEVEL_MIN_N ? wilsonInterval(c.dead, c.n) : null;
      if (ci) lr = { p_lo: band.lo, p_hi: band.hi, n: c.n, dead: c.dead, ci_lo: ci.lo, ci_hi: ci.hi };
    }
    levelRecords.set(h, lr);
  }
  const heads: HeadView[] = ([24, 72, 168] as const).map((h) => {
    const rec = ctx.records.get(h) as PredictionRecord;
    return {
      h,
      end_state: HEAD_END_STATE[h],
      p_death: rec.p_death,
      p_a: rec.p_a,
      p_b: rec.p_b,
      placeholder: placeholders[String(h)] ?? null,
      caveat: h === 168 ? SEVEN_DAY_NOTE : null,
      record_id: `${rec.batch}:${rec.pool}:${h}`,
      level_record: levelRecords.get(h) ?? null,
    };
  });
  const lossHead = lossHeadOf(ctx.model);
  const pred = predictHead(ctx.model, {
    h: lossHead,
    dex: ctx.pool.dex_id,
    quote: ctx.pool.quote_kind,
    offsetH: first.offset_h,
    features: featureValues(ctx.features),
  });
  const rec72 = ctx.records.get(PRIMARY_HEAD) as PredictionRecord;

  // Cohort curve (same dex, quote, reserve tier and decision point).
  const key = cohortKey({
    dex: ctx.pool.dex_id as ScopeDex,
    quoteKind: ctx.pool.quote_kind,
    reserveUsd: rec72.reserve_t0,
    offsetH: first.offset_h as 1 | 6 | 24 | 72,
  });
  const tier = reserveTier(rec72.reserve_t0);
  const curve = key === null ? null : ((await curves()).find((c) => c.key === key) ?? null);

  // Drivers (BUILD_SPEC §8): rates models have no feature drivers, they show the cell used.
  let drivers: DriversView;
  if (ctx.model.kind === "rates") {
    drivers = {
      kind: "cell",
      caveat: DRIVERS_CAVEAT,
      cell: pred.cell ?? String(lossHead),
      note: "This model is a base rate: every token in the same cell gets the same probability. It does not read this token's features.",
    };
  } else if (ctx.features === null) {
    drivers = { kind: "insufficient", caveat: DRIVERS_CAVEAT, note: "The committed feature vector is not available." };
  } else {
    const rows = (await source.driverRows(lossHead, ctx.pool.dex_id, ctx.pool.quote_kind)).filter(
      (r) => r.dex === ctx.pool.dex_id && r.quote === ctx.pool.quote_kind && reserveTier(r.reserve_t0) === tier,
    );
    const parse = (j: string): FeatureRow => FeatureJson.catch({}).parse(JSON.parse(j));
    const res = computeDrivers(
      ctx.features,
      rows.filter((r) => r.died).map((r) => parse(r.features_json)),
      rows.filter((r) => !r.died).map((r) => parse(r.features_json)),
    );
    drivers =
      res.status === "ok" && res.items.length > 0
        ? { kind: "features", caveat: DRIVERS_CAVEAT, items: res.items }
        : {
            kind: "insufficient",
            caveat: DRIVERS_CAVEAT,
            note:
              res.status === "ok"
                ? "No feature sits closer to past dead tokens than to survivors."
                : `Too few resolved tokens in this cohort yet (${res.n_dead} dead, ${res.n_alive} alive; need 30 with at least 5 of each).`,
          };
  }

  // Data X-ray.
  const snap = await source.snapshot(ctx.pool.pool_address, t0);
  const addr = ctx.pool.pool_address;
  const src = (
    id: string,
    provider: TokenDataSource["provider"],
    endpoint: string,
    params: Record<string, string>,
    fetched: number | null,
    cache: TokenDataSource["cache"],
    raw: string | null = null,
  ): TokenDataSource => ({ id, provider, endpoint, params, fetched_at: fetched, cache, raw_key: raw });
  const sources: TokenDataSource[] = [
    src(
      "pools_multi",
      "CoinGecko",
      "/onchain/networks/solana/pools/multi/{pool}",
      { pool: addr },
      snap?.ts ?? t0,
      "stored",
      snap?.raw_keys[0] ?? null,
    ),
    src(
      "trades",
      "CoinGecko",
      "/onchain/networks/solana/pools/{pool}/trades/range",
      { pool: addr, to: String(t0) },
      null,
      "stored",
    ),
    src(
      "liquidity",
      "CoinGecko",
      "/onchain/networks/solana/pools/{pool}/liquidity_events",
      { pool: addr },
      null,
      "stored",
    ),
    src("token_info", "CoinGecko", "/onchain/networks/solana/tokens/{mint}/info", { mint }, null, "stored"),
    src(
      "derived",
      "Rug Actuary",
      `features ${rec72.fv} computed from the stored data`,
      { t0: String(t0), features_sha256: rec72.features_sha256 },
      t0,
      "computed",
    ),
  ];
  const features = F1_FEATURES.map((name: F1Feature) => {
    const meta = FEATURE_META[name];
    const v = ctx.features?.[name] ?? null;
    return {
      name,
      label: meta.label,
      value: v,
      display: formatFeatureValue(meta.kind, v),
      as_of: t0,
      source: meta.source,
    };
  });

  // Receipt: proves the head the page leads with (primary_h), not always the protocol's 72 h head.
  const shownHead = displayHead(heads, lossHead);
  const batch = await source.batch(first.batch_id);
  const receipt: Receipt = {
    batch_id: first.batch_id,
    tx_sig: batch?.tx_sig ?? null,
    explorer_url: batch?.tx_sig ? solscan(batch.tx_sig) : null,
    block_time: batch?.block_time ?? null,
    merkle_root: batch?.merkle_root ?? null,
    public_url: batch?.public_url ?? (batch && live ? `${base}/${batchFileKey(first.batch_id)}` : null),
    proof_url: `${base}/api/batches/${first.batch_id}/proof/${addr}/${shownHead}`,
    verify_command: `pnpm verify proof ${first.batch_id} ${addr} ${shownHead} --base-url ${base}${committer ? ` --committer ${committer}` : ""}`,
  };

  const note =
    ctx.model.kind === "rates" ? "Base-rate model (baseline A): the same probability for every token in a cell." : null;
  return {
    status: "ok" as const,
    mint,
    generated_at: now,
    mode,
    pool: {
      address: addr,
      name: ctx.pool.base_name,
      symbol: ctx.pool.base_symbol,
      dex: ctx.pool.dex_id,
      quote: ctx.pool.quote_kind,
      created_at: ctx.pool.created_at,
    },
    t0,
    reserve_t0: rec72.reserve_t0,
    price_t0: rec72.price_t0,
    heads,
    primary_h: shownHead,
    model: { hash: ctx.model.model_hash, kind: ctx.model.kind, loss_head: lossHead, note },
    losses: {
      lgd: pred.lgd,
      lgd_p90: pred.lgdP90,
      survivor_loss: pred.survivorLoss,
      el_frac: pred.elFrac,
      ...(ctx.model.kind === "rates" ? { caveat: RATES_LOSS_CAVEAT } : {}),
    },
    sizing: sizingOf(ctx, { tail: DEFAULT_MAX_LOSS_USD, el: null }, asOf),
    slippage: slippageOf(ctx),
    cohort: {
      key,
      dex: ctx.pool.dex_id,
      quote: ctx.pool.quote_kind,
      tier,
      offset_h: first.offset_h,
      curve,
    },
    drivers,
    features,
    sources,
    receipt,
  };
}

// ---------- routes ----------

/** Mints among `mints` that we track (base token of a pool we discovered): one query, for the wallet view. */
export async function trackedMints(env: TokenBindings, mints: readonly string[]): Promise<Set<string>> {
  return (await sourceOf(env)).knownMints(mints);
}

export const tokenApp = new Hono<{ Bindings: TokenBindings }>();

tokenApp.onError((e, c) => {
  if (e instanceof ApiFailure) return c.json({ error: { code: e.code, message: e.message } }, e.status);
  console.error(
    JSON.stringify({ level: "error", event: "token_api.error", error: e instanceof Error ? e.name : "unknown" }),
  );
  return c.json({ error: { code: "internal", message: "Something went wrong. Try again in a minute." } }, 500);
});

const baseUrl = (c: C) => (c.env.PUBLIC_BASE_URL ?? new URL(c.req.url).origin).replace(/\/+$/, "");
const committerOf = (c: C): string | null => (c.env.MODE === "fixtures" ? null : (c.env.COMMITTER_ADDRESS ?? null));
const modeOf = (c: C): TokenMode => TokenMode.catch("live").parse(c.env.MODE);
const nowS = () => Math.floor(Date.now() / 1000);

function mintOf(c: C): string {
  const r = MintParam.safeParse(c.req.param("mint"));
  if (!r.success) throw new ApiFailure(400, "bad_request", "That does not look like a Solana token address.");
  return r.data;
}

tokenApp.get("/api/token/:mint", async (c) => {
  const mint = mintOf(c);
  const source = await sourceOf(c.env);
  const ctx = await resolveContext(source, mint);
  if (ctx.kind === "unknown")
    throw new ApiFailure(
      404,
      "unknown_token",
      "We have not forecast this token. Rug Actuary only forecasts pools its collector discovered: new PumpSwap and Meteora DAMM v2 pools, quoted in SOL, USDC or a tokenized stock, with a reserve of at least $25,000 and 20+ trades in 6 h, at 1, 6, 24 and 72 h after pool creation.",
    );
  const now = nowS();
  let body: unknown;
  if (ctx.kind === "ok")
    body = await buildReport(
      source,
      () => cohortCurves(c, source),
      ctx,
      mint,
      baseUrl(c),
      now,
      modeOf(c),
      committerOf(c),
      await asOfFor(c.env, now),
    );
  else {
    const pool = {
      address: ctx.pool.pool_address,
      name: ctx.pool.base_name,
      symbol: ctx.pool.base_symbol,
      dex: ctx.pool.dex_id,
      quote: ctx.pool.quote_kind,
      created_at: ctx.pool.created_at,
    };
    body = {
      status: ctx.kind,
      mint,
      generated_at: now,
      mode: modeOf(c),
      pool,
      reason: ctx.reason,
      text: ctx.kind === "out_of_scope" ? scopeReasonText(ctx.reason) : skipReasonText(ctx.reason),
    };
  }
  const parsed = TokenReport.safeParse(body);
  if (!parsed.success) throw new ApiFailure(500, "schema_mismatch", "Response failed its schema");
  c.header("cache-control", CACHE.token);
  return c.json(parsed.data);
});

tokenApp.get("/api/token/:mint/size", async (c) => {
  const mint = mintOf(c);
  // T: `max_loss` (the old `budget` param is read as T); B: optional `avg_loss` (empty = not set).
  const t = BudgetParam.safeParse(c.req.query("max_loss") ?? c.req.query("budget") ?? DEFAULT_MAX_LOSS_USD);
  if (!t.success) throw new ApiFailure(400, "bad_request", `max_loss must be a number from 1 to ${MAX_BUDGET_USD} USD`);
  const rawB = c.req.query("avg_loss");
  const b = rawB === undefined || rawB === "" ? null : BudgetParam.safeParse(rawB);
  if (b !== null && !b.success)
    throw new ApiFailure(400, "bad_request", `avg_loss must be a number from 1 to ${MAX_BUDGET_USD} USD`);
  const limits: Limits = { tail: t.data, el: b === null ? null : b.data };
  const source = await sourceOf(c.env);
  const ctx = await resolveContext(source, mint);
  if (ctx.kind === "unknown") throw new ApiFailure(404, "unknown_token", "We have not seen this token.");
  const body: SizingView =
    ctx.kind === "ok"
      ? sizingOf(ctx, limits, await asOfFor(c.env, nowS()))
      : {
          available: false,
          reason: ctx.kind === "out_of_scope" ? scopeReasonText(ctx.reason) : skipReasonText(ctx.reason),
          tail_limit_usd: limits.tail,
          el_limit_usd: limits.el,
        };
  c.header("cache-control", CACHE.size);
  return c.json(SizeResponse.parse(body));
});

/**
 * Home board: newest committed in-scope forecasts, one per token: the 72 h head, or the 24 h head of the same commit
 * when the model's 72 h head is a placeholder and its 24 h head is not (displayHead). No query parameters.
 */
const LATEST_ROWS = 12;
tokenApp.get("/api/latest", async (c) => {
  if (Object.keys(c.req.query()).length > 0)
    throw new ApiFailure(400, "bad_request", "This endpoint takes no query parameters.");
  const build = async () => {
    const source = await sourceOf(c.env);
    const snap = await source.latest(LATEST_ROWS);
    const placeholders = new Map<string, { h72: string | null; lead24: boolean }>();
    for (const r of snap.rows) {
      if (r.model_hash === null || placeholders.has(r.model_hash)) continue;
      const model = await modelFor(source, r.model_hash);
      const ph = model ? cardPlaceholders(model) : {};
      placeholders.set(r.model_hash, {
        h72: ph["72"] ?? null,
        lead24: ph["72"] !== undefined && ph["24"] === undefined,
      });
    }
    const shown = (r: (typeof snap.rows)[number]) => {
      const m = r.model_hash === null ? undefined : placeholders.get(r.model_hash);
      if (m?.lead24 && r.p_24 !== null) return { h: 24 as const, p_death: r.p_24, placeholder: null };
      return { h: r.h, p_death: r.p_death, placeholder: m?.h72 ?? null };
    };
    const body = LatestResponse.safeParse({
      generated_at: nowS(),
      mode: modeOf(c),
      totals: { committed_forecasts: snap.committed_forecasts, commit_batches: snap.commit_batches },
      rows: snap.rows.map((r) => ({
        mint: r.mint,
        symbol: r.symbol,
        name: r.name,
        dex: r.dex,
        quote: r.quote,
        ...(({ h, p_death }) => ({ h, p_death }))(shown(r)),
        t0: r.t0,
        model_short: r.model_hash?.slice(0, 12) ?? null,
        batch_id: r.batch_id,
        batch_status: r.batch_id === null ? "none" : "confirmed",
        note: r.note,
        placeholder: shown(r).placeholder,
      })),
    });
    if (!body.success) throw new ApiFailure(500, "schema_mismatch", "Response failed its schema");
    c.header("cache-control", CACHE.latest);
    return c.json(body.data);
  };
  return edgeCached(c, build, { staleIfError: true });
});

/** "Buyable now" list (home page): see `BuyableResponse`. No query parameters. */
const BUYABLE_ROWS = 12;
tokenApp.get("/api/buyable", async (c) => {
  if (Object.keys(c.req.query()).length > 0)
    throw new ApiFailure(400, "bad_request", "This endpoint takes no query parameters.");
  const build = async () => {
    const source = await sourceOf(c.env);
    const now = nowS();
    const recent = await source.recentBelow(now - MAX_ESTIMATE_AGE_S, BUY_P_DEATH_BLOCK, 400);
    const lossHead = new Map<string, { h: number; placeholder: boolean } | null>();
    const seen = new Set<string>();
    const rows: LatestRow[] = [];
    for (const r of recent) {
      if (rows.length >= BUYABLE_ROWS) break;
      if (seen.has(r.mint)) continue;
      if (!lossHead.has(r.model_hash)) {
        const model = await modelFor(source, r.model_hash);
        const h = model ? lossHeadOf(model) : null;
        lossHead.set(
          r.model_hash,
          model && h ? { h, placeholder: cardPlaceholders(model)[String(h)] !== undefined } : null,
        );
      }
      const lh = lossHead.get(r.model_hash);
      if (!lh || lh.placeholder || r.h !== lh.h) continue;
      seen.add(r.mint);
      rows.push({
        mint: r.mint,
        symbol: r.symbol,
        name: r.name,
        dex: r.dex,
        quote: r.quote,
        h: r.h,
        p_death: r.p_death,
        t0: r.t0,
        model_short: r.model_hash.slice(0, 12),
        batch_id: r.batch_id,
        batch_status: "confirmed",
        note: null,
        placeholder: null,
      });
    }
    const body = BuyableResponse.safeParse({
      generated_at: now,
      mode: modeOf(c),
      max_p: BUY_P_DEATH_BLOCK,
      max_age_s: MAX_ESTIMATE_AGE_S,
      rows,
    });
    if (!body.success) throw new ApiFailure(500, "schema_mismatch", "Response failed its schema");
    c.header("cache-control", CACHE.latest);
    return c.json(body.data);
  };
  return edgeCached(c, build, { staleIfError: true });
});

tokenApp.get("/api/cohorts", async (c) => {
  const source = await sourceOf(c.env);
  const body = CohortsResponse.parse({
    generated_at: nowS(),
    min_n: MIN_COHORT_N,
    cohorts: await cohortCurves(c, source),
    caption: SURVIVAL_CAPTION,
  });
  c.header("cache-control", CACHE.cohorts);
  return c.json(body);
});

/**
 * Same policy as `public/_headers` (Workers Assets applies that file to assets only, not to HTML the Worker serves).
 * A unit test keeps the two in step.
 */
export const HTML_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; connect-src 'self' https://cloudflareinsights.com https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com; img-src 'self' data: https://www.googletagmanager.com https://*.google-analytics.com; font-src 'self'; style-src 'self'; script-src 'self' https://static.cloudflareinsights.com https://www.googletagmanager.com; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};

// /w/* (wallet view) is also worker-first: serve the SPA shell with the HTML headers. A wallet address is never put
// into share meta (privacy), so the shell keeps its home card.
tokenApp.get("/w/*", async (c) => {
  if (!c.env.ASSETS) return c.notFound();
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const html = await res.text();
  const out = new Response(html, res);
  if (!html.includes("/@vite/client")) for (const [k, v] of Object.entries(HTML_HEADERS)) out.headers.set(k, v);
  return out;
});

// The Worker runs first for /t/* (wrangler `run_worker_first`): hand the SPA shell to the asset binding.
tokenApp.get("/t/*", async (c) => {
  if (!c.env.ASSETS) return c.notFound();
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const html = await res.text();
  const out = new Response(html, res);
  const mint = MintParam.safeParse(c.req.path.split("/")[2] ?? "");
  if (mint.success && !html.includes("/@vite/client") && typeof HTMLRewriter !== "undefined") {
    // Share previews: per-token title, URL and OG card (the SPA shell's tags point at the home card).
    const base = baseUrl(c);
    const image = `${base}/og/t/${mint.data}.png`;
    const set = (value: string) => ({
      element: (e: Element) => {
        e.setAttribute("content", value);
      },
    });
    const title = `Rug Actuary · ${mint.data.slice(0, 4)}…${mint.data.slice(-4)}`;
    const rewritten = new HTMLRewriter()
      .on("title", { element: (e) => void e.setInnerContent(title) })
      .on('meta[property="og:title"]', set(title))
      .on('meta[property="og:url"]', set(`${base}/t/${mint.data}`))
      .on('meta[property="og:image"]', set(image))
      .on('meta[name="twitter:image"]', set(image))
      .transform(out);
    for (const [k, v] of Object.entries(HTML_HEADERS)) rewritten.headers.set(k, v);
    return rewritten;
  }
  // `vite dev` injects an inline React-refresh preamble and inline styles; the policy applies to built HTML only.
  if (!html.includes("/@vite/client")) for (const [k, v] of Object.entries(HTML_HEADERS)) out.headers.set(k, v);
  return out;
});
