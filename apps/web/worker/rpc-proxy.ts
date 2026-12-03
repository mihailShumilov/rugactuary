/**
 * POST /api/rpc (BUILD_SPEC §10.2, §13): Helius JSON-RPC passthrough for the in-app wallet flow.
 * - Strict method allowlist (only what the capped-buy flow needs); single requests only (no batches).
 * - Body ≤ 64 KB; per-IP rate limit (RPC_LIMITER); cross-origin browser requests refused (Origin check).
 * - HELIUS_RPC_URL (carries the API key) comes from env only. It is never logged, echoed or returned; upstream
 *   errors are replaced with a generic JSON-RPC error.
 */
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { allowedByLimiter, type BuyBindings, baseUrlOf, clientIp, isFixtures } from "./buy-service";

type Env = { Bindings: BuyBindings };

export const RPC_ALLOWED_METHODS = [
  "getLatestBlockhash",
  "sendTransaction",
  "simulateTransaction",
  "getSignatureStatuses",
  "getBalance",
  "getAccountInfo",
  "getMultipleAccounts",
] as const;
const ALLOWED = new Set<string>(RPC_ALLOWED_METHODS);
export const RPC_MAX_BODY_BYTES = 64 * 1024;
/** Must match `ratelimits` RPC_LIMITER in wrangler.jsonc. */
export const RPC_RATE_LIMIT = { limit: 60, periodS: 60 } as const;
const UPSTREAM_TIMEOUT_MS = 15_000;

const JsonRpcRequest = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(64), z.number().int(), z.null()]),
  method: z.string().max(64),
  params: z.union([z.array(z.unknown()).max(8), z.record(z.string(), z.unknown())]).optional(),
});

type Id = string | number | null;

function rpcError(c: Context<Env>, status: ContentfulStatusCode, id: Id, code: number, message: string) {
  c.header("cache-control", "no-store");
  return c.json({ jsonrpc: "2.0", id, error: { code, message } }, status);
}

function log(event: string, fields: Record<string, string | number>) {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

export function rpcProxyRoutes(fetchFn: typeof fetch = (...a) => fetch(...a)) {
  const app = new Hono<Env>();

  app.post("/api/rpc", async (c) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== baseUrlOf(c.env, c.req.url) && origin !== new URL(c.req.url).origin)
      return rpcError(c, 403, null, -32003, "Cross-origin requests are not allowed");
    if (!(await allowedByLimiter(c.env.RPC_LIMITER, `rpc:${clientIp((n) => c.req.header(n))}`))) {
      c.header("retry-after", String(RPC_RATE_LIMIT.periodS));
      return rpcError(c, 429, null, -32005, "Rate limited");
    }
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > RPC_MAX_BODY_BYTES) return rpcError(c, 413, null, -32600, "Request too large");
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > RPC_MAX_BODY_BYTES) return rpcError(c, 413, null, -32600, "Request too large");

    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return rpcError(c, 400, null, -32700, "Parse error");
    }
    if (Array.isArray(raw)) return rpcError(c, 400, null, -32600, "Batch requests are not supported");
    const parsed = JsonRpcRequest.safeParse(raw);
    if (!parsed.success) return rpcError(c, 400, null, -32600, "Invalid request");
    const req = parsed.data;
    if (!ALLOWED.has(req.method)) {
      log("rpc.method_rejected", { method: req.method.slice(0, 64) });
      return rpcError(c, 403, req.id, -32601, "Method not allowed");
    }
    if (isFixtures(c.env)) return rpcError(c, 503, req.id, -32004, "fixtures: the RPC proxy is offline");
    const upstreamUrl = c.env.HELIUS_RPC_URL;
    if (!upstreamUrl) return rpcError(c, 503, req.id, -32004, "RPC is not configured");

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
      return rpcError(c, 502, req.id, -32002, "Upstream RPC unavailable");
    }
    if (!res.ok) {
      log("rpc.upstream_status", { method: req.method, status: res.status });
      return rpcError(c, res.status === 429 ? 429 : 502, req.id, -32002, "Upstream RPC error");
    }
    const text = await res.text();
    c.header("cache-control", "no-store");
    c.header("content-type", "application/json");
    return c.body(text, 200);
  });

  app.all("/api/rpc", (c) => rpcError(c, 405, null, -32600, "Use POST"));

  return app;
}
