/**
 * Public web API (BUILD_SPEC §12). Read-only over D1 / R2 PUBLIC (or the fixture pack in MODE=fixtures).
 * Zod on every input and output; errors are `{ error: { code, message } }`.
 */
import {
  BatchDetail,
  type BatchDetail as BatchDetailT,
  BatchId,
  BatchKindSchema,
  BatchList,
  type BatchSummary,
  type BuiltBatch,
  buildBatch,
  CONFIRMATORY_ANALYSIS_AT,
  ConfirmatoryResult,
  ESTIMATE_LABEL,
  GateUsageSnapshot,
  Head,
  loadModel,
  MarketsQuery,
  MarketsResponse,
  MetricsSnapshot,
  Mode,
  ModelError,
  ModelResponse,
  ModelRunsResponse,
  PoolProofs,
  type PredictionRecord,
  PredictionRecord as PredictionRecordSchema,
  PredictionsResponse,
  ProofResponse,
  parseBatchJsonl,
  SolanaAddress,
  StatusResponse,
  sha256Hex,
  TrackRecord,
  windowEnd,
} from "@rug-actuary/core";
import { ACTIONS_CORS_HEADERS, parseMemo } from "@rug-actuary/solana";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { actionsRoutes } from "./actions";
import { buyRoutes } from "./buy";
import { clientIp } from "./buy-service";
import { d1Source } from "./data/d1-source";
import { fixtureSource, loadFixtureTables } from "./data/fixture-source";
import { type BatchRow, batchFileKey, type DataSource, manifestKey, validationReportKey } from "./data/source";
import { firstLookApp } from "./first-look";
import { allowedByLimiter } from "./guards";
import { rpcProxyRoutes } from "./rpc-proxy";
import { type TokenBindings, tokenApp, trackedMints } from "./token";
import { assembleTrackRecord } from "./track-record";
import { loadValidationEntries } from "./validation";
import { walletApp } from "./wallet";

export type WebBindings = Pick<Env, "MODE" | "MODEL_HASH" | "DB" | "PUBLIC" | "PUBLIC_BASE_URL"> & {
  /** Absent in MODE=fixtures (no committer: fixture transactions are synthetic). */
  COMMITTER_ADDRESS?: string;
  /** Workers Rate Limiting binding; absent in MODE=fixtures, where /api/* is not limited. */
  API_LIMITER?: RateLimit;
};

/** Documented in BUILD_SPEC §12; must match `ratelimits` in wrangler.jsonc. */
export const API_RATE_LIMIT = { limit: 120, periodS: 60 } as const;
type AppEnv = { Bindings: WebBindings };
type C = Context<AppEnv>;

export class ApiFailure extends Error {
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
  immutable: "public, max-age=31536000, immutable",
  trackRecord: "public, max-age=300",
  /** A confirmed batch's summary is fixed, but cached for an hour only (security review m2). */
  batch: "public, max-age=3600",
  short: "public, max-age=60",
  none: "no-store",
} as const;

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new ApiFailure(400, "bad_request", `Invalid ${what}: ${z.prettifyError(r.error)}`);
  return r.data;
}

/** Validate the response body against its public schema, then send it. */
function send<T>(c: C, schema: z.ZodType<T>, body: T, cache: string) {
  const r = schema.safeParse(body);
  if (!r.success) throw new ApiFailure(500, "schema_mismatch", "Response failed its schema");
  c.header("cache-control", cache);
  return c.json(r.data as object);
}

const modeOf = (env: WebBindings) => Mode.catch("live").parse(env.MODE);

function sourceOf(env: WebBindings): DataSource {
  if (modeOf(env) === "fixtures") return fixtureSource(loadFixtureTables);
  if (!env.DB || !env.PUBLIC) throw new ApiFailure(503, "unavailable", "Storage bindings are not configured");
  return d1Source(env.DB, env.PUBLIC);
}

/** Active model per isolate, at most a minute old: it is a response header, so it must not cost a query each time. */
let activeCache: { at: number; hash: string | null } | null = null;

