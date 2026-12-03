/**
 * POST /api/rpc (BUILD_SPEC §10.2, §13, ADR 008): Helius JSON-RPC passthrough for the in-app wallet flow only.
 * - Methods: exactly what buy-flow.ts calls (simulateTransaction, sendTransaction, getSignatureStatuses). The server's
 *   own build-time calls (lookup tables, balances, chain tip) go to Helius directly, not through this proxy.
 * - Per-method params (security review M1): transactions are base64, ≤ 1232 bytes decoded, and must carry our
 *   `RA1|buy|…` Memo; getSignatureStatuses takes ≤ 4 signatures; config keys are allowlisted.
 * - Same-site only: `Sec-Fetch-Site: same-origin` (browsers) or the app's `X-RA-Client: web` header (a custom header
 *   forces a CORS preflight that this route never answers), plus the Origin check.
 * - Body ≤ 64 KB (streamed count), single requests only, per-IP limit (RPC_LIMITER, fail closed) and a global daily
 *   cap (D1 `web_daily_usage`, kind "rpc") as a kill switch.
 * - HELIUS_RPC_URL (carries the API key) comes from env only. It is never logged, echoed or returned; upstream errors
 *   are replaced with a generic JSON-RPC error.
 */
import { MEMO_PROGRAM_ADDRESS, parseBuyMemo } from "@rug-actuary/solana";
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type BuyBindings, baseUrlOf, clientIp, isFixtures } from "./buy-service";
import { allowedByLimiter, BodyTooLarge, consumeDailyBudget, readBodyCapped } from "./guards";

type Env = { Bindings: BuyBindings };

export const RPC_ALLOWED_METHODS = ["simulateTransaction", "sendTransaction", "getSignatureStatuses"] as const;
export const RPC_MAX_BODY_BYTES = 64 * 1024;
/** Packet limit for a Solana transaction (bytes). */
export const RPC_MAX_TX_BYTES = 1232;
export const RPC_MAX_SIGNATURES = 4;
/** Must match `ratelimits` RPC_LIMITER in wrangler.jsonc. */
export const RPC_RATE_LIMIT = { limit: 60, periodS: 60 } as const;
/** Header the app's RPC client sends (wallet-client.ts). */
export const RPC_CLIENT_HEADER = "x-ra-client";
const UPSTREAM_TIMEOUT_MS = 15_000;

const Id = z.union([z.string().max(64), z.number().int(), z.null()]);
const Base64Tx = z
  .string()
  .max(Math.ceil((RPC_MAX_TX_BYTES * 4) / 3) + 4)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);
const Commitment = z.enum(["processed", "confirmed", "finalized"]);
const Signature = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);

const SimulateParams = z.tuple([
  Base64Tx,
  z.strictObject({
    encoding: z.literal("base64"),
    sigVerify: z.boolean().optional(),
    replaceRecentBlockhash: z.boolean().optional(),
    commitment: Commitment.optional(),
  }),
]);
const SendParams = z.tuple([
  Base64Tx,
  z.strictObject({
    encoding: z.literal("base64"),
    preflightCommitment: Commitment.optional(),
    skipPreflight: z.literal(false).optional(),
    maxRetries: z.number().int().min(0).max(5).optional(),
  }),
]);
const StatusParams = z.union([
  z.tuple([z.array(Signature).min(1).max(RPC_MAX_SIGNATURES)]),
  z.tuple([
    z.array(Signature).min(1).max(RPC_MAX_SIGNATURES),
    z.strictObject({ searchTransactionHistory: z.boolean().optional() }),
  ]),
]);

const JsonRpcRequest = z.discriminatedUnion("method", [
  z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: Id,
    method: z.literal("simulateTransaction"),
    params: SimulateParams,
  }),
  z.strictObject({ jsonrpc: z.literal("2.0"), id: Id, method: z.literal("sendTransaction"), params: SendParams }),
  z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: Id,
    method: z.literal("getSignatureStatuses"),
    params: StatusParams,
  }),
]);
const Envelope = z.object({ id: Id.optional(), method: z.string().max(64) });

type Id = z.infer<typeof Id>;

