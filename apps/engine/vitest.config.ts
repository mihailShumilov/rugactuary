import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "../../packages/db/migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Blank the chain secrets so a local .dev.vars can never make a test reach a real RPC.
          bindings: {
            ADMIN_TOKEN: "test-admin-token-0123456789-abcdefgh",
            MODE: "fixtures",
            TEST_MIGRATIONS: migrations,
            HELIUS_RPC_URL: "",
            // Never a real CoinGecko key in tests: every test uses a fake fetch.
            COINGECKO_API_KEY: "",
            COMMITTER_SECRET_KEY: "",
            // Production pins the frozen hashes in wrangler.jsonc vars; tests start with none configured.
            PROTOCOL_HASH: "",
            MODEL_HASH: "",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
