import { CONFIRMATORY_ANALYSIS_AT, ConfirmatoryResult, confirmatoryResultSha256, ModelError } from "@rug-actuary/core";
import { confirmatoryMemo, protocolMemo } from "@rug-actuary/solana";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { finishRun, runSummary } from "./backfill/backfill-workflow";
import {
  BackfillParamError,
  BackfillParams,
  checkWindow,
  estimateCredits,
  type RunRow,
  resolveProxy,
} from "./backfill/params";
import {
  commitConfirmatory,
  commitProtocol,
  confirmatoryBatchId,
  protocolBatchId,
  runCommitter,
} from "./committer/committer";
import { CommitterConfigError, ConcurrencyConflict, InvariantViolation } from "./committer/ports";
import { committerDeps, jsonLog, redact } from "./committer/runtime";
import { exportDataset } from "./dataset/export";
import { loadActiveModel, ModelUnavailable, modelKey } from "./predictor/model-store";

/** Constant-time compare via SHA-256 digests (equal length regardless of input). */
async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

export const admin = new Hono<{ Bindings: Env }>();

/** Shorter tokens are treated as unset: admin stays closed. */
export const ADMIN_TOKEN_MIN_LENGTH = 32;

admin.use("*", async (c, next) => {
  const configured = c.env.ADMIN_TOKEN;
  const expected = configured && configured.length >= ADMIN_TOKEN_MIN_LENGTH ? configured : undefined;
  const header = c.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!expected || !token || !(await safeEqual(token, expected))) {
    return c.json({ error: { code: "unauthorized", message: "Missing or invalid bearer token" } }, 401);
  }
  await next();
});

admin.use(
  "*",
  bodyLimit({
    maxSize: 4 * 1024,
    onError: (c) => c.json({ error: { code: "payload_too_large", message: "Body exceeds 4 KB" } }, 413),
  }),
);

admin.get("/health", (c) => c.json({ ok: true, mode: c.env.MODE }));

admin.get("/gate", async (c) => {
  const gate = c.env.CG_GATE.get(c.env.CG_GATE.idFromName("global"));
  return c.json(await gate.usage());
});

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const ProtocolBody = z.strictObject({
  protocol_sha256: Hex64,
  model_hash: Hex64,
  /** Build + simulate only; nothing is sent. */
  dry_run: z.boolean().default(false),
});

function committerError(c: Context<{ Bindings: Env }>, e: unknown) {
  const name = e instanceof Error ? e.name : "Error";
  const message = e instanceof Error ? redact(e.message) : "unknown error";
  jsonLog("error", "admin.committer_error", { error: name, message });
  if (e instanceof CommitterConfigError) return c.json({ error: { code: "not_configured", message } }, 503);
  if (e instanceof InvariantViolation || e instanceof ConcurrencyConflict)
    return c.json({ error: { code: "conflict", message } }, 409);
  return c.json({ error: { code: "committer_failed", message: name } }, 500);
}

/** Null when the model may be committed; otherwise the reason (hash mismatch, backfill card, missing). */
async function protocolModelRefusal(bucket: R2Bucket, modelHash: string, mustExist: boolean): Promise<string | null> {
  try {
    await loadActiveModel(bucket, modelHash);
    return null;
  } catch (e) {
    if (e instanceof ModelUnavailable && !mustExist && (await bucket.head(modelKey(modelHash))) === null) return null;
    if (e instanceof ModelUnavailable || e instanceof ModelError) return e.message;
    throw e;
  }
}

/**
 * One-off protocol commitment: `RA1|protocol|<sha256>|<model_hash>` (BUILD_SPEC §9.2).
 * Idempotent per protocol hash. A real send requires PROTOCOL_HASH and MODEL_HASH to be configured
 * and equal to the body (two independent sources must agree); a dry run only needs them to match if set.
 */