/** The latest activation (ADR 012), else the `MODEL_HASH` variable. A failed lookup is logged, never guessed. */
async function activeModel(env: WebBindings): Promise<string | null> {
  if (modeOf(env) === "fixtures") return env.MODEL_HASH ?? null;
  if (activeCache && Date.now() - activeCache.at < 60_000) return activeCache.hash;
  try {
    const hash = (await sourceOf(env).activatedModelHash()) ?? env.MODEL_HASH ?? null;
    activeCache = { at: Date.now(), hash };
    return hash;
  } catch (e) {
    const error = e instanceof Error ? e.name : "unknown";
    console.error(JSON.stringify({ level: "error", event: "api.active_model_failed", error }));
    return null;
  }
}

/**
 * "Now" for responses. Fixtures mode uses the pack's own clock, so every timestamp in the demo sits on one timeline
 * (no batch dated after the page's "generated" time); live and replay use the wall clock.
 */
async function nowOf(env: WebBindings): Promise<number> {
  if (modeOf(env) === "fixtures") return (await loadFixtureTables()).pack.now;
  return Math.floor(Date.now() / 1000);
}

const baseUrl = (c: C) => (c.env.PUBLIC_BASE_URL ?? new URL(c.req.url).origin).replace(/\/+$/, "");
const committer = (env: WebBindings) =>
  SolanaAddress.nullable()
    .catch(null)
    .parse(env.COMMITTER_ADDRESS ?? null);

function verifyCommand(row: BatchRow, base: string, committerAddr: string | null): string {
  const tail = `--base-url ${base}${committerAddr ? ` --committer ${committerAddr}` : ""}`;
  if (row.kind === "commit") return `pnpm verify batch ${row.batch_id} ${tail}`;
  if (row.kind === "resolve") return `pnpm verify outcomes ${row.batch_id} --deep ${tail}`;
  const day = new Date((row.block_time ?? row.created_at) * 1000).toISOString().slice(0, 10);
  return `pnpm verify all --since ${day} ${tail}`;
}

/** `explorer`: false in MODE=fixtures, whose signatures are synthetic and must not link to an explorer. */
function summary(row: BatchRow, base: string, explorer: boolean): BatchSummary {
  const memo = parseMemo(row.memo);
  const brier = memo?.kind === "resolve" ? Number(memo.brier) : Number.NaN;
  const hasFile = row.kind === "commit" || row.kind === "resolve";
  return {
    batch_id: row.batch_id,
    kind: row.kind,
    created_at: row.created_at,
    n: row.n,
    merkle_root: row.merkle_root,
    model_hash: row.model_hash,
    protocol_hash: row.protocol_hash,
    memo: row.memo,
    tx_sig: row.tx_sig,
    slot: row.slot,
    block_time: row.block_time,
    brier: Number.isFinite(brier) ? brier : null,
    public_url: hasFile ? (row.public_url ?? `${base}/${batchFileKey(row.batch_id)}`) : null,
    explorer_url: explorer && row.tx_sig ? `https://solscan.io/tx/${row.tx_sig}` : null,
  };
}

// Built batches are immutable for a confirmed batch id: cache per isolate (small, bounded).
const builtCache = new Map<string, BuiltBatch<PredictionRecord>>();

async function builtCommitBatch(source: DataSource, row: BatchRow): Promise<BuiltBatch<PredictionRecord>> {
  const hit = builtCache.get(row.batch_id);
  if (hit) return hit;
  const file = await source.getPublicFile(batchFileKey(row.batch_id));
  if (!file) throw new ApiFailure(404, "not_found", "Batch file not found");
  const text = typeof file.body === "string" ? file.body : await new Response(file.body).text();
  const records = parseBatchJsonl(text).map((r) => PredictionRecordSchema.parse(r));
  const built = await buildBatch(records);
  if (built.root !== row.merkle_root) throw new ApiFailure(500, "root_mismatch", "Batch file does not match its root");
  if (builtCache.size >= 64) builtCache.delete(builtCache.keys().next().value as string);
  builtCache.set(row.batch_id, built);
  return built;
}

function proofOf(built: BuiltBatch<PredictionRecord>, batchId: string, pool: string, h: z.infer<typeof Head>) {
  const id = `${batchId}:${pool}:${h}`;
  const entry = built.entries.find((e) => e.id === id);
  if (!entry) return null;
  return {
    batch_id: batchId,
    id,
    pool,
    h,
    index: entry.index,
    leaf: entry.leafHash,
    record: entry.record,
    proof: built.proofs.get(id) ?? [],
    root: built.root,
  };
}

