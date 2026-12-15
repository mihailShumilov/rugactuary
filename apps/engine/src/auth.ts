import type { MiddlewareHandler } from "hono";

/** Shorter tokens are treated as unset: the routes stay closed. */
export const TOKEN_MIN_LENGTH = 32;

/** Constant-time compare via SHA-256 digests (equal length regardless of input). */
async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

/** Bearer token from the named secret. A RETRAIN_TOKEN equal to the admin token is refused: it would open both. */
export function bearerAuth(secret: "ADMIN_TOKEN" | "RETRAIN_TOKEN"): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const shared = secret === "RETRAIN_TOKEN" && c.env.RETRAIN_TOKEN === c.env.ADMIN_TOKEN;
    const configured = shared ? undefined : c.env[secret];
    const expected = configured && configured.length >= TOKEN_MIN_LENGTH ? configured : undefined;
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!expected || !token || !(await safeEqual(token, expected)))
      return c.json({ error: { code: "unauthorized", message: "Missing or invalid bearer token" } }, 401);
    await next();
  };
}
