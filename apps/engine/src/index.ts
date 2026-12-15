import { Hono } from "hono";
import { admin } from "./admin";
import { handlePoolJobs } from "./consumer/pool-job";
import { retrain } from "./retrain/routes";
import { handleScheduled } from "./scheduled";

export { BackfillWorkflow } from "./backfill/backfill-workflow";
export { CoinGeckoGate } from "./gate/coingecko-gate";
export { EngineRpc } from "./wallet/rpc";

const app = new Hono<{ Bindings: Env }>();
app.route("/admin", admin);
app.route("/retrain", retrain);
app.notFound((c) => c.json({ error: { code: "not_found", message: "Not found" } }, 404));

export default {
  fetch: app.fetch,
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(handleScheduled(controller, env));
  },
  async queue(batch, env) {
    await handlePoolJobs(batch, env);
  },
} satisfies ExportedHandler<Env>;