admin.post("/commit/protocol", async (c) => {
  const body = ProtocolBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: { code: "bad_request", message: z.prettifyError(body.error) } }, 400);
  const { protocol_sha256, model_hash, dry_run } = body.data;
  if (c.env.PROTOCOL_HASH && c.env.PROTOCOL_HASH !== protocol_sha256)
    return c.json({ error: { code: "bad_request", message: "protocol_sha256 does not match PROTOCOL_HASH" } }, 400);
  if (c.env.MODEL_HASH && c.env.MODEL_HASH !== model_hash)
    return c.json({ error: { code: "bad_request", message: "model_hash does not match MODEL_HASH" } }, 400);
  if (!dry_run && (!c.env.PROTOCOL_HASH || !c.env.MODEL_HASH))
    return c.json(
      {
        error: {
          code: "not_configured",
          message: "PROTOCOL_HASH and MODEL_HASH must be set (and equal the body) before the protocol memo is sent",
        },
      },
      503,
    );
  // ADR 007 ruling: a model whose card saw backfill rows is never committed. A model already in R2 PUBLIC is
  // verified here (dry run too); a real send additionally requires it to be there.
  const refusal = await protocolModelRefusal(c.env.PUBLIC, model_hash, !dry_run);
  if (refusal !== null) return c.json({ error: { code: "model_refused", message: refusal } }, 409);
  try {
    const deps = await committerDeps(c.env);
    if (dry_run) {
      const memo = protocolMemo(protocol_sha256, model_hash);
      const p = await deps.chain.prepare(memo);
      return c.json({
        dry_run: true,
        memo,
        committer: deps.chain.address,
        compute_unit_limit: p.computeUnitLimit,
        micro_lamports_per_cu: Number(p.microLamports),
        units_consumed: p.unitsConsumed === null ? null : Number(p.unitsConsumed),
        existing: await deps.store.getBatch(protocolBatchId(protocol_sha256)),
      });
    }
    return c.json(await commitProtocol(deps, { protocolSha256: protocol_sha256, modelHash: model_hash }));
  } catch (e) {
    return committerError(c, e);
  }
});

const ConfirmatoryBody = z.strictObject({
  analysis_at: z.number().int().positive().default(CONFIRMATORY_ANALYSIS_AT),
  /** Default: build the memo (and simulate it when the committer is configured); nothing is sent. */
  dry_run: z.boolean().default(true),
});

/**
 * Commit the stored confirmatory result (D1 `confirmatory_results`) on-chain as
 * `RA1|confirmatory|<sha256(JCS(result))>|at=<analysis_at>` (ADR 003). A dry run (the default) returns the memo and
 * hash, plus a simulation when the committer secrets are configured; `dry_run: false` sends it (idempotent).
 */
admin.post("/commit/confirmatory", async (c) => {
  const body = ConfirmatoryBody.safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) return c.json({ error: { code: "bad_request", message: z.prettifyError(body.error) } }, 400);
  const { analysis_at, dry_run } = body.data;
  const row = await c.env.DB.prepare("SELECT json FROM confirmatory_results WHERE analysis_at = ?")
    .bind(analysis_at)
    .first<{ json: string }>();
  if (!row)
    return c.json(
      { error: { code: "not_found", message: "no stored confirmatory result for this analysis time" } },
      404,
    );
  const result = ConfirmatoryResult.parse(JSON.parse(row.json));
  const resultSha256 = await confirmatoryResultSha256(result);
  const memo = confirmatoryMemo(resultSha256, analysis_at);
  try {
    if (dry_run) {
      let simulation: { committer: string; compute_unit_limit: number; units_consumed: number | null } | null = null;
      let existing = null;
      try {
        const deps = await committerDeps(c.env);
        const p = await deps.chain.prepare(memo);
        existing = await deps.store.getBatch(confirmatoryBatchId(analysis_at));
        simulation = {
          committer: deps.chain.address,
          compute_unit_limit: p.computeUnitLimit,
          units_consumed: p.unitsConsumed === null ? null : Number(p.unitsConsumed),
        };
      } catch (e) {
        if (!(e instanceof CommitterConfigError)) throw e;
      }
      return c.json({
        dry_run: true,
        analysis_at,
        result_sha256: resultSha256,
        memo,
        status: result.status,
        simulation,
        existing,
      });
    }
    return c.json(await commitConfirmatory(await committerDeps(c.env), { analysisAt: analysis_at, resultSha256 }));
  } catch (e) {
    return committerError(c, e);
  }
});

/** Manually run one committer pass (same as the collect cron). */
admin.post("/commit/run", async (c) => {
  try {
    return c.json({ results: await runCommitter(await committerDeps(c.env)) });
  } catch (e) {
    return committerError(c, e);
  }
});

// ---------------- backfill (ADR 007) ----------------

const StartBody = BackfillParams.extend({
  /** Validate, resolve the reserve proxy and estimate credits; nothing is written and no CoinGecko call is made. */
  dry_run: z.boolean().default(false),
});
const RunId = z.string().regex(/^bf-[A-Za-z0-9-]{1,60}$/);
const nowS = () => Math.floor(Date.now() / 1000);