async function commitBatchRow(source: DataSource, rawId: string): Promise<BatchRow> {
  const id = parse(BatchId, rawId, "batch id");
  const row = await source.getBatch(id);
  if (!row) throw new ApiFailure(404, "not_found", "Batch not found");
  if (row.kind === "resolve")
    // TODO(M5): outcome proofs (leaves keyed by prediction_id) at /api/batches/:id/outcome/:prediction_id.
    throw new ApiFailure(501, "not_implemented", "Proofs by pool and head exist for commit batches only");
  if (row.kind !== "commit") throw new ApiFailure(400, "bad_request", `A ${row.kind} batch has no records`);
  return row;
}

/**
 * Edge cache (`caches.default`) for GET responses that are identical for every client (security review m5): the
 * track record and confirmed public batch files. A miss builds and stores a 200 response by its cache-control. Off in
 * MODE=fixtures and where the Cache API is absent (unit tests).
 */
async function edgeCached(c: C, build: () => Promise<Response>): Promise<Response> {
  const cache = modeOf(c.env) === "fixtures" || typeof caches === "undefined" ? null : caches.default;
  if (!cache) return build();
  // The mode is part of the key: switching to replay must not serve answers cached in live (they say mode "live").
  const u = new URL(c.req.url);
  const key = new Request(`https://edge-cache.internal/${modeOf(c.env)}${u.pathname}${u.search}`, { method: "GET" });
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, hit);
  const res = await build();
  if (res.status === 200) {
    const put = cache.put(key, res.clone());
    try {
      c.executionCtx.waitUntil(put);
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      await put; // no execution context (e.g. app.request in tests)
    }
  }
  return res;
}

export const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "strict-origin-when-cross-origin");
});

// Per-IP rate limit on /api/* (approximate, per Cloudflare location). Fails open if the limiter itself errors.
app.use(
  "/api/*",
  async (c, next) => {
    const limiter = c.env.API_LIMITER;
    if (limiter) {
      const ip = c.req.header("cf-connecting-ip") ?? "unknown";
      let allowed = true;
      try {
        allowed = (await limiter.limit({ key: `api:${ip}` })).success;
      } catch (e) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "api.ratelimit_failed",
            error: e instanceof Error ? e.name : "unknown",
          }),
        );
      }
      if (!allowed) {
        c.header("retry-after", String(API_RATE_LIMIT.periodS));
        // Blink clients are cross-origin: answer with the Actions CORS headers and an ActionError body (m4).
        if (c.req.path.startsWith("/api/actions/")) {
          for (const [k, v] of Object.entries(ACTIONS_CORS_HEADERS)) c.header(k, v);
          c.header("cache-control", "no-store");
          return c.json({ message: "too many requests. try again in a minute." }, 429);
        }
        throw new ApiFailure(
          429,
          "rate_limited",
          `Too many requests: limit is ${API_RATE_LIMIT.limit} per ${API_RATE_LIMIT.periodS} s per IP`,
        );
      }
    }
    await next();
  },
  async (c, next) => {
    await next();
    c.header("x-rug-actuary-mode", c.env.MODE);
    c.header("x-model-hash", (await activeModel(c.env)) ?? "none");
  },
);

app.onError((err, c) => {
  if (err instanceof ApiFailure) {
    c.header("cache-control", CACHE.none);
    return c.json({ error: { code: err.code, message: err.message } }, err.status);
  }
  // Only D1 messages are logged: other errors (e.g. a failed upstream fetch) may carry a URL with a key.
  const message = err.message.startsWith("D1_") ? err.message.slice(0, 200) : undefined;
  console.error(JSON.stringify({ level: "error", event: "api.error", path: c.req.path, error: err.name, message }));
  c.header("cache-control", CACHE.none);
  return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
});

