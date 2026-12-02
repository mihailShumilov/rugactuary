# ADR 000 — Phase 0 tooling deviations from the spec

Date: 2026-12-02 · Status: accepted

1. **Workers tests use `@cloudflare/vitest-plugin`.** `@cloudflare/vitest-pool-workers` is deprecated and was renamed to `@cloudflare/vitest-plugin`. Tests use `cloudflareTest()` and `import { env, exports } from "cloudflare:workers"`.
2. **Vitest 4.1.x** (peer range of the Workers plugin). **TypeScript 5.9** (spec: 5.x; 6/7 are available but were not adopted).
3. **Fonts via `@fontsource-variable/geist{,-mono}`.** The `geist` npm package targets `next/font`; Fontsource is the Vite equivalent of the same typeface.
4. **shadcn/ui** is initialised by hand (`components.json`, `cn()`, tokens mapped to shadcn variable names in `app.css`). Primitives are added with `pnpm dlx shadcn add <name>`.
5. **`pnpm demo`** runs `CLOUDFLARE_ENV=fixtures vite dev`. A `fixtures` env in `apps/web/wrangler.jsonc` sets `MODE=fixtures` and has no D1/R2/DO bindings.
6. **Schema additions to §6.5:** `decision_points.reason` (skip reason) and `batches.kind` also allows `model` (for the `RA1|model` memo).
7. **gitleaks 8.30** uses `gitleaks git --staged`, which replaces `protect --staged`.
8. **CoinGeckoGate** returns budget refusals as values (`{ ok:false, budgetExceeded }`), not as thrown errors, because custom error classes do not survive DO RPC. The client in `packages/coingecko` turns them into `BudgetExceeded`.
9. **`compatibility_date` is `2026-11-30`, not `2026-12-01`.** The workerd binary bundled with `@cloudflare/vite-plugin` 1.70 supports dates only up to 2026-11-30. Move it forward when the toolchain catches up.
