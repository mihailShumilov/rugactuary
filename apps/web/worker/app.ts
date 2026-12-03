import { Hono } from "hono";
import { actionsRoutes } from "./actions";
import { buyRoutes } from "./buy";
import { rpcProxyRoutes } from "./rpc-proxy";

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

// M5: Blink (Solana Actions), in-app capped buy, Helius RPC proxy (BUILD_SPEC §10, solana-actions skill).
app.route("/", actionsRoutes());
app.route("/", buyRoutes());
app.route("/", rpcProxyRoutes());

app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "Unknown API route" } }, 404));
