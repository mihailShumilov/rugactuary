import { CONFIRMATORY_ANALYSIS_AT, ConfirmatoryResult, confirmatoryResultSha256, ModelError } from "@rug-actuary/core";
import { activeModelHash } from "@rug-actuary/db";
import { confirmatoryMemo, modelMemo, protocolMemo } from "@rug-actuary/solana";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { bearerAuth } from "./auth";
import { finishRun, runSummary } from "./backfill/backfill-workflow";
import {
  BackfillParamError,
  BackfillParams,
  estimateCredits,
  forwardCutoff,
  pilotPreset,
  planRun,
  type RunRow,
  resolveProxy,
} from "./backfill/params";
import { pilotReport } from "./backfill/pilot";
import { backfillTokenLabels } from "./collector/labels-backfill";
import {
  commitConfirmatory,
  commitModel,
  commitProtocol,
  confirmatoryBatchId,
  modelBatchId,
  protocolBatchId,
  runCommitter,
} from "./committer/committer";
import { modelCommitRefusal } from "./committer/model-guard";
import { CommitterConfigError, ConcurrencyConflict, InvariantViolation } from "./committer/ports";
import { committerDeps, jsonLog, redact } from "./committer/runtime";
import { exportDataset } from "./dataset/export";
import { loadActiveModel, ModelUnavailable, modelCommittedOnChain, modelKey } from "./predictor/model-store";

export const admin = new Hono<{ Bindings: Env }>();

admin.use("*", bearerAuth("ADMIN_TOKEN"));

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

const ModelBody = z.strictObject({
  model_hash: Hex64,
  /** Must be the active hash (D1 `model_activations`, else MODEL_HASH): a replacement is committed only while its predecessor is active. */
  prev_model_hash: Hex64,
  /** Default: run the guards and build the memo (and simulate it when the committer is configured); nothing is sent. */
  dry_run: z.boolean().default(true),
});

/**
 * Commit a model replacement on-chain as `RA1|model|<model_hash>|<prev12>` (BUILD_SPEC §9.2, protocol §5, §7).
 * Refused (409 `model_refused`) when the model.json does not load, `prev_model_hash` is not the active hash, any
 * committed model.json does not verify, or the §7 no-revert rule would break (rates after non-rates, or a
 * `baseline_a` head after that head was trained). Activate it afterwards with `POST /admin/activate-model`.
 */
admin.post("/commit/model", async (c) => {
  const body = ModelBody.safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) return c.json({ error: { code: "bad_request", message: z.prettifyError(body.error) } }, 400);
  const { model_hash, prev_model_hash, dry_run } = body.data;
  const refusal =
    (await protocolModelRefusal(c.env.PUBLIC, model_hash, true)) ??
    (await failedBuildRefusal(c.env.DB, model_hash)) ??
    (await modelCommitRefusal(
      { DB: c.env.DB, PUBLIC: c.env.PUBLIC, MODEL_HASH: (await activeModelHash(c.env.DB, c.env.MODEL_HASH)) ?? "" },
      { modelHash: model_hash, prevModelHash: prev_model_hash, now: nowS() },
    ));
  if (refusal !== null) {
    jsonLog("warn", "admin.model_refused", { model_hash, reason: refusal });
    return c.json({ error: { code: "model_refused", message: refusal } }, 409);
  }
  const memo = modelMemo(model_hash, prev_model_hash);
  try {
    if (dry_run) {
      let simulation: { committer: string; compute_unit_limit: number; units_consumed: number | null } | null = null;
      let existing = null;
      try {
        const deps = await committerDeps(c.env);
        const p = await deps.chain.prepare(memo);
        existing = await deps.store.getBatch(modelBatchId(model_hash));
        simulation = {
          committer: deps.chain.address,
          compute_unit_limit: p.computeUnitLimit,
          units_consumed: p.unitsConsumed === null ? null : Number(p.unitsConsumed),
        };
      } catch (e) {
        if (!(e instanceof CommitterConfigError)) throw e;
      }
      return c.json({ dry_run: true, model_hash, prev_model_hash, memo, simulation, existing });
    }
    return c.json(
      await commitModel(await committerDeps(c.env), { modelHash: model_hash, prevModelHash: prev_model_hash }),
    );
  } catch (e) {
    return committerError(c, e);
  }
});

