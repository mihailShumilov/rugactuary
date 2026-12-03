import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Miniflare (workerd) integration tests for the web Worker, fixtures environment: no D1/R2/DO, no keys.
// Chain secrets are blanked so a local .dev.vars can never make a test reach a real RPC or Jupiter.
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./worker/index.ts",
      wrangler: { configPath: "./wrangler.jsonc", environment: "fixtures" },
      miniflare: { bindings: { MODE: "fixtures", HELIUS_RPC_URL: "", JUPITER_API_KEY: "" } },
    }),
  ],
  test: { include: ["test-workers/**/*.test.ts"] },
});
