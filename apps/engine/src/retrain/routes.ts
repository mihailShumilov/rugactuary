/**
 * Nightly retrain API (ADR 012), called by the GitHub Actions job with its own token. The token opens these routes
 * only: it reads the dataset export, records a build, and asks for a memo and an activation. Every condition of
 * ADR 012 §3 is checked here, so the job cannot skip one. What the engine cannot check is how a model was trained: the
 * card and the parity result are the job's own statements (ADR 012 §7).
 */
import {
  CONFIRMATORY_ANALYSIS_AT,
  ConfirmatoryResult,
  confirmatoryResultSha256,
  loadModel,
  ModelError,
} from "@rug-actuary/core";
import { activeModelHash, openKeyOutage } from "@rug-actuary/db";
import { confirmatoryMemo, modelMemo } from "@rug-actuary/solana";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { bearerAuth } from "../auth";
import { commitModel, confirmatoryBatchId } from "../committer/committer";
import { modelCommitRefusal } from "../committer/model-guard";
import { CommitterConfigError, ConcurrencyConflict, InvariantViolation } from "../committer/ports";
import { committerDeps, jsonLog, redact } from "../committer/runtime";
import { loadActiveModel, ModelUnavailable, modelCommittedOnChain, modelKey } from "../predictor/model-store";
import { gateFailures } from "./gates";

type Ctx = Context<{ Bindings: Env }>;

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** ADR 012 §4: the first build is from the export of 2026-12-16, fixed before the confirmatory result. */
export const FIRST_BUILD_AT = CONFIRMATORY_ANALYSIS_AT + 86_400;
const nowS = () => Math.floor(Date.now() / 1000);
const dayOf = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
const refuse = (c: Ctx, status: 400 | 404 | 409 | 503, code: string, message: string) =>
  c.json({ error: { code, message } }, status);

const Manifest = z.looseObject({ sha256_jsonl: Hex64, created_at: z.number().int() });
const datasetKey = (date: string) => `datasets/F1/L1/${date}`;

async function readManifest(env: Env, date: string): Promise<z.infer<typeof Manifest> | null> {
  const obj = await env.RAW.get(`${datasetKey(date)}.manifest.json`);
  return obj ? Manifest.parse(await obj.json()) : null;
}

/** ADR 012 §3, the conditions that do not depend on the model. Null when a nightly model may be released. */
export async function releaseRefusal(env: Env, now: number): Promise<string | null> {
  if (env.MODE !== "live") return "MODE is not live";
  if (env.RETRAIN_ENABLED !== "true") return "RETRAIN_ENABLED is not true";
  if ((await openKeyOutage(env.DB)) !== null) return "collection is paused: CoinGecko rejects the key";
  if (now < CONFIRMATORY_ANALYSIS_AT) return "before the analysis time (2026-12-15 00:00 UTC)";
  const row = await env.DB.prepare("SELECT json FROM confirmatory_results WHERE analysis_at = ?")
    .bind(CONFIRMATORY_ANALYSIS_AT)
    .first<{ json: string }>();
  if (!row) return "the confirmatory result is not stored yet";
  const result = ConfirmatoryResult.parse(JSON.parse(row.json));
  const batch = await env.DB.prepare("SELECT status, memo FROM batches WHERE batch_id = ?")
    .bind(confirmatoryBatchId(CONFIRMATORY_ANALYSIS_AT))
    .first<{ status: string; memo: string }>();
  if (batch?.status !== "confirmed") return "the RA1|confirmatory memo is not confirmed";
  if (batch.memo !== confirmatoryMemo(await confirmatoryResultSha256(result), CONFIRMATORY_ANALYSIS_AT))
    return "the RA1|confirmatory memo does not commit the stored result";
  const { status } = result;
  if (status !== "beats_a") return `the confirmatory result is ${status}: protocol §9 fixes the model that ships`;
  return null;
}