/** A nightly build that failed its gates is never released, by hand either (ADR 012 §3). */
async function failedBuildRefusal(db: D1Database, modelHash: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT status FROM model_builds WHERE model_hash = ? AND status != 'passed' LIMIT 1")
    .bind(modelHash)
    .first<{ status: string }>();
  return row ? `this nightly build is recorded as ${row.status} (ADR 012)` : null;
}

/**
 * Make any on-chain committed model active (the §9 model, or a rollback from a nightly model). The reason is stored
 * and public. After the analysis time only (protocol §7 no-revert rule); before it, switching stays a reviewed deploy
 * of `MODEL_HASH`.
 */
admin.post("/activate-model", async (c) => {
  const body = z
    .strictObject({ model_hash: Hex64, reason: z.string().trim().min(10).max(500) })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: { code: "bad_request", message: z.prettifyError(body.error) } }, 400);
  const hash = body.data.model_hash;
  const active = await activeModelHash(c.env.DB, c.env.MODEL_HASH);
  const refusal =
    nowS() < CONFIRMATORY_ANALYSIS_AT
      ? "before the analysis time"
      : active === null
        ? "no active model to replace"
        : !(await modelCommittedOnChain(c.env.DB, hash))
          ? "the model has no confirmed memo"
          : ((await protocolModelRefusal(c.env.PUBLIC, hash, true)) ?? (await failedBuildRefusal(c.env.DB, hash)));
  if (refusal !== null) return c.json({ error: { code: "model_refused", message: refusal } }, 409);
  if (active !== hash)
    await c.env.DB.prepare(
      "INSERT INTO model_activations (model_hash, prev_model_hash, activated_at, source, reason) VALUES (?, ?, ?, 'manual', ?)",
    )
      .bind(hash, active, nowS(), body.data.reason)
      .run();
  jsonLog("info", "admin.model_activated", { model_hash: hash, prev_model_hash: active });
  return c.json({ model_hash: hash, activated: active !== hash });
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
const TERMINAL = new Set(["complete", "errored", "terminated", "unknown"]);

/**
 * Reconcile a run row left `running` / `stopping` with its workflow instance: an instance that ended (or no longer
 * exists) without finishing the row marks it `failed` (errored) or `stopped`, so a dead run never blocks new ones.
 */
async function reconcileRun(env: Env, runId: string): Promise<string | null> {
  let status: string;
  try {
    status = (await (await env.BACKFILL.get(runId)).status()).status;
  } catch {
    status = "unknown"; // not found or retention expired
  }
  if (!TERMINAL.has(status)) return status;
  await finishRun(env.DB, runId, status === "errored" ? "failed" : "stopped", `instance_${status}`);
  return status;
}

const OffsetSummary = z.array(
  z.looseObject({
    offsetH: z.number(),
    ok: z.boolean(),
    failure: z.string().nullable(),
    precision: z.number().nullable(),
    nAbove: z.number(),
    minVol6hUsd: z.number().nullable(),
  }),
);

/** One line per offset of an auto proxy: pass / fail and why (null for fixed / none). */
function proxyOffsetSummary(proxy: Record<string, unknown>) {
  const o = OffsetSummary.safeParse(proxy.offsets);
  if (!o.success) return null;
  return o.data.map((x) => ({
    offset_h: x.offsetH,
    status: x.ok ? "pass" : "fail",
    failure: x.failure,
    n: x.nAbove,
    precision: x.precision,
    min_vol_6h_usd: x.minVol6hUsd,
  }));
}

/** The pilot preset (params.ts pilotPreset) with its plan, proxy and estimate, or why it cannot run now. */
async function pilotPresetPlan(db: D1Database, now: number, cutoff: number | null) {
  const params = pilotPreset(now, cutoff);
  try {
    const plan = planRun(params, now, cutoff);
    const proxy = await resolveProxy(db, params);
    return {
      params,
      plan: {
        slices: plan.slices.length,
        first_slice: plan.slices[0] ?? null,
        last_slice: plan.slices.at(-1) ?? null,
        probes: plan.probes,
      },
      proxy_offsets: proxyOffsetSummary(proxy.proxy),
      proxy_error: "error" in proxy ? proxy.error : null,
      estimate: estimateCredits(params, { slices: plan.slices.length, probes: plan.probes.length }),
    };
  } catch (e) {
    if (e instanceof BackfillParamError) return { params, error: e.message };
    throw e;
  }
}