const b64 = getBase64Encoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/** True when the base64 wire transaction is ≤ 1232 bytes and carries an `RA1|buy|…` Memo (our capped buy). */
export function isOurBuyTransaction(wire: string): boolean {
  try {
    const bytes = new Uint8Array(b64.encode(wire));
    if (bytes.length > RPC_MAX_TX_BYTES) return false;
    const tx = getTransactionDecoder().decode(bytes);
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (msg.version !== 0) return false; // capped buys are v0
    return msg.instructions.some((ix) => {
      // Program ids are always static accounts (never loaded from lookup tables).
      if (msg.staticAccounts[ix.programAddressIndex] !== MEMO_PROGRAM_ADDRESS || !ix.data) return false;
      const text = utf8.decode(ix.data);
      return text.startsWith("RA1|buy|") && parseBuyMemo(text) !== null;
    });
  } catch {
    return false;
  }
}

function rpcError(c: Context<Env>, status: ContentfulStatusCode, id: Id, code: number, message: string) {
  c.header("cache-control", "no-store");
  return c.json({ jsonrpc: "2.0", id, error: { code, message } }, status);
}

function log(event: string, fields: Record<string, string | number>) {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

export function rpcProxyRoutes(
  fetchFn: typeof fetch = (...a) => fetch(...a),
  now: () => number = () => Math.floor(Date.now() / 1000),
) {
  const app = new Hono<Env>();

  app.post("/api/rpc", async (c) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== baseUrlOf(c.env, c.req.url) && origin !== new URL(c.req.url).origin)
      return rpcError(c, 403, null, -32003, "cross-origin requests are not allowed");
    const site = c.req.header("sec-fetch-site");
    if (site !== "same-origin" && c.req.header(RPC_CLIENT_HEADER) !== "web")
      return rpcError(c, 403, null, -32003, "only the rug actuary app may use this endpoint");
    if (!(await allowedByLimiter(c.env, c.env.RPC_LIMITER, `rpc:${clientIp((n) => c.req.header(n))}`))) {
      c.header("retry-after", String(RPC_RATE_LIMIT.periodS));
      return rpcError(c, 429, null, -32005, "rate limited");
    }
    let bytes: Uint8Array;
    try {
      bytes = await readBodyCapped(c.req.raw, RPC_MAX_BODY_BYTES);
    } catch (e) {
      if (e instanceof BodyTooLarge) return rpcError(c, 413, null, -32600, "request too large");
      throw e;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return rpcError(c, 400, null, -32700, "parse error");
    }
    if (Array.isArray(raw)) return rpcError(c, 400, null, -32600, "batch requests are not supported");
    const env = Envelope.safeParse(raw);
    if (!env.success) return rpcError(c, 400, null, -32600, "invalid request");
    const id = env.data.id ?? null;
    if (!(RPC_ALLOWED_METHODS as readonly string[]).includes(env.data.method)) {
      log("rpc.method_rejected", { method: env.data.method });
      return rpcError(c, 403, id, -32601, "method not allowed");
    }
    const parsed = JsonRpcRequest.safeParse(raw);
    if (!parsed.success) return rpcError(c, 400, id, -32602, "invalid params");
    const req = parsed.data;
    if (req.method !== "getSignatureStatuses" && !isOurBuyTransaction(req.params[0]))
      return rpcError(c, 403, id, -32602, "only rug actuary capped-buy transactions may be relayed");

    if (isFixtures(c.env)) return rpcError(c, 503, id, -32004, "fixtures: the RPC proxy is offline");
    const upstreamUrl = c.env.HELIUS_RPC_URL;
    if (!upstreamUrl) return rpcError(c, 503, id, -32004, "RPC is not configured");
    if (!(await consumeDailyBudget(c.env, "rpc", now())))
      return rpcError(c, 503, id, -32004, "the RPC proxy is paused for today");

    let res: Response;
    try {
      res = await fetchFn(upstreamUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (e) {
      log("rpc.upstream_failed", { method: req.method, error: e instanceof Error ? e.name : "unknown" });
      return rpcError(c, 502, id, -32002, "upstream RPC unavailable");
    }
    if (!res.ok) {
      log("rpc.upstream_status", { method: req.method, status: res.status });
      return rpcError(c, res.status === 429 ? 429 : 502, id, -32002, "upstream RPC error");
    }
    const text = await res.text();
    c.header("cache-control", "no-store");
    c.header("content-type", "application/json");
    return c.body(text, 200);
  });

  app.all("/api/rpc", (c) => rpcError(c, 405, null, -32600, "use POST"));

  return app;
}