app.get("/api/health", async (c) => {
  c.header("cache-control", CACHE.none);
  // Replay: the live feed has ended; the banner shows when the stored record stops (latest confirmed commit).
  if (modeOf(c.env) === "replay" && c.env.DB) {
    const row = await c.env.DB.prepare(
      "SELECT MAX(block_time) AS t FROM batches WHERE status = 'confirmed' AND kind = 'commit'",
    ).first<{ t: number | null }>();
    return c.json({ ok: true, mode: c.env.MODE, frozen_at: row?.t ?? null });
  }
  return c.json({ ok: true, mode: c.env.MODE });
});

app.get("/api/batches", async (c) => {
  const q = parse(
    z.strictObject({
      kind: BatchKindSchema.optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().max(120).optional(),
    }),
    c.req.query(),
    "query",
  );
  let after: { created_at: number; batch_id: string } | null = null;
  if (q.cursor !== undefined) {
    const m = /^(\d{1,12})\.(.+)$/.exec(q.cursor);
    if (!m || !BatchId.safeParse(m[2]).success) throw new ApiFailure(400, "bad_request", "Invalid cursor");
    after = { created_at: Number(m[1]), batch_id: m[2] as string };
  }
  const limit = q.limit ?? 20;
  const rows = await sourceOf(c.env).listBatches({ kind: q.kind ?? null, limit: limit + 1, after });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const base = baseUrl(c);
  const explorer = modeOf(c.env) !== "fixtures";
  return send(
    c,
    BatchList,
    {
      batches: page.map((r) => summary(r, base, explorer)),
      next_cursor: rows.length > limit && last ? `${last.created_at}.${last.batch_id}` : null,
    },
    CACHE.short,
  );
});

app.get("/api/batches/:id", async (c) => {
  const id = parse(BatchId, c.req.param("id"), "batch id");
  const row = await sourceOf(c.env).getBatch(id);
  if (!row) throw new ApiFailure(404, "not_found", "Batch not found");
  const base = baseUrl(c);
  const explorer = modeOf(c.env) !== "fixtures";
  const body: BatchDetailT = {
    ...summary(row, base, explorer),
    manifest_url: row.kind === "commit" || row.kind === "resolve" ? `${base}/${manifestKey(row.batch_id)}` : null,
    verify_command: verifyCommand(row, base, committer(c.env)),
  };
  return send(c, BatchDetail, body, CACHE.batch);
});

app.get("/api/batches/:id/proof/:pool/:h", async (c) => {
  const pool = parse(SolanaAddress, c.req.param("pool"), "pool");
  const h = parse(z.coerce.number().pipe(Head), c.req.param("h"), "head");
  const source = sourceOf(c.env);
  const row = await commitBatchRow(source, c.req.param("id"));
  const proof = proofOf(await builtCommitBatch(source, row), row.batch_id, pool, h);
  if (!proof) throw new ApiFailure(404, "not_found", "No record for this pool and head in the batch");
  return send(c, ProofResponse, proof, CACHE.immutable);
});

app.get("/api/batches/:id/proof/:pool", async (c) => {
  const pool = parse(SolanaAddress, c.req.param("pool"), "pool");
  const source = sourceOf(c.env);
  const row = await commitBatchRow(source, c.req.param("id"));
  const built = await builtCommitBatch(source, row);
  const proofs = ([24, 72, 168] as const).flatMap((h) => proofOf(built, row.batch_id, pool, h) ?? []);
  if (proofs.length === 0) throw new ApiFailure(404, "not_found", "No record for this pool in the batch");
  return send(c, PoolProofs, { batch_id: row.batch_id, pool, proofs }, CACHE.immutable);
});

app.get("/api/predictions", async (c) => {
  const { pool } = parse(z.strictObject({ pool: SolanaAddress }), c.req.query(), "query");
  const rows = await sourceOf(c.env).predictionsForPool(pool);
  const predictions = rows.map((r) => {
    const rec = PredictionRecordSchema.safeParse(JSON.parse(r.record_jcs));
    if (!rec.success) throw new ApiFailure(500, "schema_mismatch", "Stored record failed its schema");
    return {
      id: r.id,
      batch_id: r.batch_id,
      t0: r.t0,
      offset_h: r.offset_h,
      h: r.h,
      model_hash: r.model_hash,
      p_death: r.p_death,
      p_a: rec.data.p_a,
      tx_sig: r.tx_sig,
      block_time: r.block_time,
      proof_url: `/api/batches/${r.batch_id}/proof/${pool}/${r.h}`,
    };
  });
  return send(c, PredictionsResponse, { pool, predictions }, CACHE.short);
});

