import { Hono } from "hono";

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

admin.use("*", async (c, next) => {
  const expected = c.env.ADMIN_TOKEN;
  const header = c.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!expected || !token || !(await safeEqual(token, expected))) {
    return c.json({ error: { code: "unauthorized", message: "Missing or invalid bearer token" } }, 401);
  }
  await next();
});

admin.get("/health", (c) => c.json({ ok: true, mode: c.env.MODE }));

admin.get("/gate", async (c) => {
  const gate = c.env.CG_GATE.get(c.env.CG_GATE.idFromName("global"));
  return c.json(await gate.usage());
});
