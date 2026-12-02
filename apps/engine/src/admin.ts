import { protocolMemo } from "@rug-actuary/solana";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { commitProtocol, protocolBatchId, runCommitter } from "./committer/committer";
import { CommitterConfigError, ConcurrencyConflict, InvariantViolation } from "./committer/ports";
import { committerDeps, jsonLog, redact } from "./committer/runtime";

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

/** Manually run one committer pass (same as the collect cron). */
admin.post("/commit/run", async (c) => {
  try {
    return c.json({ results: await runCommitter(await committerDeps(c.env)) });
  } catch (e) {
    return committerError(c, e);
  }
});