// Survival-market feed: every committed forecast as a binary question ("dead at hour h?"), with its on-chain commit
// and, once resolved, its committed outcome. For prediction-market builders who settle against our outcomes.
const MARKET_SETTLEMENT =
  "A question resolves YES when its outcome record has died = true, NO when died = false, and is void when status is " +
  "unresolvable. Settle only on outcomes in a confirmed resolve batch: rebuild the batch's Merkle root from its public " +
  "JSONL and check it against the RA1|resolve memo on Solana (the open-source verifier does this in one command). " +
  "The label definition (L1) is on https://rugactuary.com/method; p_death is a Rug Actuary estimate, not a quote.";

app.get("/api/markets", async (c) => {
  const q = parse(MarketsQuery, c.req.query(), "query");
  let after: { t0: number; id: string } | null = null;
  if (q.cursor) {
    const i = q.cursor.indexOf(":");
    after = { t0: Number(q.cursor.slice(0, i)), id: q.cursor.slice(i + 1) };
  }
  const rows = await sourceOf(c.env).marketRows({
    state: q.state,
    h: q.h ?? null,
    minOffsetH: q.min_offset_h ?? null,
    maxP: q.max_p ?? null,
    limit: q.limit,
    after,
  });
  const questions = rows.map((r) => {
    const rec = PredictionRecordSchema.safeParse(JSON.parse(r.record_jcs));
    if (!rec.success) throw new ApiFailure(500, "schema_mismatch", "Stored record failed its schema");
    const p = rec.data;
    let outcome = null;
    if (r.outcome_status !== null && r.resolve_batch_id !== null) {
      outcome = {
        status: r.outcome_status,
        died: r.died === null ? null : r.died === 1,
        death_time: r.death_time,
        death_reason: r.death_reason,
        resolve_batch_id: r.resolve_batch_id,
        tx_sig: r.resolve_tx,
        block_time: r.resolve_time,
        records_url: `/public/batches/${r.resolve_batch_id}.jsonl`,
      };
    }
    return {
      id: r.id,
      pool: p.pool,
      mint: p.mint,
      dex: p.dex,
      quote: p.quote,
      t0: p.t0,
      offset_h: p.offset_h,
      h: p.h,
      resolves_at: windowEnd(p.t0, p.h),
      p_death: p.p_death,
      model_hash: p.model,
      commit: {
        batch_id: p.batch,
        tx_sig: r.commit_tx,
        block_time: r.commit_time,
        proof_url: `/api/batches/${p.batch}/proof/${p.pool}/${p.h}`,
      },
      outcome,
    };
  });
  const last = questions.at(-1);
  const body = {
    generated_at: Math.floor(Date.now() / 1000),
    mode: modeOf(c.env),
    state: q.state,
    questions,
    next_cursor: questions.length === q.limit && last ? `${last.t0}:${last.id}` : null,
    label: ESTIMATE_LABEL as "Rug Actuary estimate",
    attribution: "Data provided by CoinGecko. On-chain data provided by GeckoTerminal.",
    settlement: MARKET_SETTLEMENT,
  };
  c.header("access-control-allow-origin", "*");
  return send(c, MarketsResponse, body, CACHE.short);
});

function parseStored<T>(schema: z.ZodType<T>, json: string, what: string): T {
  const r = schema.safeParse(JSON.parse(json));
  if (!r.success) throw new ApiFailure(500, "schema_mismatch", `Stored ${what} failed its schema`);
  return r.data;
}