/** Start a BackfillWorkflow run. One run at a time; the run id is also the workflow instance id. */
admin.post("/backfill", async (c) => {
  const body = StartBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: { code: "bad_request", message: z.prettifyError(body.error) } }, 400);
  const { dry_run, ...params } = body.data;
  const now = nowS();
  const cutoff = await forwardCutoff(c.env.DB);
  let plan: ReturnType<typeof planRun>;
  try {
    plan = planRun(params, now, cutoff);
  } catch (e) {
    if (e instanceof BackfillParamError) return c.json({ error: { code: "bad_request", message: e.message } }, 400);
    throw e;
  }
  const proxy = params.mode === "label_only" ? { proxy: { mode: "label_only" } } : await resolveProxy(c.env.DB, params);
  const featured =
    params.mode === "label_only"
      ? ((
          await c.env.DB.prepare("SELECT COUNT(*) AS n FROM backfill_pools WHERE status = 'featured'").first<{
            n: number;
          }>()
        )?.n ?? 0)
      : 0;
  const estimate = estimateCredits(params, {
    slices: plan.slices.length,
    probes: plan.probes.length,
    featuredPools: featured,
  });
  const planOut = {
    slices: plan.slices.length,
    first_slice: plan.slices[0] ?? null,
    last_slice: plan.slices.at(-1) ?? null,
    trimmed_slices: plan.trimmed,
    forward_cutoff: plan.forwardCutoff,
    probe_hours: plan.probes,
  };
  // Dry run: per-offset proxy pass/fail and one concrete pilot plan the human can approve as is.
  const proxyOffsets = proxyOffsetSummary(proxy.proxy);
  const pilot = dry_run ? await pilotPresetPlan(c.env.DB, now, cutoff) : null;
  if ("error" in proxy)
    return c.json(
      {
        error: { code: "proxy_unavailable", message: proxy.error },
        proxy,
        proxy_offsets: proxyOffsets,
        ...(pilot ? { pilot_preset: pilot } : {}),
      },
      409,
    );
  if (dry_run)
    return c.json({
      dry_run: true,
      params,
      plan: planOut,
      proxy,
      proxy_offsets: proxyOffsets,
      estimate,
      pilot_preset: pilot,
    });
  if (!c.env.COINGECKO_API_KEY) return c.json({ error: { code: "not_configured", message: "no CoinGecko key" } }, 503);
  const stale = await c.env.DB.prepare(
    "SELECT run_id FROM backfill_runs WHERE status IN ('running', 'stopping') LIMIT 1",
  ).first<{ run_id: string }>();
  if (stale) await reconcileRun(c.env, stale.run_id);
  // Random suffix: two starts in the same second never share an id. The insert itself refuses a second active
  // run in one statement (security review m1), so a race between two starts cannot create two.
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");
  const runId = `bf-${new Date(now * 1000).toISOString().slice(0, 19).replace(/[:T]/g, "-")}-${suffix}`;
  const ins = await c.env.DB.prepare(
    `INSERT INTO backfill_runs (run_id, created_at, updated_at, status, mode, params_json, credit_cap, credits_used,
       proxy_json, forward_cutoff)
     SELECT ?, ?, ?, 'running', ?, ?, ?, 0, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM backfill_runs WHERE status IN ('running', 'stopping'))`,
  )
    .bind(
      runId,
      now,
      now,
      params.mode,
      JSON.stringify(params),
      params.credit_cap,
      JSON.stringify(proxy.proxy),
      plan.forwardCutoff,
    )
    .run();
  if (!ins.meta.changes) {
    const active = await c.env.DB.prepare(
      "SELECT run_id FROM backfill_runs WHERE status IN ('running', 'stopping') LIMIT 1",
    ).first<{ run_id: string }>();
    return c.json({ error: { code: "conflict", message: `run ${active?.run_id ?? "?"} is still active` } }, 409);
  }
  try {
    await c.env.BACKFILL.create({ id: runId, params: { run_id: runId, slices: plan.slices, probes: plan.probes } });
  } catch (e) {
    await finishRun(c.env.DB, runId, "failed", "workflow_create_failed");
    jsonLog("error", "admin.backfill_create_failed", { message: e instanceof Error ? redact(e.message) : "unknown" });
    return c.json({ error: { code: "workflow_failed", message: "could not create the workflow instance" } }, 500);
  }
  jsonLog("info", "admin.backfill_started", { run_id: runId, mode: params.mode, credit_cap: params.credit_cap });
  return c.json({ run_id: runId, plan: planOut, proxy, estimate }, 201);
});

