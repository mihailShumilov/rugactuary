import { Hono } from "hono";
import { tokenApp } from "./token";

export type WebBindings = Pick<Env, "MODE" | "MODEL_HASH">;

export const app = new Hono<{ Bindings: WebBindings }>();

app.use("/api/*", async (c, next) => {
  await next();
  c.header("x-rug-actuary-mode", c.env.MODE);
  c.header("x-model-hash", c.env.MODEL_HASH ?? "none");
});

app.get("/api/health", (c) => {
  c.header("cache-control", "no-store");
  return c.json({ ok: true, mode: c.env.MODE });
});

// Token screen: /api/token/:mint, /api/token/:mint/size, /api/cohorts, /t/* (worker/token.ts).
app.route("/", tokenApp);

app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "Unknown API route" } }, 404));