app.get("/api/track-record", async (c) => {
  parse(z.strictObject({}), c.req.query(), "query");
  return edgeCached(c, async () => {
    const source = sourceOf(c.env);
    const base = baseUrl(c);
    const explorer = modeOf(c.env) !== "fixtures";
    const [
      predictionCounts,
      outcomeCounts,
      resolvedPools,
      decisionPointSkips,
      snapRow,
      nightlyRow,
      confirmatoryRow,
      totals,
      protocol,
      commits,
    ] = await Promise.all([
      source.predictionCounts(),
      source.outcomeCounts(),
      source.resolvedPools(),
      source.decisionPointSkips(),
      source.latestSnapshot(),
      source.latestSnapshot("nightly"),
      source.confirmatoryResult(CONFIRMATORY_ANALYSIS_AT),
      source.batchTotals(),
      source.listBatches({ kind: "protocol", limit: 1, after: null }),
      source.listBatches({ kind: "commit", limit: 1, after: null }),
    ]);
    const hashes = [
      ...new Set(predictionCounts.filter((r) => r.status === "committed").map((r) => r.model_hash)),
    ].sort();
    const validation = await loadValidationEntries(source, {
      committed: hashes,
      reportUrl: (h) => `${base}/${validationReportKey(h)}`,
      sha256: sha256Hex,
    });
    const total = (kind: string) => totals.find((t) => t.kind === kind);
    const resolvedRecords = outcomeCounts.filter((r) => r.status !== "unresolvable").reduce((s, r) => s + r.n, 0);
    const body = assembleTrackRecord({
      mode: modeOf(c.env),
      now: await nowOf(c.env),
      predictionCounts,
      outcomeCounts,
      resolvedPools,
      decisionPointSkips,
      snapshot: snapRow ? parseStored(MetricsSnapshot, snapRow.json, "metrics snapshot") : null,
      nightly: nightlyRow ? parseStored(MetricsSnapshot, nightlyRow.json, "metrics snapshot") : null,
      confirmatory: confirmatoryRow
        ? parseStored(ConfirmatoryResult, confirmatoryRow.json, "confirmatory result")
        : null,
      validation,
      protocol: protocol[0] ? summary(protocol[0], base, explorer) : null,
      latestCommit: commits[0] ? summary(commits[0], base, explorer) : null,
      totals: {
        commit_batches: total("commit")?.batches ?? 0,
        resolve_batches: total("resolve")?.batches ?? 0,
        committed_records: total("commit")?.records ?? 0,
        resolved_records: resolvedRecords,
      },
      verify: {
        base_url: c.env.PUBLIC_BASE_URL ?? (modeOf(c.env) === "fixtures" ? base : null),
        committer: committer(c.env),
      },
    });
    return send(c, TrackRecord, body, CACHE.trackRecord);
  });
});

app.get("/api/models/:hash", async (c) => {
  const hash = parse(Hex64, c.req.param("hash"), "model hash");
  const raw = await sourceOf(c.env).getModelJson(hash);
  if (raw === null) throw new ApiFailure(404, "not_found", "Model not found");
  let model: Record<string, unknown>;
  try {
    model = z.record(z.string(), z.unknown()).parse(JSON.parse(raw));
    await loadModel(model, hash);
  } catch (e) {
    if (e instanceof ModelError || e instanceof SyntaxError || e instanceof z.ZodError)
      throw new ApiFailure(500, "model_invalid", "Stored model does not verify against its hash");
    throw e;
  }
  const card = z
    .record(z.string(), z.unknown())
    .nullable()
    .catch(null)
    .parse(model.card ?? null);
  return send(
    c,
    ModelResponse,
    {
      model_hash: hash,
      kind: String(model.kind),
      feature_version: String(model.feature_version),
      label_version: String(model.label_version),
      card,
      model,
    },
    CACHE.immutable,
  );
});

/** Gate usage as recorded in D1 by the engine's collect cron (no binding to the gate; security review M1). */
async function gateUsage(source: DataSource, env: WebBindings): Promise<z.infer<typeof StatusResponse>["gate"]> {
  if (modeOf(env) === "fixtures") return { available: false, reason: "fixtures mode" };
  const row = await source.latestGateUsage();
  if (!row) return { available: false, reason: "no gate usage recorded yet" };
  const u = parseStored(GateUsageSnapshot, row.json, "gate usage");
  return { available: true, as_of: u.computed_at, credits_total: u.credits_total, by_day: u.by_day };
}