/** Why this build can never be released, or null: it passed its gates, was not active before, and its file verifies. */
async function buildRefusal(env: Env, hash: string): Promise<string | null> {
  const passed = await env.DB.prepare("SELECT 1 AS x FROM model_builds WHERE model_hash = ? AND status = 'passed'")
    .bind(hash)
    .first();
  if (!passed) return "not a recorded build, or it did not pass the gates";
  // A person may have rolled it back; the job must not undo that.
  const before = await env.DB.prepare("SELECT 1 AS x FROM model_activations WHERE model_hash = ?").bind(hash).first();
  if (before) return "the model was already active once; only the owner can activate it again";
  try {
    await loadActiveModel(env.PUBLIC, hash);
  } catch (e) {
    if (e instanceof ModelUnavailable || e instanceof ModelError) return e.message;
    throw e;
  }
  return null;
}

/** A passed build whose memo confirmed as the successor of the active model, but that was never activated. */
async function pendingRelease(env: Env, active: string | null): Promise<string | null> {
  if (active === null) return null;
  const { results } = await env.DB.prepare(
    `SELECT b.model_hash AS model_hash, b.memo AS memo FROM batches b
     JOIN model_builds m ON m.model_hash = b.model_hash AND m.status = 'passed'
     WHERE b.kind = 'model' AND b.status = 'confirmed'
       AND b.model_hash NOT IN (SELECT model_hash FROM model_activations)`,
  ).all<{ model_hash: string; memo: string }>();
  return results.find((r) => r.memo === modelMemo(r.model_hash, active))?.model_hash ?? null;
}

export const retrain = new Hono<{ Bindings: Env }>();

retrain.use("*", bearerAuth("RETRAIN_TOKEN"));
retrain.use(
  "*",
  bodyLimit({
    maxSize: 5 * 1024 * 1024,
    onError: (c) => c.json({ error: { code: "payload_too_large", message: "Body exceeds 5 MB" } }, 413),
  }),
);

/** What the job needs to decide what to do today. */
retrain.get("/status", async (c) => {
  const now = nowS();
  const date = dayOf(now);
  const manifest = await readManifest(c.env, date);
  const build = await c.env.DB.prepare("SELECT status, model_hash FROM model_builds WHERE run_date = ?")
    .bind(date)
    .first<{ status: string; model_hash: string | null }>();
  const active = await activeModelHash(c.env.DB, c.env.MODEL_HASH);
  return c.json({
    date,
    build_allowed: c.env.RETRAIN_ENABLED === "true" && now >= FIRST_BUILD_AT,
    release_refusal: await releaseRefusal(c.env, now),
    active_model_hash: active,
    pending_release: await pendingRelease(c.env, active),
    export: manifest ? { sha256_jsonl: manifest.sha256_jsonl, created_at: manifest.created_at } : null,
    build,
  });
});

retrain.get("/dataset/:file", async (c) => {
  const m = /^(\d{4}-\d{2}-\d{2})\.(jsonl\.gz|manifest\.json)$/.exec(c.req.param("file"));
  const obj = m ? await c.env.RAW.get(`${datasetKey(m[1] ?? "")}.${m[2]}`) : null;
  if (!obj) return refuse(c, 404, "not_found", "no such export");
  return c.body(obj.body, 200, {
    "content-type": m?.[2] === "jsonl.gz" ? "application/gzip" : "application/json",
    "cache-control": "no-store",
  });
});

const BuildBody = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.enum(["no_split", "failed"]),
    export_sha256: Hex64,
    reason: z.string().min(1).max(500),
  }),
  z.strictObject({
    status: z.literal("built"),
    export_sha256: Hex64,
    /** Failures the job saw itself (`rugml gate`, TS parity). The engine adds its own. */
    failures: z.array(z.string().max(500)).max(20),
    model: z.record(z.string(), z.unknown()),
  }),
]);