/** Start a BackfillWorkflow run. One run at a time; the run id is also the workflow instance id. */
admin.post("/backfill", async (c) => {
  const body = StartBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: { code: "bad_request", message: z.prettifyError(body.error) } }, 400);
  const { dry_run, ...params } = body.data;
  const now = nowS();
  try {
    checkWindow(params, now);
  } catch (e) {
    if (e instanceof BackfillParamError) return c.json({ error: { code: "bad_request", message: e.message } }, 400);
    throw e;
  }
  const proxy = await resolveProxy(c.env.DB, params);
  const estimate = estimateCredits(params);
  if ("error" in proxy) return c.json({ error: { code: "proxy_unavailable", message: proxy.error }, proxy }, 409);
  if (dry_run) return c.json({ dry_run: true, params, proxy, estimate });
  const active = await c.env.DB.prepare(
    "SELECT run_id FROM backfill_runs WHERE status IN ('running', 'stopping') LIMIT 1",
  ).first<{ run_id: string }>();
  if (active) return c.json({ error: { code: "conflict", message: `run ${active.run_id} is still active` } }, 409);
  if (!c.env.COINGECKO_API_KEY) return c.json({ error: { code: "not_configured", message: "no CoinGecko key" } }, 503);
  const runId = `bf-${new Date(now * 1000).toISOString().slice(0, 19).replace(/[:T]/g, "-")}`;
  await c.env.DB.prepare(
    `INSERT INTO backfill_runs (run_id, created_at, updated_at, status, params_json, credit_cap, credits_used,
       min_vol_6h_usd, proxy_json) VALUES (?, ?, ?, 'running', ?, ?, 0, ?, ?)`,
  )
    .bind(runId, now, now, JSON.stringify(params), params.credit_cap, proxy.minVol6hUsd, JSON.stringify(proxy.proxy))
    .run();
  try {
    await c.env.BACKFILL.create({ id: runId, params: { run_id: runId } });
  } catch (e) {
    await finishRun(c.env.DB, runId, "failed", "workflow_create_failed");
    jsonLog("error", "admin.backfill_create_failed", { message: e instanceof Error ? redact(e.message) : "unknown" });
    return c.json({ error: { code: "workflow_failed", message: "could not create the workflow instance" } }, 500);
  }
  jsonLog("info", "admin.backfill_started", { run_id: runId, credit_cap: params.credit_cap });
  return c.json({ run_id: runId, proxy, estimate }, 201);
});

admin.get("/backfill/:id", async (c) => {
  const id = RunId.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ error: { code: "bad_request", message: "bad run id" } }, 400);
  const run = await c.env.DB.prepare("SELECT * FROM backfill_runs WHERE run_id = ?").bind(id.data).first<RunRow>();
  if (!run) return c.json({ error: { code: "not_found", message: "unknown run" } }, 404);
  let instance: unknown = null;
  try {
    instance = await (await c.env.BACKFILL.get(id.data)).status();
  } catch {
    instance = null; // instance retention expired or not found: the D1 row is the record
  }
  return c.json({
    run: { ...run, params: JSON.parse(run.params_json), proxy: run.proxy_json ? JSON.parse(run.proxy_json) : null },
    instance,
    summary: await runSummary(c.env.DB, id.data),
  });
});

/** Stop: the run refuses its next CoinGecko call (run-capped gate) and the instance is terminated if possible. */
admin.post("/backfill/:id/stop", async (c) => {
  const id = RunId.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ error: { code: "bad_request", message: "bad run id" } }, 400);
  const res = await c.env.DB.prepare(
    "UPDATE backfill_runs SET status = 'stopping', reason = 'stop_requested', updated_at = ? WHERE run_id = ? AND status = 'running'",
  )
    .bind(nowS(), id.data)
    .run();
  if (!res.meta.changes) return c.json({ error: { code: "conflict", message: "run is not running" } }, 409);
  let terminated = false;
  try {
    await (await c.env.BACKFILL.get(id.data)).terminate();
    terminated = true;
  } catch {
    terminated = false; // the workflow sees 'stopping' at its next step and stops itself
  }
  if (terminated) await finishRun(c.env.DB, id.data, "stopped", "stop_requested");
  return c.json({ run_id: id.data, stopping: true, terminated });
});

/** Write the ml dataset (forward resolved + backfill rows, flagged) to R2 RAW datasets/F1/L1/<date>.jsonl.gz. */
admin.post("/dataset/export", async (c) => {
  const out = await exportDataset(c.env.DB, c.env.RAW, nowS());
  jsonLog("info", "admin.dataset_exported", { key: out.key, forward: out.forward, backfill: out.backfill });
  return c.json(out);
});