/** Nightly model builds (ADR 012), failed ones included. */
app.get("/api/model-runs", async (c) => {
  const [rows, active, now] = await Promise.all([sourceOf(c.env).modelRuns(), activeModel(c.env), nowOf(c.env)]);
  return send(
    c,
    ModelRunsResponse,
    {
      generated_at: now,
      active_model_hash: active,
      builds: rows.builds.map(({ failures_json, ...b }) => ({
        ...b,
        model_url: b.model_hash && `/public/models/${b.model_hash}.json`,
        failures: z.array(z.string()).parse(JSON.parse(failures_json)),
      })),
      validations: rows.validations.map(({ report_json, ...v }) => ({
        ...v,
        report: z.record(z.string(), z.unknown()).parse(JSON.parse(report_json)),
      })),
      activations: rows.activations,
    },
    CACHE.short,
  );
});

app.get("/api/status", async (c) => {
  const source = sourceOf(c.env);
  const base = baseUrl(c);
  const explorer = modeOf(c.env) !== "fixtures";
  const [commit, resolve, snap, decisionPoints, gate, totals, outcomes, now] = await Promise.all([
    source.listBatches({ kind: "commit", limit: 1, after: null }),
    source.listBatches({ kind: "resolve", limit: 1, after: null }),
    source.latestSnapshot(),
    source.decisionPointStatus(),
    gateUsage(source, c.env),
    source.batchTotals(),
    source.outcomeCounts(),
    nowOf(c.env),
  ]);
  const total = (kind: string) => totals.find((t) => t.kind === kind);
  // TODO(M6): committer balance (getBalance via the Helius proxy), queue lag, last collector run and last errors
  // (BUILD_SPEC §11.1 /status) need engine-side records the web cannot read yet.
  return send(
    c,
    StatusResponse,
    {
      mode: modeOf(c.env),
      // Fixtures set no MODEL_HASH: use the model of the latest commit batch, the one the track record shows.
      model_hash: Hex64.nullable()
        .catch(null)
        .parse((await activeModel(c.env)) ?? (modeOf(c.env) === "fixtures" ? (commit[0]?.model_hash ?? null) : null)),
      generated_at: now,
      latest: {
        commit: commit[0] ? summary(commit[0], base, explorer) : null,
        resolve: resolve[0] ? summary(resolve[0], base, explorer) : null,
        snapshot_at: snap?.computed_at ?? null,
      },
      totals: {
        commit_batches: total("commit")?.batches ?? 0,
        resolve_batches: total("resolve")?.batches ?? 0,
        committed_records: total("commit")?.records ?? 0,
        // Same definition as the track record: resolved (dead or alive) committed forecasts, not resolve-file rows.
        resolved_records: outcomes.filter((r) => r.status !== "unresolvable").reduce((s, r) => s + r.n, 0),
      },
      decision_points: decisionPoints,
      gate,
    },
    CACHE.none,
  );
});

// First look for tokens without a forecast (not committed): /api/token/:mint/first-look (worker/first-look.ts).
app.route("/", firstLookApp);
// Token screen: /api/token/:mint, /api/token/:mint/size, /api/cohorts, /t/* (worker/token.ts).
app.route("/", tokenApp);
// ---------- OG images (BUILD_SPEC §11): same data as the token / latest APIs, 10 min cache ----------
const OgMint = /^([1-9A-HJ-NP-Za-km-z]{32,44})(\.square)?\.png$/;

// Renders are the expensive path: per-IP limit, failing closed (allowedByLimiter; fixtures has no limiter).
app.use("/og/*", async (c, next) => {
  if (!(await allowedByLimiter(c.env, c.env.API_LIMITER, `og:${clientIp((n) => c.req.header(n))}`))) {
    c.header("retry-after", String(API_RATE_LIMIT.periodS));
    return c.text("too many requests", 429);
  }
  await next();
});

/** The renderer (Satori + resvg, ~2 MB of wasm) loads on the first OG request only, never on other routes. */
const loadOg = () => import("./og");
const OG_CACHE = "public, max-age=600";

async function pngResponse(c: Context<AppEnv>, render: () => Promise<Uint8Array>): Promise<Response> {
  const cache = typeof caches === "undefined" ? null : caches.default;
  // Path only: a query string never changes the image, so it must not create a new cache entry (forced re-renders).
  const u = new URL(c.req.url);
  const key = new Request(`${u.origin}${u.pathname}`, { method: "GET" });
  const hit = await cache?.match(key);
  if (hit) return hit;
  const png = await render();
  const res = new Response(png, {
    headers: { "content-type": "image/png", "cache-control": OG_CACHE, "x-content-type-options": "nosniff" },
  });
  if (cache) c.executionCtx.waitUntil(cache.put(key, res.clone()));
  return res;
}