/** Record today's one build (ADR 012 §4). The model.json is stored also when a gate failed: every build is public. */
retrain.post("/build", async (c) => {
  const body = BuildBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return refuse(c, 400, "bad_request", z.prettifyError(body.error));
  const now = nowS();
  if (c.env.RETRAIN_ENABLED !== "true") return refuse(c, 409, "disabled", "RETRAIN_ENABLED is not true");
  if (now < FIRST_BUILD_AT) return refuse(c, 409, "too_early", "no build before 2026-12-16 00:00 UTC");
  const date = dayOf(now);
  const manifest = await readManifest(c.env, date);
  if (manifest?.sha256_jsonl !== body.data.export_sha256)
    return refuse(c, 409, "wrong_export", "export_sha256 is not today's export");

  let modelHash: string | null = null;
  let failures: string[];
  let status: string;
  if (body.data.status !== "built") {
    failures = [body.data.reason];
    status = body.data.status;
  } else {
    try {
      modelHash = (await loadModel(body.data.model)).model_hash;
    } catch (e) {
      if (e instanceof ModelError) return refuse(c, 400, "model_invalid", e.message);
      throw e;
    }
    failures = [...body.data.failures, ...gateFailures(body.data.model)];
    status = failures.length ? "gate_failed" : "passed";
  }
  const recorded = () =>
    c.env.DB.prepare("SELECT status, model_hash FROM model_builds WHERE run_date = ?")
      .bind(date)
      .first<{ status: string; model_hash: string | null }>();
  const same = (b: { status: string; model_hash: string | null }) => b.model_hash === modelHash && b.status === status;
  const earlier = await recorded();
  if (earlier && !same(earlier))
    return refuse(c, 409, "already_built", `another build is already recorded for ${date}`);
  // The file first, so a recorded build always has one. Content-addressed and verified above; never overwritten.
  if (modelHash !== null && body.data.status === "built" && (await c.env.PUBLIC.head(modelKey(modelHash))) === null)
    await c.env.PUBLIC.put(modelKey(modelHash), JSON.stringify(body.data.model), {
      httpMetadata: { contentType: "application/json" },
    });
  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO model_builds (run_date, status, model_hash, export_sha256, failures_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(date, status, modelHash, body.data.export_sha256, JSON.stringify(failures), now)
    .run();
  const stored = await recorded();
  if (!stored || !same(stored)) return refuse(c, 409, "already_built", `another build is already recorded for ${date}`);
  jsonLog("info", "retrain.built", { date, status, model_hash: modelHash });
  return c.json({ date, status, model_hash: modelHash, failures });
});

const HashBody = z.strictObject({ model_hash: Hex64 });

/** Today's build by this hash, if it passed every gate. Only that model gets a memo. */
async function passedToday(env: Env, hash: string, now: number): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS x FROM model_builds WHERE run_date = ? AND model_hash = ? AND status = 'passed'",
  )
    .bind(dayOf(now), hash)
    .first();
  return row !== null;
}

/** Send (or resume) the `RA1|model` memo. The job repeats the call until `state` is `confirmed`. */
retrain.post("/commit", async (c) => {
  const body = HashBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return refuse(c, 400, "bad_request", z.prettifyError(body.error));
  const now = nowS();
  const hash = body.data.model_hash;
  const blocked = await releaseRefusal(c.env, now);
  if (blocked !== null) return refuse(c, 409, "release_refused", blocked);
  if (!(await passedToday(c.env, hash, now)))
    return refuse(c, 409, "release_refused", "not today's build, or it did not pass the gates");
  const active = await activeModelHash(c.env.DB, c.env.MODEL_HASH);
  if (active === null) return refuse(c, 409, "release_refused", "no active model to replace");
  const reason =
    (await buildRefusal(c.env, hash)) ??
    (await modelCommitRefusal(
      { DB: c.env.DB, PUBLIC: c.env.PUBLIC, MODEL_HASH: active },
      { modelHash: hash, prevModelHash: active, now },
    ));
  if (reason !== null) {
    jsonLog("warn", "retrain.commit_refused", { model_hash: hash, reason });
    return refuse(c, 409, "release_refused", reason);
  }
  try {
    return c.json(await commitModel(await committerDeps(c.env), { modelHash: hash, prevModelHash: active }));
  } catch (e) {
    const name = e instanceof Error ? e.name : "Error";
    jsonLog("error", "retrain.commit_failed", { error: name, message: e instanceof Error ? redact(e.message) : null });
    if (e instanceof CommitterConfigError) return refuse(c, 503, "not_configured", "the committer is not configured");
    if (e instanceof InvariantViolation || e instanceof ConcurrencyConflict)
      return refuse(c, 409, "conflict", redact(e.message));
    return c.json({ error: { code: "committer_failed", message: name } }, 500);
  }
});