admin.get("/backfill/:id", async (c) => {
  const id = RunId.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ error: { code: "bad_request", message: "bad run id" } }, 400);
  let run = await c.env.DB.prepare("SELECT * FROM backfill_runs WHERE run_id = ?").bind(id.data).first<RunRow>();
  if (!run) return c.json({ error: { code: "not_found", message: "unknown run" } }, 404);
  let instance: string | null = null;
  if (run.status === "running" || run.status === "stopping") {
    instance = await reconcileRun(c.env, id.data);
    run = (await c.env.DB.prepare("SELECT * FROM backfill_runs WHERE run_id = ?").bind(id.data).first<RunRow>()) ?? run;
  }
  return c.json({
    run: { ...run, params: JSON.parse(run.params_json), proxy: run.proxy_json ? JSON.parse(run.proxy_json) : null },
    instance,
    summary: await runSummary(c.env.DB, id.data),
  });
});

/** Pilot gates (ADR 007): scope share, trades cap, proxy precision, unresolvable: ohlcv, megafilter loss. */
admin.get("/backfill/:id/pilot", async (c) => {
  const id = RunId.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ error: { code: "bad_request", message: "bad run id" } }, 400);
  const report = await pilotReport(c.env.DB, id.data);
  if (!report) return c.json({ error: { code: "not_found", message: "unknown run" } }, 404);
  return c.json(report);
});

/**
 * Stop: the run refuses its next CoinGecko call (run-capped gate) and the instance is terminated. The row is
 * finished `stopped` when the instance is gone or ended (terminate succeeded, or it is already terminal); a
 * running instance that cannot be terminated sees `stopping` at its next step and finishes the row itself.
 */
admin.post("/backfill/:id/stop", async (c) => {
  const id = RunId.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ error: { code: "bad_request", message: "bad run id" } }, 400);
  const res = await c.env.DB.prepare(
    "UPDATE backfill_runs SET status = 'stopping', reason = 'stop_requested', updated_at = ? WHERE run_id = ? AND status IN ('running', 'stopping')",
  )
    .bind(nowS(), id.data)
    .run();
  if (!res.meta.changes) return c.json({ error: { code: "conflict", message: "run is not active" } }, 409);
  let terminated = false;
  let instance = "unknown";
  try {
    const inst = await c.env.BACKFILL.get(id.data);
    instance = (await inst.status()).status;
    if (!TERMINAL.has(instance)) {
      await inst.terminate();
      terminated = true;
    }
  } catch (e) {
    jsonLog("warn", "admin.backfill_terminate_failed", {
      run_id: id.data,
      message: e instanceof Error ? redact(e.message).slice(0, 200) : "unknown",
    });
  }
  const finished = terminated || TERMINAL.has(instance);
  if (finished) await finishRun(c.env.DB, id.data, "stopped", "stop_requested");
  return c.json({ run_id: id.data, stopping: !finished, stopped: finished, terminated, instance });
});

/** Write the ml datasets to R2 RAW: forward rows datasets/F1/L1/, descriptive backfill rows datasets/F1/L1-PI/. */
admin.post("/dataset/export", async (c) => {
  const out = await exportDataset(c.env.DB, c.env.RAW, nowS());
  jsonLog("info", "admin.dataset_exported", { forward: out.forward.rows, backfill: out.backfill.rows });
  return c.json(out);
});

/** One-off token label fill from stored megafilter responses (no CoinGecko calls). Call again with `cursor`. */
const LabelsBackfillBody = z.object({
  cursor: z.string().min(1).max(1024).optional(),
  limit: z.number().int().min(1).max(200).default(200),
});
admin.post("/labels/backfill", async (c) => {
  const body = LabelsBackfillBody.safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) return c.json({ error: { code: "bad_request", message: "cursor?: string, limit?: 1..200" } }, 400);
  const out = await backfillTokenLabels(c.env.DB, c.env.RAW, {
    limit: body.data.limit,
    ...(body.data.cursor ? { cursor: body.data.cursor } : {}),
  });
  jsonLog("info", "admin.labels_backfill", { objects: out.objects, labels: out.labels, updated: out.updated });
  return c.json(out);
});