app.get("/og/home.png", (c) =>
  pngResponse(c, async () => {
    const og = await loadOg();
    const r = await tokenApp.request("/api/latest", {}, c.env);
    const latest = r.ok ? og.LatestResponse.safeParse(await r.json()) : null;
    return og.renderPng(og.homeCard(latest?.success ? latest.data : null));
  }),
);

app.get("/og/t/:file", async (c) => {
  const m = OgMint.exec(c.req.param("file"));
  if (!m?.[1]) return c.text("not found", 404);
  const mint = m[1];
  const square = m[2] !== undefined;
  // A mint we never discovered gets the shared home card: no per-mint render or cache entry for arbitrary input.
  if (!(await trackedMints(c.env as unknown as TokenBindings, [mint])).has(mint))
    return c.redirect("/og/home.png", 302);
  return pngResponse(c, async () => {
    const og = await loadOg();
    const size = square ? { w: og.OG_SQUARE, h: og.OG_SQUARE } : { w: og.OG_W, h: og.OG_H };
    const r = await tokenApp.request(`/api/token/${mint}`, {}, c.env);
    const report = r.ok ? og.TokenReport.safeParse(await r.json()) : null;
    if (!report?.success) throw new ApiFailure(503, "unavailable", "Token data is unavailable");
    return og.renderPng(og.tokenCard(report.data), size);
  });
});

// Wallet view (BUILD_SPEC §10.3): worker/wallet.ts.
app.route("/", walletApp);
// M5: Blink (Solana Actions), in-app capped buy, Helius RPC proxy (BUILD_SPEC §10, ADR 008).
app.route("/", actionsRoutes());
app.route("/", buyRoutes());
app.route("/", rpcProxyRoutes());

app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "Unknown API route" } }, 404));

// ---------- PUBLIC bucket passthrough (BUILD_SPEC §9.3, §12) ----------
const ModelFileName = /^([0-9a-f]{64})\.json$/;

// Model files named by their model_hash (the hash in every record and RA1|model memo): served byte-for-byte so
// anyone can recompute the hash. Only files we uploaded exist under public/models/; unknown hashes are 404.
app.get("/public/models/:file", async (c) => {
  c.header("access-control-allow-origin", "*");
  const m = ModelFileName.exec(c.req.param("file"));
  if (!m?.[1]) throw new ApiFailure(404, "not_found", "Not found");
  const hash = m[1];
  return edgeCached(c, async () => {
    const text = await sourceOf(c.env).getModelJson(hash);
    if (text === null) throw new ApiFailure(404, "not_found", "Not found");
    c.header("content-type", "application/json; charset=utf-8");
    c.header("cache-control", CACHE.immutable);
    return c.body(text);
  });
});
const PublicFileName = /^(.+)\.(jsonl|tx\.json)$/;

app.get("/public/batches/:file", async (c) => {
  c.header("access-control-allow-origin", "*");
  const m = PublicFileName.exec(c.req.param("file"));
  if (!m || !BatchId.safeParse(m[1]).success) throw new ApiFailure(404, "not_found", "Not found");
  const id = m[1] as string;
  const ext = m[2];
  return edgeCached(c, async () => {
    const source = sourceOf(c.env);
    // Only files of confirmed batches are public (security review m1); getBatch returns confirmed batches only.
    const row = await source.getBatch(id);
    if (!row || (row.kind !== "commit" && row.kind !== "resolve")) throw new ApiFailure(404, "not_found", "Not found");
    const file = await source.getPublicFile(ext === "jsonl" ? batchFileKey(id) : manifestKey(id));
    if (!file) throw new ApiFailure(404, "not_found", "Not found");
    c.header("content-type", ext === "jsonl" ? "application/x-ndjson; charset=utf-8" : "application/json");
    c.header("cache-control", CACHE.immutable);
    if (file.etag) c.header("etag", file.etag);
    return c.body(file.body);
  });
});