const Report = z.looseObject({
  format: z.literal("rug-actuary-report/v1"),
  model_hash: Hex64,
  heads: z.partialRecord(z.enum(["24", "72", "168"]), z.looseObject({ status: z.string() })),
});
const MAX_REPORT_CHARS = 50_000;
const ValidationBody = z.strictObject({ model_hash: Hex64, report: Report });

/** Record the validation score of a committed nightly model, once (ADR 012 §5). */
retrain.post("/validation", async (c) => {
  const body = ValidationBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return refuse(c, 400, "bad_request", z.prettifyError(body.error));
  const { model_hash, report } = body.data;
  if (report.model_hash !== model_hash) return refuse(c, 400, "bad_request", "the report is for another model");
  const text = JSON.stringify(report);
  if (text.length > MAX_REPORT_CHARS) return refuse(c, 400, "bad_request", "the report is too large");
  const built = await c.env.DB.prepare("SELECT 1 AS x FROM model_builds WHERE model_hash = ?").bind(model_hash).first();
  if (!built || !(await modelCommittedOnChain(c.env.DB, model_hash)))
    return refuse(c, 409, "not_committed", "the model is not a committed nightly build (protocol §6)");
  const res = await c.env.DB.prepare(
    "INSERT OR IGNORE INTO model_validations (model_hash, scored_at, report_json) VALUES (?, ?, ?)",
  )
    .bind(model_hash, nowS(), text)
    .run();
  if (res.meta.changes === 0) return refuse(c, 409, "already_scored", "the validation fold was already scored");
  return c.json({ model_hash, recorded: true });
});

/**
 * Make a committed build the active model. Idempotent. The build may be from an earlier day: if a night stopped between
 * its memo and its activation, the no-fork rule would block every later night.
 */
retrain.post("/activate", async (c) => {
  const body = HashBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return refuse(c, 400, "bad_request", z.prettifyError(body.error));
  const now = nowS();
  const hash = body.data.model_hash;
  const blocked = await releaseRefusal(c.env, now);
  if (blocked !== null) return refuse(c, 409, "release_refused", blocked);
  const active = await activeModelHash(c.env.DB, c.env.MODEL_HASH);
  if (active === hash) return c.json({ model_hash: hash, activated: false, active: hash });
  if (active === null) return refuse(c, 409, "release_refused", "no active model to replace");
  const reason = await buildRefusal(c.env, hash);
  if (reason !== null) return refuse(c, 409, "release_refused", reason);
  const memo = await c.env.DB.prepare(
    "SELECT 1 AS x FROM batches WHERE kind = 'model' AND status = 'confirmed' AND model_hash = ? AND memo = ?",
  )
    .bind(hash, modelMemo(hash, active))
    .first();
  if (!memo) return refuse(c, 409, "release_refused", "no confirmed RA1|model memo replaces the active model");
  // Only if the active model is still the one the memo replaces (a person may have switched it meanwhile).
  const res = await c.env.DB.prepare(
    `INSERT INTO model_activations (model_hash, prev_model_hash, activated_at, source)
     SELECT ?1, ?2, ?3, 'nightly'
     WHERE COALESCE((SELECT model_hash FROM model_activations ORDER BY id DESC LIMIT 1), ?2) = ?2`,
  )
    .bind(hash, active, now)
    .run();
  if (res.meta.changes === 0) return refuse(c, 409, "conflict", "the active model changed meanwhile");
  jsonLog("info", "retrain.activated", { model_hash: hash, prev_model_hash: active });
  return c.json({ model_hash: hash, activated: true, active: hash });
});
