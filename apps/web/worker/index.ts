import { app } from "./app";
import { effectiveMode } from "./mode";

export default {
  async fetch(req, env, ctx) {
    const mode = await effectiveMode(env);
    return app.fetch(req, mode === env.MODE ? env : Object.assign({}, env, { MODE: mode }), ctx);
  },
} satisfies ExportedHandler<Env>;
