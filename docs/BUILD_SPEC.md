# Rug Actuary — Build Spec for Claude Code

> **Survivorship-free risk pricing for long-tail Solana tokens.**
> The probability it dies, the price of being wrong, and the most you should put in.

Entry for **Long Tail** (CoinGecko API × Superteam, Solana), **Trading & Financial Markets** track.
Hard deadline: **15 Dec 2026 23:59 UTC**. Internal submission target: **15 Dec, 14:00 Kyiv**.

This file is the single source of truth for building the project with Claude Code. Phase 0 (§17) turns this spec into the repo scaffold, `CLAUDE.md`, agents, skills, hooks and MCP config. After Phase 0, `CLAUDE.md` + `.claude/` carry the rules. This file stays in `docs/BUILD_SPEC.md` as the reference.

---

## 0. How to use this document (for Claude Code)

1. Read the whole file once before writing code.
2. Execute **Phase 0** (§17.1) exactly: create the files whose full contents are given in §16. Do not paraphrase them.
3. Then follow the milestones in §18 in order. Each milestone has a **Definition of Done (DoD)**. Do not start the next milestone until the DoD passes or the human explicitly says to skip.
4. When this spec and reality disagree (an endpoint behaves differently, a package API changed), **reality wins**:
   - verify via MCP docs servers / Context7;
   - update the relevant section of `docs/BUILD_SPEC.md`;
   - log the decision in `docs/decisions/NNN-title.md` (ADR, 10 lines max).
5. Anything marked **[VERIFY]** was not live-tested when this spec was written. Test it before building on it.
6. Language: code, comments, docs, commits, UI copy — **English**. The human talks to you in Russian; answer in Russian.

---

## 1. Product brief

### 1.1 Problem
Every Solana risk tool (RugCheck, SolSniffer, GeckoTerminal GT Score, DEXTscore, GMGN flags) outputs a **heuristic 0–100 score**. None of them:
- says *what* the score means (no probability, no horizon);
- publishes whether it is right (no calibration, no track record);
- tells you *how much* to buy.

Screeners also show only survivors. CoinGecko keeps dead pools; nobody prices risk from them.

### 1.2 What we ship
For a long-tail Solana token in scope (§7.1), Rug Actuary returns:
1. **P(soft death within 7 days)** — a calibrated probability, with the cohort it comes from.
2. **Expected loss** and **loss if it dies**, as % and $.
3. **Exit-slippage curve** — how much you lose just by selling size X now.
4. **Max position size for what you can lose** — "to lose at most $50 if it dies, buy at most $50; expected loss $23.16, a bad death (90th pct) ≈ $48.51" (ADR 005 rev. 2).
5. **Proof**: every forecast is **committed on Solana mainnet before the outcome** (Merkle root in a Memo). Realized calibration is public, with a verifier anyone can run.
6. **Action**: a **Blink** (Solana Action) and an in-app button that buy **capped** at the max size via Jupiter.
7. **Wallet view**: connect a wallet → holdings ranked by expected $ loss over 7 days.

### 1.3 What we explicitly do NOT ship
- No insurance or cover product (moral hazard, adverse selection, licensing).
- No "scam detection" claims. We predict **soft death** (price/liquidity collapse or inactivity), not intent.
- No autonomous trading. Every transaction is signed by the user.
- No Raydium/Orca coverage in v1 (no `liquidity_events` there).

### 1.4 Pitch claims (allowed vs forbidden)
Allowed, hedged with "in our scan of ~15 products and ~140 hackathon repos":
- First Solana memecoin risk tool that outputs a **calibrated 7-day death probability** and publishes its **Brier score and reliability curve against GT Score**.
- Forecasts are **committed on mainnet before outcomes**, so the track record can't be cherry-picked.
- Risk is turned into a **maximum dollar size** for your loss budget, exit slippage included.

Forbidden (never write these in README/UI/video):
- "first to use dead pools / avoid survivorship bias";
- "first ML rug prediction";
- "first survival analysis of pump.fun";
- "first on-chain track record";
- "detects scams/rugs";
- "proven accurate".

### 1.5 Judging rubric we design against
Official criteria (all tracks): **Usefulness**, **CoinGecko data at work**, **Execution** (runs from README), **Solana integration**, **Design & 3-min demo**.
Trading lens: **"Are the numbers right, and is the risk handled?"**

| Criterion | How we win it |
|---|---|
| Usefulness | Sizing answer in $, wallet risk ranking, Blink that caps size |
| CoinGecko data | 10+ endpoint families; rarely used ones: `trades/range`, `liquidity_events`, wallet endpoints, `holders_chart`, megafilter, `developer_address`. A "Data X-ray" on every number |
| Execution | `pnpm demo` runs fully offline from fixtures (no key). Live site + replay mode after the key expires |
| Solana | Mainnet Memo commitments + verifier, Blink, wallet connect, on-chain data |
| Design & demo | Calm "actuarial terminal" UI, shareable OG cards, a 3-min story that opens with committed forecasts |
| Lens | Brier/AUC/ECE vs baselines, out-of-sample, no look-ahead; tail loss shown next to expected loss |

---

## 2. Confirmed technology decisions

Confirmed by the human on 2 Dec 2026. Do not change without asking.

| Area | Decision |
|---|---|
| Runtime | **Cloudflare Workers, Paid plan** ($5/mo). Two Workers: `web`, `engine` |
| Language | **TypeScript (strict)** everywhere at runtime; **Python 3.12** only for offline ML |
| Monorepo | **pnpm workspaces + Turborepo** |
| API | **Hono** + **Zod** at every boundary |
| Jobs | **Cron Triggers** → **Queues** → **Workflows** (backfill) |
| Rate limiting | **Durable Object (SQLite-backed)** token bucket + credit ledger for CoinGecko |
| DB | **D1** + **Drizzle ORM** (migrations via drizzle-kit + wrangler) |
| Blob store | **R2**: raw API responses (gzip), datasets, public forecast batches |
| Cache | Cache API (+ KV only where a global key/value is needed) |
| Frontend | **Vite + React 19 + TanStack Router + TanStack Query**, **Tailwind v4 + shadcn/ui**, **Recharts** (via shadcn charts) + custom SVG, **Motion**, fonts **Geist Sans + Geist Mono** |
| Hosting web | Same Worker serves SPA assets + `/api` + `/actions` + OG images (`@cloudflare/vite-plugin`) |
| Solana client | **@solana/kit 7+**, **@solana/kit-plugin-rpc**, **@solana/kit-plugin-wallet 0.14+**, **@solana/react 7+**, `@solana-program/memo`, `@solana-program/compute-budget`. **No** `@solana/web3.js` v1, **no** wallet-adapter |
| Commitments | **SPL Memo program on mainnet**, signed by a hot committer key held as a Worker secret |
| Swaps | **Jupiter Swap API v2** `GET /swap/v2/build` (instructions) → we assemble the tx (adds our Memo) |
| Blinks | Solana Actions spec, implemented directly in Hono with Zod types. `@solana/actions` is not required. `actions.json` at the domain root. Register with the Dialect registry |
| RPC | **Helius** (paid key, server-side only). Browser never sees the key: `/api/rpc` allowlisted proxy |
| ML | **uv**, polars, scikit-learn (logistic baseline + isotonic), **LightGBM**; export to JSON; inference in TS |
| Quality | Biome (lint+format), `tsc --strict`, Vitest + `@cloudflare/vitest-pool-workers`, Playwright, pytest, gitleaks |
| CI/CD | GitHub Actions → `wrangler deploy`; preview deploys per PR |
| Domain | Custom domain, TBD → `PUBLIC_BASE_URL` env var everywhere; never hardcode |
| Docs/code language | English |

### 2.1 Platform facts this design relies on (checked 2 Dec 2026)
- **Workers limits.** Paid plan: up to 5 min CPU per invocation (default 30 s, set `limits.cpu_ms`) and 10,000 subrequests per invocation by default. Free plan: 10 ms CPU and 50 external subrequests.
- **Queues, Workflows, Durable Objects** work on the Paid plan.
- **Jupiter.**
  - Swap API v2 lives at `https://api.jup.ag/swap/v2` and needs the `x-api-key` header.
  - `/build` requires `taker` and returns `computeBudgetInstructions`, `setupInstructions`, `swapInstruction`, `cleanupInstruction`, `otherInstructions`, `tipInstruction`, `addressesByLookupTableAddress` and `blockhashWithMetadata`. Instruction data is base64.
  - `/order` transactions cannot be modified, so we use `/build` to add a Memo.
  - Free key: about 1 RPS.
- **Solana Actions.**
  - `actions.json` sits at the domain root.
  - GET returns `{ type?, icon, title, description, label, disabled?, links.actions[] }`.
  - POST body is `{ account }`; the response is `{ type: "transaction", transaction: base64, message? }`.
  - Icons must be absolute URLs to SVG, PNG or WebP.
  - Blinks unfurl on X only after Dialect registry verification. `dial.to` renders any blink.
- **CoinGecko.** Endpoint facts are in §5.

---

## 3. Architecture

### 3.1 Overview

```mermaid
flowchart LR
  subgraph CF[Cloudflare]
    subgraph ENGINE[Worker: engine]
      CRON[Cron triggers] --> COL[Collector]
      COL --> Q[(Queue: pool-jobs)]
      Q --> CONS[Queue consumer]
      WF[Workflow: Backfill] --> Q
      RES[Resolver] --> COMMIT[Committer]
      COL --> COMMIT
      DO[[DO: CoinGeckoGate<br/>token bucket + credit ledger]]
    end
    subgraph WEB[Worker: web]
      SPA[SPA assets] 
      API[Hono /api]
      ACT[/actions + actions.json/]
      OG[/og images/]
      RPC[/api/rpc proxy/]
    end
    D1[(D1: rugactuary)]
    R2[(R2: raw + datasets + public batches)]
  end
  CG[(CoinGecko Pro API)]
  JUP[(Jupiter Swap v2)]
  HEL[(Helius RPC)]
  SOL[(Solana mainnet)]
  PY[Python ML offline on Mac]

  CONS -- every call via --> DO
  API -- every call via --> DO
  DO --> CG
  CONS --> D1 & R2
  COMMIT -- Memo tx --> HEL --> SOL
  API --> D1 & R2
  ACT --> JUP
  RPC --> HEL
  R2 -- datasets --> PY -- model.json --> R2
```

### 3.2 Responsibilities
- **engine** (no public routes except `/admin/*` behind a bearer token):
  - cron: collect new pools, take decision-point snapshots, predict, commit, resolve, compute cohort stats, export datasets;
  - queue consumer: per-pool fetch + feature computation;
  - Workflow `BackfillWorkflow`: durable historical backfill;
  - Durable Object `CoinGeckoGate`: the **only** path to CoinGecko;
  - committer: builds, signs and sends Memo transactions.
- **web**:
  - SPA;
  - public JSON API for the UI (reads D1/R2; calls CoinGecko only through `CoinGeckoGate` via a cross-script DO binding);
  - Solana Actions (Blink) endpoints;
  - OG image rendering;
  - RPC proxy for the browser wallet.
- **Python `ml/`** (offline):
  - pulls datasets from R2;
  - trains, calibrates and evaluates;
  - exports `model.json` + golden vectors; uploads to R2.
  - The engine loads the model by **content hash**.

### 3.3 Modes
`MODE` env var:
- `live` — default in production.
- `replay` — never calls CoinGecko. Serves the latest stored snapshots and predictions from D1/R2. A banner shows the freeze timestamp. Switch production to `replay` before 31 Dec, when the hackathon key expires.
- `fixtures` — local/offline demo. Reads a committed fixture pack from `fixtures/`. No keys needed. `pnpm demo` uses it.

---

## 4. Repository layout

```
rug-actuary/
├─ apps/
│  ├─ web/                      # Vite + React SPA + Hono Worker (one deployable)
│  │  ├─ src/                   # React app (routes, components, features)
│  │  ├─ worker/                # Hono app: /api, /actions, /og, /api/rpc, OG meta injection
│  │  ├─ public/                # static files (favicon, actions.json is served by worker)
│  │  ├─ index.html
│  │  ├─ vite.config.ts
│  │  └─ wrangler.jsonc
│  └─ engine/                   # cron, queues, workflows, DO, committer
│     ├─ src/
│     │  ├─ index.ts            # fetch (admin), scheduled, queue handlers; exports DO + Workflow classes
│     │  ├─ gate/               # CoinGeckoGate Durable Object
│     │  ├─ collector/          # new-pool discovery, decision-point scheduling
│     │  ├─ consumer/           # per-pool job processing
│     │  ├─ backfill/           # BackfillWorkflow
│     │  ├─ predictor/          # load model by hash, run inference, write predictions
│     │  ├─ committer/          # batch → Merkle → Memo tx
│     │  ├─ resolver/           # label resolution, outcome batches, metrics
│     │  └─ export/             # dataset export to R2
│     └─ wrangler.jsonc
├─ packages/
│  ├─ core/                     # PURE TS. No I/O. Shared by web, engine, verifier
│  │  └─ src/{types,features,labels,model,sizing,slippage,merkle,jcs,metrics,cohorts,format}.ts
│  ├─ coingecko/                # typed client: Zod schemas, endpoint fns, gate-aware fetch, raw store
│  ├─ solana/                   # memo commit, tx assembly from Jupiter /build, actions types, verify
│  ├─ db/                       # Drizzle schema + migrations + typed queries
│  └─ config/                   # shared tsconfig, biome config, env schema (Zod)
├─ ml/                          # Python (uv) project
│  ├─ pyproject.toml
│  ├─ src/rugml/{data,train,calibrate,evaluate,export,golden}.py
│  ├─ notebooks/                # marimo notebooks (exploration only)
│  └─ tests/
├─ tools/
│  └─ verifier/                 # CLI: verify batch / proof / outcomes (uses packages/core + solana)
├─ fixtures/                    # small sanitized offline demo pack (no keys, no PII)
├─ docs/
│  ├─ BUILD_SPEC.md             # this file
│  ├─ protocol.md               # pre-registered evaluation protocol (hashed + committed on-chain)
│  ├─ methodology.md            # public methodology & limitations
│  ├─ model-card.md
│  └─ decisions/                # ADRs
├─ .claude/                     # agents, skills, hooks, settings (see §16)
├─ .github/workflows/           # ci.yml, deploy.yml, train-check.yml
├─ CLAUDE.md
├─ README.md
├─ .env.example                 # documents every env var; no values
├─ biome.json  turbo.json  pnpm-workspace.yaml  package.json  tsconfig.base.json
└─ lefthook.yml                 # git hooks: gitleaks, biome, typecheck on staged
```

**Dependency rule:** `apps/*` → `packages/*` → `packages/core`. `core` imports nothing project-internal and performs **no I/O**. `tools/verifier` depends on `core` + `solana` only, so third parties can audit it easily.

---

## 5. Environment, secrets, bindings

### 5.1 Env vars (documented in `.env.example`; local values in `.dev.vars`, gitignored)

| Name | Where | Secret | Notes |
|---|---|---|---|
| `COINGECKO_API_KEY` | engine | yes | Header `x-cg-pro-api-key`. Base URL `https://pro-api.coingecko.com/api/v3` |
| `HELIUS_RPC_URL` | engine, web | yes | `https://mainnet.helius-rpc.com/?api-key=…` |
| `JUPITER_API_KEY` | web | yes | Header `x-api-key` |
| `IP_HASH_SECRET` | web | yes | ≥ 32 random chars; HMAC key for the per-client daily build sub-cap (ADR 008). Absent = sub-cap off, global caps only |
| `COMMITTER_SECRET_KEY` | engine | yes | base58 64-byte keypair of the hot committer wallet. Fund with ≤0.05 SOL |
| `ADMIN_TOKEN` | engine, web | yes | bearer token for `/admin/*` |
| `PUBLIC_BASE_URL` | both | no | e.g. `https://<domain>` (TBD) |
| `MODE` | both | no | `live` \| `replay` \| `fixtures` |
| `MODEL_HASH` | engine, web | no | sha256 of the active `model.json` in R2 |
| `PROTOCOL_HASH` | engine | no | sha256 of `docs/protocol.md` committed on-chain |
| `CG_RPM_LIMIT` | engine | no | default `450` |
| `CG_CREDIT_HARD_CAP` | engine | no | default `400000` |
| `CG_DAILY_SOFT_CAP` | engine | no | default `30000` |

Rules:
- **Never** read or print `.dev.vars` / `.env` content in tool output.
- **Never** commit keys.
- **Never** pass keys to the browser.
- Secrets go to Cloudflare with `wrangler secret put NAME` (the human runs it, or you ask first).

### 5.2 `apps/engine/wrangler.jsonc` (template)

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "rug-actuary-engine",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-01",
  "compatibility_flags": ["nodejs_compat"],
  "observability": { "enabled": true },
  "limits": { "cpu_ms": 120000 },
  "triggers": {
    "crons": [
      "*/15 * * * *",   // collect + decision points + predict + commit
      "7 * * * *",      // resolve matured predictions, outcome batches
      "40 3 * * *"      // cohort stats, metrics snapshot, dataset export
    ]
  },
  "d1_databases": [{ "binding": "DB", "database_name": "rugactuary", "database_id": "<fill>", "migrations_dir": "../../packages/db/migrations" }],
  "r2_buckets": [
    { "binding": "RAW", "bucket_name": "rugactuary-raw" },
    { "binding": "PUBLIC", "bucket_name": "rugactuary-public" }
  ],
  "queues": {
    "producers": [{ "binding": "POOL_JOBS", "queue": "pool-jobs" }],
    "consumers": [{ "queue": "pool-jobs", "max_batch_size": 10, "max_batch_timeout": 5, "max_concurrency": 4, "max_retries": 5, "dead_letter_queue": "pool-jobs-dlq" }]
  },
  "durable_objects": { "bindings": [{ "name": "CG_GATE", "class_name": "CoinGeckoGate" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["CoinGeckoGate"] }],
  "workflows": [{ "name": "backfill", "binding": "BACKFILL", "class_name": "BackfillWorkflow" }],
  "vars": { "MODE": "live", "CG_RPM_LIMIT": "450", "CG_CREDIT_HARD_CAP": "400000", "CG_DAILY_SOFT_CAP": "30000" }
}
```

### 5.3 `apps/web/wrangler.jsonc` (template)

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "rug-actuary-web",
  "main": "worker/index.ts",
  "compatibility_date": "2026-12-01",
  "compatibility_flags": ["nodejs_compat"],
  "observability": { "enabled": true },
  "assets": {
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*", "/actions.json", "/og/*", "/t/*", "/w/*"]
  },
  "d1_databases": [{ "binding": "DB", "database_name": "rugactuary", "database_id": "<fill>" }],
  "r2_buckets": [
    { "binding": "RAW", "bucket_name": "rugactuary-raw" },
    { "binding": "PUBLIC", "bucket_name": "rugactuary-public" }
  ],
  "durable_objects": { "bindings": [{ "name": "CG_GATE", "class_name": "CoinGeckoGate", "script_name": "rug-actuary-engine" }] },
  "vars": { "MODE": "live" }
  // routes / custom_domain: add when the domain is bought
}
```

**[VERIFY]**
- `run_worker_first` array syntax in the current Wrangler version.
- A cross-script DO binding via `script_name` (supported; deploy `engine` first).
- Rate Limiting binding availability for per-IP limits. If it is unavailable, use a small DO.

---

## 6. Data layer

### 6.1 CoinGecko client (`packages/coingecko`)

Every CoinGecko request in the codebase goes through `cg.request(endpoint, params)`. Direct `fetch` to `pro-api.coingecko.com` anywhere else is a **bug**; a lint rule or grep in CI enforces it.

`cg.request` does, in order:
1. **Validate params** (Zod).
2. **Cache lookup.** Key = `sha256(method + path + sorted params)`.
   - `fixtures`/`replay` modes read from `fixtures/` or R2 `raw/` and never touch the network.
   - `live` mode uses the Cache API with a per-endpoint TTL (§6.2).
3. **Acquire a token** from `CoinGeckoGate` (DO). The gate returns `ok` or `{ retryAfterMs }`, or throws `BudgetExceeded`.
4. **Fetch** with header `x-cg-pro-api-key`, 15 s timeout, and retries (§6.4).
5. **Record usage** in the gate: credits used, status code, latency. 4xx/5xx still count against the rate limit.
6. **Store the raw response**, gzip JSON, in R2 at `raw/{endpoint}/{yyyy}/{mm}/{dd}/{cacheKey}.json.gz` with metadata (url-without-key, fetched_at, status). This feeds reproducibility, replay mode and the Data X-ray.
7. **Parse** with the endpoint's Zod schema. On failure, log the raw R2 key and throw `SchemaMismatch`. Never silently coerce.
8. **Return** `{ data, meta: { endpoint, params, fetchedAt, cache: "hit"|"miss", rawKey } }`. `meta` powers the UI "Data X-ray".

### 6.2 Endpoints we use

Base: `https://pro-api.coingecko.com/api/v3`. Network id: `solana`. All are available on the Analyst plan.

| Fn name | Endpoint | Purpose | TTL |
|---|---|---|---|
| `megafilterPools` | `GET /onchain/pools/megafilter?networks=solana&dexes=…&sort=pool_created_at_desc&pool_created_hour_min/max&reserve_in_usd_min…&page` | discover new pools; backfill enumeration; `include=base_token,quote_token,dex` | 60 s |
| `poolsMulti` | `GET /onchain/networks/solana/pools/multi/{≤50 addrs}` | current reserve, price, volume, `locked_liquidity_percentage`, `pool_fee_percentage`, buy/sell breakdown | 60 s |
| `pool` | `GET /onchain/networks/solana/pools/{addr}?include=base_token,quote_token,dex&include_volume_breakdown=true` | single pool detail | 60 s |
| `tokenInfo` | `GET /onchain/networks/solana/tokens/{mint}/info` | `developer_address`, `developer_holding_percentage`, `launchpad_details`, `gt_score`, `gt_score_details`, mint/freeze authority, holder distribution | 10 min |
| `tokenTopPools` | `GET /onchain/networks/solana/tokens/{mint}/pools` | map a mint → its top pool (UI entry by mint) | 5 min |
| `poolTradesRange` | `GET /onchain/networks/solana/pools/{addr}/trades/range?from&to&include_anomalous=true&per_page=300&cursor` | point-in-time features. `from`/`to` MUST be unix seconds (or `YYYY-MM-DD`); ISO timestamps with a time part return HTTP 400. Window ≤ 30 d (31 d → 400). Newest first; `meta.next_cursor`. Expect 10–30+ pages per 72 h on pump-style pools; fetch incrementally between decision points (ADR 001) | immutable once `to` < now−5 min |
| `poolTrades` | `GET /onchain/networks/solana/pools/{addr}/trades?trading_period=1d` | live recent trades for on-demand reports | 30 s |
| `poolOhlcv` | `GET /onchain/networks/solana/pools/{addr}/ohlcv/{minute\|hour}?aggregate&before_timestamp&limit=1000&currency=usd&include_empty_intervals=true` | price paths, labels, death time; with `currency=token` it derives the quote-leg price `include_empty_intervals=true` fills gaps only between the first and last traded hour; there are no candles after the last trade, so the resolver forward-fills the last close to window end (ADR 001) | immutable for closed candles |
| `liquidityEvents` | `GET /onchain/networks/solana/pools/{addr}/liquidity_events?kind&cursor&per_page` | LP add/remove (PumpSwap & Meteora DAMM v2 only, from May 2026) | 5 min |
| `topHolders` | `GET /onchain/networks/solana/tokens/{mint}/top_holders?include_pnl_details=true` | forward snapshots only (holder cost basis, concentration) | 10 min |
| `holdersChart` | `GET /onchain/networks/solana/tokens/{mint}/holders_chart?days=7` | forward snapshots + UI context | 10 min |
| `walletBalances` | `GET /onchain/wallets/{address}/balances?networks=solana&token_type=non_native&per_page=100` (verified 4 Dec, docs/decisions/data/wallet-endpoints.md) | wallet view | 60 s |
| `walletTrades` | `GET /onchain/networks/solana/wallets/{address}/trades` | wallet view ("your entry vs now") — optional | 5 min |
| `simplePriceSol` | `GET /simple/price?ids=solana&vs_currencies=usd` | USD↔SOL for sizing → lamports | 30 s |
| `onchainTokenPrice` | `GET /onchain/simple/networks/solana/token_price/{≤100 mints}?include_inactive_source=true` | batch current prices (resolver) | 60 s |
| `dexesList` | `GET /onchain/networks/solana/dexes` | exact DEX ids, verified in ADR 001: `pumpswap`, `meteora-damm-v2` | 1 day |

Not used in v1 (keep out of scope unless time remains): derivatives, treasuries, RWA endpoints, `/insights`, WebSocket.

**Attribution, required everywhere data is shown:**
- "Data provided by CoinGecko" with the logo linked to `https://www.coingecko.com/en/api`.
- For onchain data: "On-chain data provided by GeckoTerminal".
- Our own numbers (probabilities, sizing) are labelled **"Rug Actuary estimate"**, never as CoinGecko data.

### 6.3 Credit budget (500k total on the hackathon key, expires 31 Dec)

| Use | Budget | Notes |
|---|---|---|
| Day-1 probes | 2k | §6.7 |
| Backfill | 0 | not used in v1 (ADR 001, Plan B): survivor-only after ~7 d. ADR 007 implements a capped, opt-in, descriptive-only backfill (≈ 13k credits for ~5k pools, range 9k–28k, after a pilot that must pass its gates); a run needs an explicit cap |
| Forward collector (13 days) | 85k | ~6.5k/day; trades/range is 10–30 pages per pool per 72 h (ADR 001) |
| Resolver | 10k | batch price checks + OHLCV at maturity |
| On-demand UI (dev + demo + public) | 70k | cached 5 min; per-IP limits |
| **Judging reserve (16–22 Dec)** | **120k** | must not be touched before 15 Dec |
| Hard cap | 400k | gate refuses beyond this; remaining 100k is safety margin |

The gate keeps per-day and per-category counters:
- categories: `probe`, `backfill`, `collector`, `resolver`, `ui`;
- the UI category degrades to **stale cache** when its daily allowance runs out;
- `/status` shows usage.

### 6.4 Rate limiting & retries
- **`CoinGeckoGate` (Durable Object, SQLite):**
  - a token bucket at `CG_RPM_LIMIT` (450/min), refilled continuously;
  - a credit ledger (total, per-day, per-category);
  - a hard cap.
  - Single global instance: `idFromName("global")`.
  - API: `acquire(category, cost=1) → { ok } | { retryAfterMs } | throws BudgetExceeded`; `record(category, status, latencyMs)`.
- **Retries.** On 429/5xx, exponential backoff with jitter: 0.5 s, 1 s, 2 s, 4 s; max 4 attempts. Honour `Retry-After`. Never retry 400/401/403/404. 401 → raise `AuthError` and alert via `/status`.
- **Queue consumers** never sleep inside the handler. If the gate says wait, call `msg.retry({ delaySeconds })`.

### 6.5 Database schema (`packages/db`, Drizzle, D1)

Time columns are **unix seconds (INTEGER)**. Money is in USD as REAL. Token and lamport amounts are TEXT (decimal strings), never JS numbers.

```ts
// packages/db/src/schema.ts (sketch — implement fully with indexes)
pools(
  pool_address TEXT PK, dex_id TEXT, base_mint TEXT, quote_mint TEXT,
  quote_kind TEXT,            // 'SOL' | 'USDC' | 'RWA_STOCK' | 'OTHER'
  launchpad TEXT NULL,        // from tokenInfo.launchpad_details
  developer_address TEXT NULL,
  created_at INTEGER,         // pool_created_at
  first_seen_at INTEGER, source TEXT,  // 'forward' | 'backfill'
  in_scope INTEGER, scope_reason TEXT
)
snapshots(                    // forward-only observed state at a moment
  id INTEGER PK, pool_address TEXT, ts INTEGER,
  price_usd REAL, reserve_usd REAL, vol_h1 REAL, vol_h24 REAL, tx_h1 INTEGER,
  gt_score REAL NULL, holders INTEGER NULL, top10_pct REAL NULL,
  locked_liq_pct REAL NULL, raw_keys TEXT  // JSON array of R2 keys
)
decision_points(              // scheduled moments to predict for a pool
  pool_address TEXT, offset_h INTEGER,  // 1, 6, 24, 72
  due_at INTEGER, status TEXT,          // 'pending'|'done'|'skipped'
  PRIMARY KEY(pool_address, offset_h)
)
features(
  pool_address TEXT, t0 INTEGER, feature_version TEXT,
  json TEXT,                  // canonical JSON of the feature vector
  PRIMARY KEY(pool_address, t0, feature_version)
)
predictions(
  id TEXT PK,                 // `${batch_id}:${pool_address}`
  batch_id TEXT, pool_address TEXT, t0 INTEGER,
  model_hash TEXT, feature_version TEXT, label_version TEXT,
  p_death REAL, el_frac REAL, lgd REAL,
  price_t0 REAL, reserve_t0 REAL,
  gt_score_t0 REAL NULL,      // baseline, observed at t0 (forward only)
  record_jcs TEXT, leaf_hash TEXT
)
batches(
  batch_id TEXT PK, kind TEXT,          // 'protocol'|'commit'|'resolve'
  created_at INTEGER, n INTEGER, merkle_root TEXT,
  protocol_hash TEXT, model_hash TEXT,
  memo TEXT, tx_sig TEXT NULL, slot INTEGER NULL, block_time INTEGER NULL,
  public_url TEXT, status TEXT          // 'built'|'sent'|'confirmed'|'failed'
)
outcomes(
  prediction_id TEXT PK, label_version TEXT,
  died INTEGER, death_time INTEGER NULL, death_reason TEXT NULL, // 'price'|'reserve'|'inactive'
  end_price_ratio REAL, end_reserve_usd REAL NULL,
  resolved_at INTEGER, resolve_batch_id TEXT
)
train_rows(                   // backfill + resolved forward rows for ML
  pool_address TEXT, t0 INTEGER, feature_version TEXT, label_version TEXT,
  features_json TEXT, died INTEGER, death_time INTEGER NULL, loss_frac REAL,
  source TEXT, PRIMARY KEY(pool_address, t0, feature_version, label_version)
)
cohort_stats(cohort_key TEXT, computed_at INTEGER, json TEXT, PRIMARY KEY(cohort_key, computed_at))
metrics_snapshots(computed_at INTEGER PK, json TEXT)   // Brier, AUC, ECE, reliability bins, CIs
api_usage(day TEXT, category TEXT, calls INTEGER, errors INTEGER, PRIMARY KEY(day, category))
backfill_progress(slice_key TEXT PK, status TEXT, pools INTEGER, updated_at INTEGER)
```

### 6.6 Pipelines

#### A) Forward collector (cron `*/15 * * * *`)
1. **Discover.** Call `megafilterPools` with `networks=solana&dexes=<pumpswap>,<meteora-damm-v2>&sort=pool_created_at_desc&pool_created_hour_max=2`, pages 1..N until reaching pools already seen.
   - Insert new pools.
   - Schedule `decision_points` at +1h, +6h, +24h, +72h from `created_at`.
2. **Due decision points.** For every point due in the window `(now−15min, now]`:
   - enqueue a `PoolJob { pool, offset_h, mode:'forward' }`.
3. **Queue consumer** for a forward job:
   - a. `poolsMulti`, batched by 50 in a pre-step: price, reserve, volumes, locked liquidity → `snapshots`.
   - b. `tokenInfo` (first time per mint; cached): launchpad, developer, `gt_score` → `pools`, `snapshots`.
   - c. `poolTradesRange(last_fetched_ts, t0)` paged (unix seconds); store trades in R2/D1 and reuse them for later decision points of the same pool → feature computation (§7.3) → `features`.
   - d. `liquidityEvents` (supported DEXes only) → features.
   - e. **Scope check** (§7.1). Out of scope → `decision_points.status='skipped'` with reason.
   - f. **Predict** with the active model (`MODEL_HASH`) → row in `predictions` with `batch_id = current cycle id` (e.g. `c-2026-12-03T10:15Z`).
4. **Commit.** At the end of the cron run, after a short wait for the queue to drain (or on the next cycle for stragglers):
   - the committer seals all predictions of the cycle into a batch: JCS → leaves → Merkle root;
   - writes `public/batches/{batch_id}.jsonl` to the R2 `PUBLIC` bucket;
   - sends the Memo tx (§9);
   - updates `batches`.
   - **The label window starts at the commit's `block_time`, not at t0** (§7.2). That removes any doubt about forecasts written after the fact.

#### B) Resolver (cron hourly)
- Reserve at window end: the collector takes a `poolsMulti` observation at `e = floor_to_hour(block_time + H)` for every committed record (valid only within `[e, e+2h]`, plus a re-check in `[e+24h, e+26h]` for pools missing from the response; protocol P1 §3). The hourly resolver uses OHLCV only.
- Select predictions (per head H ∈ {24h, 72h, 7d}) whose `e ≤ now` and that have no outcome yet.
- For each: `poolOhlcv` (`timeframe=hour, aggregate=1, currency=usd, token=base, include_empty_intervals=true, before_timestamp=e`), first attempt at ≥ e+1h, retries at e+6h and e+24h; forward-fill the last close to e−1h with volume 0; plus the `poolsMulti` observations at e and e+24h. Compute the label exactly as protocol P1 §3; nothing in this rule changes after data is inspected.
- Write `outcomes`. Seal the hour's outcomes into a **resolve batch** (Merkle root of outcome records). Commit a Memo that includes the batch Brier score.
- Recompute `metrics_snapshots` (§7.7).

#### C) Backfill (Workflow `BackfillWorkflow`, triggered by `POST /admin/backfill`)
**Status: suspended (ADR 001). Megafilter drops drained pools after ~7 d, so backfilled windows are survivor-only; cost per pool is ~25–40 credits.**
**Implemented in ADR 007 (not run):** descriptive only (never training data; export, loadModel and the protocol commit refuse a model card with backfill rows); pools created 27–96 h (max 156 h) before the run and before the forward cutoff only; one OHLCV call per pool (pre-screen from candles closed by t0, labels after t0); trades only for pre-screened points, page cap keeps points up to the last fully read chunk; reserve item 5 replaced by a per-offset 6 h volume proxy gated on precision and trade-sum agreement; `status` strict L1 (dead | unresolvable) with the L1-PI view in provenance; rows in `backfill_*` tables, exported to `datasets/F1/L1-PI/`; pilot gates before any larger run. ADR 007 wins over the steps below where they differ.
- **Input:** date range (e.g. pools created 1 Sep → 20 Nov 2026), DEX list, slice size (6 h).
- **Steps (each a durable `step.do` with retries):**
  1. For each time slice: `megafilterPools` with `pool_created_hour_min/max` (relative to now) and sort by creation. Paginate until empty. Verified (ADR 001): no page cap (an empty page marks the end); dead pools are listed only while < ~7 d old.
  2. Insert pools (`source='backfill'`) and enqueue `PoolJob { mode:'backfill' }`.
  3. **Consumer (backfill mode):**
     - `tokenInfo`;
     - `poolTradesRange(created_at, created_at+72h)`;
     - `poolOhlcv` hour candles `[created_at, created_at+10d]` (1 call, ≤1000 candles);
     - `liquidityEvents`.
     - Compute features at t0 ∈ {1h, 6h, 24h, 72h}, labels over `[t0, t0+7d]`, and write `train_rows`.
- Progress lives in `backfill_progress`. The Workflow is idempotent: re-running a slice skips done pools.
- **Budget guard.** The Workflow stops when the `backfill` category allowance is exhausted.

#### D) Nightly (cron `40 3 * * *`)
- Cohort stats (Kaplan–Meier by dex × quote kind × reserve tier × offset bucket, §7.10) → `cohort_stats`.
- Metrics snapshot.
- Dataset export to R2: `datasets/{feature_version}/{label_version}/{date}.jsonl.gz` (all `train_rows` + resolved forward rows) for Python.

### 6.7 Day-1 data go/no-go checklist (Milestone M1)

The **data-scout** agent runs this with the real key and writes `docs/decisions/001-data-probe.md` with numbers.

1. Exact DEX ids for PumpSwap and Meteora DAMM v2 (`dexesList`).
2. Megafilter backfill reachability:
   - Can we enumerate pools created 30–60 days ago (`pool_created_hour_min=720&pool_created_hour_max=1440`)?
   - Does it return pools with near-zero reserve/volume (dead ones)?
   - Is there a page cap?
   - How many pools per day of creation pass the scope filter?
3. **Survivorship check.** Compare the count of pools created on a given past day returned now vs. the count we capture forward on 3 Dec. If dead pools are missing, the backfill is biased → fall back to plan B (below).
4. `trades/range` lookback:
   - Does `from = created_at` for a 45-day-old pool return trades?
   - Pages per pool for the first 72 h?
   - Are `tx_from_address` and `is_anomalous` present?
5. `poolOhlcv` hour candles for a dead pool: are there gaps? Does `include_empty_intervals` work?
6. Reserve reconstruction (§7.4) error versus observed `reserve_in_usd` on 50 live pools. Target: median abs error < 15%.
7. `liquidityEvents` coverage on PumpSwap pools (expected empty or minor for burned-LP pools).
8. Credits per backfilled pool (measured).

**Plan B** — **ACTIVE since ADR 001 (2 Dec 2026)**:
- train on forward data only, using shorter horizons that resolve in time: **24 h** and **72 h** heads plus the 7-day head as it matures;
- relabel the product "P(death within 72h / 7d)";
- the committed-forecast track record becomes the centrepiece.
- Decide at the M1 gate and record it in an ADR.

---

## 7. Risk model

### 7.1 Population (scope v1)
A prediction is in scope when **all** of these hold at t0:
- network `solana`; DEX ∈ {PumpSwap `pumpswap`, Meteora DAMM v2 `meteora-damm-v2`} (ADR 001);
- base token is the long-tail token; quote token ∈ {wSOL, USDC, tokenized stock (megafilter preset `rwa_stock`)};
- pool age at t0 ∈ [1 h, 7 d];
- activity: ≥ 20 trades in the 6 h before t0 (tunable after M1);
- reserve at t0 ≥ $25,000 (observed `reserve_in_usd`; ADR 001);
- not a major (exclude base mints on a denylist: SOL, USDC, USDT, JUP, BONK, WIF, etc. — keep the list in `core/scope.ts`).

Out-of-scope tokens get an honest UI state: "Outside model scope: {reason}". No number is shown for them.

### 7.2 Label protocol v1 (`label_version = "L1"`) — pre-registered
L1 is defined only in `docs/protocol.md` §3 (window `[s, e]`, `e = floor_to_hour(s+H)`, per head; price/liquidity/inactivity < $100 over I(H); missing-data order). This section is informative; the protocol wins on any conflict.

`docs/protocol.md` contains:
- this label;
- the scope;
- the feature list (names + definitions);
- the evaluation plan (§7.7);
- the baselines.

Its sha256 is committed on-chain as the **first** Memo (`kind=protocol`), before any forward forecast. Any later change creates `L2`/`P2` with a new commit. Never edit history.

### 7.3 Features v1 (`feature_version = "F1"`) — point-in-time only
All computed in **`packages/core/src/features.ts`**, the single source of truth for both backfill and forward. Inputs are trades with `block_timestamp ≤ t0`, candles closed before t0, static metadata known at creation, and liquidity events before t0. **Never** use a current-state field for a past t0.

| Group | Feature | Definition |
|---|---|---|
| Context | `age_h` | hours since pool creation at t0 |
| | `offset_bucket` | one-hot {1h, 6h, 24h, 72h} |
| | `dex_pumpswap`, `dex_damm_v2` | one-hot |
| | `quote_sol`, `quote_usdc`, `quote_stock` | one-hot |
| | `launchpad_*` | one-hot top launchpads (pump.fun, letsbonk, bags, other) — static at creation |
| | `hour_utc_sin/cos`, `is_weekend` | time of t0 |
| Liquidity | `reserve_t0_log` | log10 reserve USD at t0 |
| | `reserve_growth` | reserve_t0 / first observed reserve (forward: the 1 h snapshot) |
| | `lp_removed_usd_frac` | sum of `remove` liquidity events before t0 / peak reserve |
| | `lp_events_n` | count of liquidity events before t0 |
| Flow | `vol_first_1h_log`, `vol_last_1h_log`, `vol_last_6h_log` | USD volume |
| | `trades_last_1h`, `trades_last_6h` | counts |
| | `buy_sell_ratio_6h` | buy USD / sell USD (smoothed) |
| | `net_flow_6h_frac` | (buys − sells) / reserve_t0 |
| | `anomalous_frac` | share of trades flagged `is_anomalous` |
| Participants | `uniq_traders_first_1h`, `uniq_traders_6h` | distinct `tx_from_address` |
| | `top5_buyer_share` | top-5 buyer addresses' share of buy USD since creation |
| | `new_buyer_rate_6h` | first-time buyers per hour, last 6 h |
| Developer | `dev_sold_frac` | dev-address sell volume / dev buy volume (0 if no dev buys) |
| | `dev_sells_n` | count of dev sells before t0 |
| | `dev_first_sell_h` | hours from creation to first dev sell (cap 72; −1 if none) |
| Price path | `ret_since_open` | price_t0 / first price − 1 |
| | `max_drawdown` | max peak-to-trough so far |
| | `vol_realized_1h` | stdev of 1-min log returns over last hour (from trades) |
| | `minutes_since_last_trade` | at t0 |

Rules:
- Numeric only. Categorical → one-hot. No categorical splits in LightGBM (keeps the TS evaluator simple).
- Missing values: explicit `NaN` → LightGBM's missing handling. Document per feature.
- Feature vectors are serialized as canonical JSON (JCS, §9.1) and hashed into prediction records.

### 7.4 Reserve reconstruction (backfill)
Not used in v1. ADR 001 measured a median abs error of 83% for a trade-flow reconstruction on 25 live PumpSwap pools, and PumpSwap has no initial `add` liquidity event, so the constant-product method has no starting `k`. Reserves are observed forward only; `reserve_reconstructed` is always false.

### 7.5 Training (`ml/`, Python, offline)
- **Data:** `datasets/F1/L1/*.jsonl.gz` from R2. Download with `wrangler r2 object get` or the S3 API with R2 credentials kept in local `.env` only.
- **Split:** protocol P1 §6 (folds by `pool_created_at` with T_a < T_cut ≤ T_end; train rows `e ≤ T_a`, calibration rows `e ≤ T_cut`, validation pools created ≥ T_cut).
- **Models:**
  1. **Baseline A:** base rate per (head × DEX × offset_bucket), fallbacks per P1 §6.
  2. **Baseline B:** logistic regression (standardized features, L2), isotonic-calibrated.
  3. **Main:** LightGBM binary, monotone constraints where sensible (e.g. `dev_sold_frac` ↑ → risk ↑), early stopping on a pool-grouped, time-ordered inner hold-out from the training fold only (never the validation fold; protocol P1 §5), ≤ 400 trees, ≤ 31 leaves, then **isotonic calibration** on a held-out calibration fold.
- **Forward-only baseline C:** GT Score observed at t0 → isotonic map to probability, fitted on records with s in the first 7 days after the first commit. Report it once enough rows resolve.
- **Outputs:**
  - `model.json` (§7.6);
  - `golden.json` — 200 feature vectors with expected raw and calibrated outputs;
  - `report.json` with metrics, reliability bins and bootstrap CIs;
  - `model-card.md`.
- **Freeze rule:** M0 = frozen baseline A (protocol P1 §5). Upgrades go to `M1`, `M2`… Each is a new `MODEL_HASH`, announced in the next commit Memo. The track record is reported **per model hash**.

### 7.6 Model artifact format and TS inference
One `model.json` carries all three heads (the engine loads one model per `MODEL_HASH` and predicts every head).
Kinds: `rates` (baseline A only, e.g. M0), `lightgbm` (Main) and `logistic` (baseline B shipped as the main model,
P1 §9). Trained kinds (`lightgbm`, `logistic`):
```json
{
  "format": "rug-actuary-model/v1",
  "model_hash": "<sha256 of RFC 8785 canonical JSON without this field>",
  "model_id": "M1",
  "kind": "lightgbm",
  "feature_version": "F1", "label_version": "L1",
  "features": ["age_h", "...all 39 F1 names in F1 order"],
  "heads": {
    "24":  { "kind": "lightgbm", "lightgbm": { "...": "trimmed Booster.dump_model()" },
             "calibration": { "kind": "isotonic", "x": [0.01, "..."], "y": [0.0, "..."] } },
    "72":  { "...": "same" },
    "168": { "kind": "baseline_a" }
  },
  "baseline_a": { "rates": { "24": { "p": 0.31, "n": 812 }, "24|pumpswap|1": { "p": 0.4, "n": 120 } } },
  "baseline_b": { "heads": { "24": { "logistic": { "median": [], "mean": [], "scale": [], "coef": [],
                                                    "missing": [], "missing_coef": [], "intercept": 0 },
                                     "calibration": { "kind": "isotonic", "x": [], "y": [] } } } },
  "splits": { "T_a": 0, "T_cut": 0, "T_end": 0 },
  "lgd": { "by_cohort": { "pumpswap|SOL": 0.94 }, "default": 0.93 },
  "lgd_p90": { "by_cohort": { "pumpswap|SOL": 1.0 }, "default": 1.0 },
  "loss_head": 72,
  "survivor_loss": { "by_cohort": {}, "default": 0.12 },
  "trained_at": "...",
  "card": { "...": "data hash, fold counts per head, monotone constraints + rationale, hyper-parameters, seeds, library versions" }
}
```
- The LightGBM dump is trimmed to what inference needs: `version`, `objective` (`binary sigmoid:1`),
  `num_tree_per_iteration` (1), `max_feature_idx`, `feature_names`, `monotone_constraints` and per tree
  `tree_index`, `num_leaves`, `shrinkage`, `tree_structure` (splits: `split_feature`, `threshold`, `decision_type`
  `<=`, `default_left`, `missing_type`, `left_child`, `right_child`; leaves: `leaf_value`).
- `lgd_p90` (trained kinds only) feeds Tail(S) (§7.8); `rugml losses` estimates `lgd`, `lgd_p90` and
  `survivor_loss` on the train fold, with `delisted` deaths as total loss (ADR 004). `loss_head` (required for
  trained kinds, optional = 24 for rates) is the head whose rows gave the losses; EL uses that head's p (rule S1).
- A head with no resolved train rows copies the next shorter head's baseline A table (`card.placeholder_heads`,
  ADR 004).
- A head that cannot be trained yet (e.g. 7 d before 15 Dec) is `{ "kind": "baseline_a" }`: its p is baseline A
  and it has no baseline B. A `logistic` model's heads are `{ "kind": "logistic", "logistic", "calibration" }`;
  its p_b is its own p, so it has no `baseline_b`.
- Baseline B: NaN → `median[j]` plus an indicator for each feature index in `missing`; `z = intercept +
  Σ coef[j]·(v[j] − mean[j])/scale[j] + Σ missing_coef[k]·isnan(x[missing[k]])`; sigmoid; isotonic.
- `packages/core/src/model.ts`:
  - evaluates LightGBM trees: numerical `<=` splits, `default_left`, `missing_type` ∈ {None, NaN, Zero} (NaN
    is read as 0 unless `missing_type` is NaN; Zero means |x| ≤ 1e-35f);
  - sums leaf values in tree order, applies the sigmoid, then isotonic interpolation (linear between knots,
    clipped to the end knots);
  - also supports the `logistic` kind;
  - `loadModel` checks the hash, F1 names and order, `T_a < T_cut ≤ T_end`, ≤ 400 trees, ≤ 31 leaves, knots and
    parameter lengths.
- `golden.json` (`rug-actuary-golden/v1`): 200 vectors (edge cases with NaN, zeros and values exactly at split
  thresholds, plus sampled rows), each with `features` (null = NaN), `dex`, `offset_h` and per head the Main and
  baseline B `{raw, p_raw, p_cal}` and the record values `p`, `p_a`, `p_b`.
- **Parity test:** `core` must reproduce `golden.json` within `1e-9` (raw) and `1e-12` (calibrated). This test blocks
  merge. The committed fixture (`packages/core/fixtures/`, built from synthetic data by
  `ml/scripts/parity-fixture.sh`) runs without Python; `packages/core/fixtures/jcs-vectors.json` proves the Python
  JCS (`ml/src/rugml/jcs.py`) matches core.

### 7.7 Evaluation (pre-registered in `docs/protocol.md`)
- **Metrics:** Brier score, log loss, ROC-AUC, **ECE** (10 equal-mass bins), reliability diagram with 95% bootstrap CIs (1,000 resamples, grouped by pool).
- **Comparisons:** vs Baseline A (base rate), B (logistic), C (GT Score → probability, forward only).
- **Reported separately:**
  - out-of-sample validation on resolved forward rows;
  - forward committed batches (the real track record), per model hash.
- **Honesty rule:** if the main model does not beat baseline A in the confirmatory test (P1 §7), the UI and README say so, and we ship the best-calibrated model. Never hide a worse result.

### 7.8 Sizing math (`packages/core/src/sizing.ts`)
Given:
- `p` — calibrated P(death);
- `LGD` — cohort loss given death;
- `Ls` — cohort mean loss of survivors (floored at 0);
- `LGD_p90` — cohort 90th percentile of loss given death;
- `slip_in(S)`, `slip_out(S)` — entry/exit slippage fractions at reserve_t0 for size S in USD (§7.9);
- `slip_out_dead(S)` — exit slippage at the collapse threshold (reserve_t0 × 0.15);
- `T` — max loss if it dies (USD), the primary input;
- `B` — average loss the user is ok with (USD), optional (not set by default).

```
Ls⁺     = max(Ls, 0)
H(S)    = S · (1 − slip_in(S))                // value held after entry slippage
EL(S)   = S · [ slip_in(S) + (1 − slip_in(S)) · (
                p     · ( LGD + (1−LGD)·slip_out_dead(H·(1−LGD)) )
              + (1−p) · ( Ls⁺ + (1−Ls⁺)·slip_out(H·(1−Ls⁺)) ) ) ]
Tail(S) = S · [ slip_in(S) + (1 − slip_in(S)) · ( LGD_p90 + (1−LGD_p90)·slip_out_dead(H·(1−LGD_p90)) ) ]   // "if it dies", shown next to EL
S*      = max S such that S ≤ T, Tail(S) ≤ T and (B not set or EL(S) ≤ B)   // on [0, S_cap]  (ADR 005 rev. 2)
S_cap   = min( 2% of reserve_t0 , $25,000 )  // never suggest moving the pool
```
- EL is an expectation over the two outcomes (ADR 005): entry slippage is always paid; the exit sells what is left of
  the position, at the collapse threshold (reserve_t0 × 0.15) if it dies and at reserve_t0 if it survives.
- `S* = 0` when even `S_min = $1` breaks a limit; otherwise `S* ≥ S_min`, rounded down to cents. The result names the
  limit that binds (`tail`, `el` or `cap`).
- `S ≤ T` is a hard limit (a position loses at most itself), so with only T set `S* = min(T, S_cap)` for any p: the
  odds show in `EL(S*)` and the hero, not in the size. The UI says so next to the numbers. Tail(S*) is labelled
  "in a bad death (90th pct)".
- Live drift (ADR 008): no buy when the live route prices the token at ≤ 0.5 × price_t0 (422 `market_moved`).
- Staleness (ADR 008): sizing whose `now − t0 > 6 h` (`MAX_ESTIMATE_AGE_S`) is marked `stale` and no buy is built.
- Loss ordering is enforced (ADR 005): EL uses `LGD_eff = max(LGD, Ls⁺)`, Tail uses `LGD_p90_eff = max(LGD_p90, LGD_eff)`; the result carries `lossesAdjusted` when either was raised. So EL is non-decreasing in p and Tail ≥ EL for any cohort values.
- The UI sizes only through `sizeFromPrediction(prediction, market)`, which always returns `EL(S*)` and `Tail(S*)` together. It returns null when the model has no `LGD_p90` (M0 rates models): the UI shows *"Sizing available with the first trained model"* and never borrows a p90 from another source.
- UI shows **both** `EL(S*)` and `Tail(S*)`. Copy example: *"expected loss $23.16 · in a bad death (90th pct) you lose ≈ $48.51"*.
- Unit tests: Tail(S*) ≤ T; EL(S*) ≤ B when set; S* ≤ S_cap; S* non-decreasing in T, B and reserve, non-increasing in
  p (and independent of p when B is not set); S*(T, B) ≤ S* with either limit alone; Tail ≥ EL; property tests with
  fast-check.

### 7.9 Slippage (`packages/core/src/slippage.ts`)
- Constant-product approximation with pool fee `f` (from `pool_fee_percentage`; when null, the declared DEX default — PumpSwap 0.25%, Meteora DAMM v2 1% — flagged `feeAssumed`), reserve split half/half between the two sides:
  - buy S USD → `impact = S / (y_usd + S)`;
  - sell → symmetric on the base side.
  - The curve covers S ∈ {50, 100, 250, 500, 1k, 2.5k, 5k, 10k}.
- **Live confirmation:** for the chosen S*, the web Worker calls Jupiter `/swap/v2/build` (it needs `taker`; use the connected wallet, or skip if none). Show `priceImpactPct` next to our estimate. Never block on Jupiter (1 RPS free key).

### 7.10 Cohorts & survival curves (`packages/core/src/cohorts.ts`)
- Kaplan–Meier estimator on `(duration = death_time − s, event = died)`; alive rows censored at `min(e − s, 7 d)`. One row per (pool, offset): the longest resolved head. Reserve and delisted deaths are dated at `e` (protocol P1 §3), so the curve steps at head lengths. Greenwood variance, log-log 95% CIs.
- Cohort keys: `dex × quote_kind × reserve_tier{25–100k, 100k+} × offset_bucket` (reserve < $25k is out of scope). A curve is shown only for n ≥ 30.
- Computed nightly; served from `cohort_stats`.

---

## 8. Explanations ("what drives this number")
No TreeSHAP in TS for v1. Instead:
- For each feature, compute the token's percentile within **survivors** and within **dead** rows of its cohort (precomputed quantile tables in `cohort_stats`).
- Show the top 4 features where the token sits closest to the dead distribution. Plain-language templates: *"Developer has sold 64% of what they bought (dead tokens: median 55%, survivors: 3%)"*.
- Label it clearly: "Comparison with past tokens — not a causal explanation."

---

## 9. On-chain commitments (`packages/solana`, `apps/engine/src/committer`)

### 9.1 Canonical records and hashing
- **Canonical JSON:** RFC 8785 JCS (implement in `core/jcs.ts` or use a vetted small lib), UTF-8. Floats are rounded to 6 decimals **before** serialization, except USD token prices (`price_t0`, `end_price`), which are rounded to 6 significant digits (long-tail prices are often < 1e-6 USD; 6 decimals would make `price_ref` 0). Implemented in `core/records.ts`.
- **Prediction record (leaf payload):**
```json
{"v":1,"kind":"prediction","batch":"c-2026-12-03T10:15Z","pool":"<addr>","mint":"<mint>",
 "dex":"pumpswap","quote":"SOL","t0":1796292900,"offset_h":6,
 "model":"<model_hash>","fv":"F1","lv":"L1","features_sha256":"<hex>",
 "h":168,"p_death":0.741000,"p_a":0.690000,"p_b":0.702000,"gt_score_t0":41.2,
 "lgd":0.940000,"el_frac":0.712000,"price_t0":0.000123,"reserve_t0":31450.12}
```
- One record per head (`h` ∈ {24, 72, 168}); prediction id `${batch}:${pool}:${h}`; `p_death` clipped to [0.001, 0.999] (protocol P1 §2). Outcome records and resolve batches carry `h` too.
- **Outcome record:** `{ "v":1, "kind":"outcome", "prediction_id", "h", "status":"dead|alive|unresolvable", "reason", "died", "death_time", "death_reason", "end_price", "end_price_ratio", "end_reserve_usd", "tail_volume_usd", "reserve_observed_at" }`.
- **Merkle tree:**
  - leaf = `sha256(0x00 ‖ jcs_bytes)`; node = `sha256(0x01 ‖ left ‖ right)`;
  - leaves are ordered by prediction id `${batch}:${pool}:${h}` ascending (byte order of UTF-8; outcomes by `prediction_id`); an odd count duplicates the last node.
  - Inclusion proofs are served at `/api/batches/:id/proof/:pool/:h`.

### 9.2 Memo formats (UTF-8, ≤ 500 bytes)
```
RA1|protocol|<protocol_sha256>|<model_hash>
RA1|commit|<batch_id>|<merkle_root>|n=<count>|m=<model_hash_12>|p=<protocol_sha256_12>
RA1|resolve|<resolve_batch_id>|<outcomes_root>|n=<count>|brier=<x.xxxx>|for=<commit_batch_ids_hash_12>
RA1|model|<model_hash>|<prev_model_hash_12>
RA1|confirmatory|<sha256 of JCS(confirmatory result)>|at=<analysis_at>
```
- `confirmatory`: committed once, by hand, after the protocol P1 §7 result is stored (ADR 003).
- `for=`: first 12 hex chars of sha256 of the JCS array of the distinct commit batch ids referenced by the outcomes, sorted in UTF-8 byte order (`core/batch.ts` `commitBatchesHash`).
- `brier=`: mean (p_death − y)² over the batch's `dead`/`alive` outcomes (unresolvable excluded), 4 decimals; `NaN` if none is resolved.

### 9.3 Committer
- Keypair from `COMMITTER_SECRET_KEY` via Kit (`createKeyPairSignerFromBytes`).
- Transaction: v0 message; compute budget (limit ~20k CU, price from Helius `getPriorityFeeEstimate` "Medium"); one Memo instruction (`@solana-program/memo`).
  - The CU limit is max(20k, 1.2 × simulated units), capped at 60k; the price is clamped to [1k, 500k] micro-lamports/CU (floor if the estimate fails). Every tx is simulated before signing.
- Send through Helius, confirm `confirmed`, then store `tx_sig`, `slot`, `block_time`.
- Idempotency: `batches.status` (`built → sent → confirmed | failed`) guards re-sends. Before re-sending a `sent` batch, check `getSignatureStatuses`; re-send only once the blockhash has expired: block height is read first, then the status; an unknown signature counts as expired only when that height is > `batches.last_valid_block_height` + 32 (lagging-node margin).
- Batch membership is frozen at `built`. Predictions move `pending → batched → committed | skipped`.
- Protocol P1 §2 (`s − t0 ≤ 3600`): records with `now > t0 + 3600 − 300 s` are `skipped: commit_late` before the root is built; a built batch that can no longer be (re-)sent by that deadline is `failed` and its records are `skipped: commit_late`. A record that arrives after its cycle's batch was built is `skipped: batch_sealed` (the predictor should use the next cycle id).
- Batch files are written to R2 `PUBLIC` **before** the Memo is sent. URL: `${PUBLIC_BASE_URL}/public/batches/<id>.jsonl`. After confirmation a manifest `public/batches/<id>.tx.json` (tx_sig, slot, block_time, memo, committer) is written; the verifier uses it only to locate the signature.
- Admin: `POST /admin/commit/protocol {protocol_sha256, model_hash, dry_run?}` sends `RA1|protocol|…` once (idempotent per protocol hash); `POST /admin/commit/run` runs one committer pass. The collect cron runs the committer when `MODE=live` and the committer secrets are set. A real protocol send needs `PROTOCOL_HASH` and `MODEL_HASH` configured and equal to the body (503 otherwise). Admin requires `ADMIN_TOKEN` ≥ 32 chars; bodies are limited to 4 KB.
- Ordering under concurrency: the `built` row is inserted first (primary key = lock); only the winner writes the JSONL, and it is re-written from the frozen members before every send and after confirmation.
- Isolation: each batch in a committer run is wrapped; an error is logged (redacted) and the run continues. `batches.failures` counts consecutive errors; a never-sent batch with 3 consecutive invariant violations is `failed` and its records are `skipped: commit_error`. Malformed prediction rows are `skipped: invalid_record`.
- Funding alert: `/status` turns red below 0.01 SOL; the committer logs `committer.low_balance` before each send below that.
- Cost: ~100 commits/day × ~10k lamports ≈ 0.001 SOL/day.

### 9.4 Verifier (`tools/verifier`)
```
pnpm verify batch <batch_id>      # fetch JSONL + tx, recompute root, check memo, check `t0 ≤ block_time ≤ t0 + 3600` for every record
pnpm verify proof <batch_id> <pool> <h>
pnpm verify outcomes <resolve_batch_id>   # recompute outcomes root + Brier
pnpm verify all --since 2026-12-03 --committer <address>
```
Global options: `--rpc <url>` (default public mainnet), `--base-url <PUBLIC_BASE_URL>`, `--committer <address>` (checks the fee payer); `--sig` overrides the manifest; `outcomes --deep` also verifies every referenced commit batch; `--protocol-sig` checks each commit's `p=` against an on-chain protocol memo (`all` does this with the protocol memos it finds). `all` verifies only transactions paid by `--committer`; memo txs paid by anyone else are counted as ignored, unreadable ones are listed, neither fails the run. Without `--committer` the fee-payer check is reported as skipped. Downloads are capped at 50 MB. Exit code 0 = verified, 1 = a check failed, 2 = error.
Output is human-readable and also JSON (`--json`). The README shows a one-liner and sample output.

---

## 10. Solana Actions (Blink) & in-app buy

### 10.1 Endpoints (web Worker, Hono)
- `GET /actions.json` → `{ "rules": [ { "pathPattern": "/t/*", "apiPath": "/api/actions/size/*" } ] }`. CORS `*`.
- `OPTIONS /api/actions/*` → CORS headers:
  - `Access-Control-Allow-Origin: *`
  - `Access-Control-Allow-Methods: GET,POST,PUT,OPTIONS`
  - `Access-Control-Allow-Headers: Content-Type, Authorization, Content-Encoding, Accept-Encoding`
- `GET /api/actions/size/:mint` → action metadata:
  - `icon`: `${PUBLIC_BASE_URL}/og/t/:mint.png` (PNG);
  - `title`: `"Rug Actuary · $SYMBOL"`;
  - `description`: `"P(dead at hour 72) 44% · max size for $50 max loss if it dies: $50.00 · expected loss $23.16 · in a bad death (90th pct) ≈ $48.51. Rug Actuary estimate, not financial advice."`;
  - `label`: `"Buy capped"`;
  - `links.actions`: buttons "$10 / $25 / $50 max loss if it dies · ape $X (capped)", plus a parameterized action with `budget` (T, required) and `avg_loss` (B, optional), `href: /api/actions/size/:mint?budget={budget}&avg_loss={avg_loss}`. `budget` keeps its name for old links and means T (ADR 005 rev. 2);
  - `disabled: true` with an explanatory `error` when the token is out of scope or `p_death ≥ 0.95`.
- `POST /api/actions/size/:mint?budget=…[&avg_loss=…]` with body `{ account }`:
  1. Validate `account` (base58, 32 bytes), `budget` = T and optional `avg_loss` = B (1–1,000 USD each); refuse when `now − t0 > 6 h`.
  2. Get the latest risk report (cache ≤ 5 min) → `S*` in USD → lamports via `simplePriceSol`.
  3. Jupiter `GET /swap/v2/build?inputMint=So111…112&outputMint=<mint>&amount=<lamports>&taker=<account>&slippageBps=<300 or "rtse">`.
  4. Assemble a v0 tx with Kit:
     - compute budget (limit + Jupiter's price ix);
     - `setupInstructions`, `swapInstruction`, `cleanupInstruction`, `otherInstructions`;
     - our **Memo** `RA1|buy|<mint>|p=<p>|cap=<S*>|b=<latest_batch_id>`;
     - lookup tables resolved from `addressesByLookupTableAddress`;
     - blockhash from `blockhashWithMetadata` (or fresh from Helius).
     - The fee payer is `account`. Leave the tx unsigned.
  5. Respond `{ type:"transaction", transaction:<base64>, message:"capped at $50.00 for $50 max loss if it dies. expected loss $23.16, in a bad death (90th pct) ≈ $48.51. …" }`.
- The amount is always `min(requested, S*)`. The server never builds a tx above S*.
- **Register** the Action with the Dialect registry at M5. Test on `dial.to` immediately.
- Implementation decisions (ADR 008): one S* for page, Blink and buy (loss-head p, same `sizeFromPrediction` inputs); SOL price from Jupiter Price v3 (the web Worker has no CoinGecko key); no S* (M0, out of scope, p ≥ 0.95) → action disabled and POST 422; Jupiter output validated before assembly; icon `/blink-icon.png` until `/og/t/:mint.png` ships.

### 10.2 In-app buy
- Same POST builder via `/api/buy/build` (returns base64).
- The wallet (`@solana/kit-plugin-wallet`) signs and sends through **`/api/rpc`**.
- **`/api/rpc` proxy:**
  - forwards to Helius with a method allowlist: `getLatestBlockhash`, `sendTransaction`, `getSignatureStatuses`, `getBalance`, `getAccountInfo`, `getMultipleAccounts`, `simulateTransaction`;
  - per-IP rate limit;
  - request body ≤ 64 KB;
  - the API key is never exposed.

### 10.3 Wallet view
- `POST /api/wallet` with `{"address": "<wallet>"}`:
  - `walletBalances` (Solana, one call per 100 holdings) → each holding's mint is matched to the pools we discovered ourselves (D1 `pools.base_mint`); matched ones get the token report, others are listed as not tracked (no per-mint pool lookup: we only have forecasts for our own pools);
  - out-of-scope ones get a reason.
  - Response: holdings sorted by expected $ loss over 7 days, with totals: *"Expected 7-day loss across your long-tail holdings: $412 (if all in-scope tokens die: $1,930)"*.
- No signing needed. Address-only connect is fine. Never store wallet addresses beyond 24 h of cache.
- Privacy (security review 4 Dec): the page is `/wallet#<address>` (fragment: not sent to the server or analytics) and the API is a POST with the address in the body (not in request logs). Abuse: 10/min per IP (IPv6 per /64), gate `ui` category capped at 2,000 credits/day and 10 % of the RPM, top 25 tracked holdings scored per lookup.

---

## 11. Frontend

### 11.1 Information architecture

| Route | Purpose | Key components |
|---|---|---|
| `/` | Landing + live proof | Hero with search ("Paste a Solana token address"); **Track record strip**: committed batches count, resolved forecasts, Brier vs base rate & GT Score, reliability mini-chart, latest commit tx link; "How it works" in 3 steps; cohort teaser |
| `/t/:mint` | Token risk report (the core screen) | Risk hero (P(death 7d) + cohort), Sizing calculator (budget slider → S*, EL, Tail), Exit-slippage curve, Drivers (§8), Cohort survival curve with this token's cohort highlighted, Data X-ray, "Buy capped" + "Share Blink", commitment receipt (if the token was in a committed batch) |
| `/wallet` (`/wallet#<address>`) | Wallet risk | Connect (Wallet Standard) or paste address; table sorted by expected $ loss; totals; out-of-scope list |
| `/track-record` | Proof | Batches table (commit/resolve, tx links, n, Brier), reliability diagram with CIs, Brier/AUC/ECE over time per model hash, baselines, "Verify yourself" (CLI one-liner + in-browser verify for a chosen batch) |
| `/cohorts` | Shareable analytics | Kaplan–Meier curves by launchpad, quote kind, liquidity tier; LGD table; "the median token in this cohort is dead by day N" |
| `/method` | Methodology | Label, scope, features, evaluation, limitations, attribution, protocol hash + commit tx |
| `/status` | Ops | Mode, model hash, last collector run, queue lag, credits used/remaining per category, committer balance, last errors |

### 11.2 Design direction — "actuarial terminal"
- **Mood:** calm, precise, trustworthy. Closer to an insurance quote or a Bloomberg panel than a degen dashboard. No neon, no gradients-for-the-sake-of-it, no emoji in UI.
- **Theme:** dark by default, light mode supported (`prefers-color-scheme` + toggle).
- **Typography:**
  - Geist Sans for UI; Geist Mono for all numbers, addresses and code;
  - `font-variant-numeric: tabular-nums` everywhere numbers align;
  - scale: 12 / 14 / 16 / 20 / 28 / 44 / 64. The risk hero number is 64 px mono.
- **Spacing:** 4 px grid; cards 16–24 px padding; max content width 1200 px.
- **Color tokens** (CSS variables, Tailwind v4 `@theme`). Dark values are listed; light mode derives from them.
  - `--bg #0B0D10`, `--surface #12151A`, `--surface-2 #171B22`, `--border #232A33`, `--text #E8ECF1`, `--muted #8B95A3`, `--accent #5EEAD4` (actuary teal, interactive only).
  - Risk scale, colorblind-safe, **never color alone** — always paired with a number and a label:
    - `--risk-low #4C9AFF` (survives);
    - `--risk-mid #F5B841` (uncertain);
    - `--risk-high #F0506E` (likely dies).
  - Interpolate in OKLCH for continuous values.
  - Validate contrast (WCAG AA) for every text/background pair; use the `dataviz` skill palette validator.
- **Motion:** Motion library; 150–250 ms ease-out for state changes; count-up on the hero number (respect `prefers-reduced-motion`); no infinite animations.
- **Components:** shadcn/ui primitives — Button, Card, Tabs, Tooltip, Popover, Dialog, Sheet, Slider, Input, Badge, Table, Skeleton, Sonner toasts, Command (search).
  - Custom: `RiskHero`, `SizingCalculator`, `SlippageCurve`, `ReliabilityDiagram`, `SurvivalCurve`, `DriverList`, `DataXray`, `CommitReceipt`, `TrackRecordStrip`, `AddressChip`, `Attribution`.
- **Charts** (Recharts via shadcn chart wrappers, custom SVG where Recharts is clumsy):
  - Reliability diagram: diagonal reference, binned points with CI whiskers, count histogram below, Brier in the corner.
  - Survival: step lines with CI bands; the selected cohort highlighted, others muted.
  - Slippage: area, x = size (log), y = % lost; a marker at S*.
  - Rules: no 3D, no pie charts, no dual axes. Direct labels over legends. Axis titles with units. Every chart has a one-sentence takeaway above it.
- **Numbers & copy:**
  - Hero probability as an integer %. Tables use 1 decimal. Never show more precision than calibration supports.
  - USD: `$1,234`, and `$12.3k` above 10k.
  - Addresses: `Ab12…xY9z` with copy button and Solscan link.
  - Always show the horizon as an end state: "dead at hour 72" / "dead at day 7" (label L1 is the state at the window end, not "ever dead within 7 days"; protocol P1 §1).
  - Every 7-day number carries: "Not yet validated out of sample; the 7-day head is checked only by the committed track record (protocol P1 §1)."
  - Our numbers carry the "Rug Actuary estimate" label. A persistent footer says "Not financial advice."
  - Plain language for newcomers; the technical detail lives in the Data X-ray and `/method`.
- **Data X-ray:**
  - A global toggle (top-right) plus a per-number ⓘ popover listing source endpoint(s), params (without key), `fetched_at`, cache status and R2 raw key.
  - For our estimates: model hash, feature values, commit batch.
  - This is how judges *see* "CoinGecko data at work".
- **Empty / loading / error states:**
  - skeletons that match final layout; no layout shift (CLS < 0.05);
  - error copy says what happened and what to do;
  - replay-mode banner with timestamp.
- **Responsive:** mobile-first; the token page works at 375 px (sizing calculator stacks; charts become simplified sparkline variants).

### 11.3 Shareability
- OG images via Satori + resvg-wasm in the Worker (e.g. `workers-og` **[VERIFY]**). 1200×630:
  - `/og/t/:mint.png` — symbol, P(death 7d) big, cohort, S* for $50, "committed on Solana" badge, attribution.
  - `/og/home.png` — track-record summary.
  - Cache 10 min.
- `/t/:mint` HTML: the Worker injects `<title>`, `og:*` and `twitter:card=summary_large_image` through `HTMLRewriter` into the SPA `index.html`.
- "Share" button: copy link / post to X with prefilled text + Blink URL.

### 11.4 Frontend engineering rules
- TanStack Router: file-based routes, typed search params (Zod), route-level code splitting, loaders that prefetch TanStack Query data.
- TanStack Query: `staleTime` per resource (risk report 60 s; track record 5 min); retries off for 4xx.
- All API responses validated with Zod schemas shared from `packages/core/src/api-types.ts`.
- No `any`. No `useEffect` for data fetching. No global state lib unless needed (a tiny Zustand store for UI prefs only).
- **Accessibility:** semantic HTML, focus rings, keyboard-complete flows, `aria-live` for async results, labels on all inputs, charts with text summaries.
- **Performance budget:** initial JS ≤ 180 KB gz; LCP ≤ 2.0 s on 4G; Lighthouse ≥ 95 (perf, a11y, best practices, SEO) on `/` and `/t/:mint`. Charts are lazy-loaded.

---

## 12. Public API contract (web Worker)

All JSON. Errors use `{ error: { code, message } }` with proper HTTP codes. Every response carries `x-rug-actuary-mode` and `x-model-hash` headers.

| Method & path | Response (abridged) | Cache |
|---|---|---|
| `GET /api/token/:mint` | `RiskReport { mint, symbol, pool, scope:{in,reason}, p_death, horizon_days:7, cohort, lgd, survivor_loss, sizing:{budgets:[{B,S,EL,Tail}]}, slippage:[{S,pct}], drivers:[…], features:{…}, commit?:{batch_id,tx_sig,proof_url}, sources:[DataSource], generated_at }` | 60 s edge, 5 min stale-while-revalidate |
| `GET /api/token/:mint/size?max_loss=&avg_loss=` | `SizingView { tail_limit_usd, el_limit_usd, binding, s_star, el_at_s_star, tail_at_s_star, stale, … }` (`budget=` is read as `max_loss`) | 30 s |
| `POST /api/wallet` `{address}` | `WalletResponse` (core/wallet.ts): rows ranked by expected $ loss with the if-it-dies loss, totals; address in the body only (never in a URL) | 60 s, private + edge cache keyed by sha256(address) |
| `GET /api/track-record` | `TrackRecord { protocol, latest_commit, totals, snapshots:{nightly_at, hourly_at, metrics_from}, confirmatory:{analysis_at, head, result, verdict}, frozen_at, heads:[{h, label, caveat, pooled, by_model:[cell]}], validation:[per head × hash], scope_unknown, out_of_scope, verify }`; a cell = live counts (due, committed, skipped by reason, resolved, dead, alive, unresolvable, delisted, overdue, invalid, pools) + `sample` + `incomplete` + `metrics` (estimates from the latest nightly `metrics_snapshots` row, null unless the protocol P1 §7 minimum sample is met); `empty:true` before the first commit | 5 min (+ edge cache 300 s) |
| `GET /api/batches?kind=&limit=&cursor=` | `{ batches:[BatchSummary], next_cursor }` (confirmed only, newest first) | 60 s |
| `GET /api/batches/:id` | batch meta + memo + `public_url` + `manifest_url` + tx (`explorer_url`, null in fixtures mode) + `verify_command` | 1 h |
| `GET /api/batches/:id/proof/:pool/:h` | `{ id, leaf, record, proof:[…], root }`, recomputed from the public JSONL (commit batches) | immutable |
| `GET /api/batches/:id/proof/:pool` | `{ proofs:[…] }` for every head of the pool | immutable |
| `GET /api/predictions?pool=` | committed predictions of a pool with tx and proof links | 60 s |
| `GET /api/models/:hash` | `model.json` (verified against its hash) + `card` | immutable |
| `GET /api/cohorts` | KM curves + LGD tables | 1 h |
| `GET /api/status` | ops info (no secrets); gate usage from the latest `gate_usage_snapshots` row the engine writes on each collect tick, with `as_of` | no-store |
| `POST /api/buy/build` | `{ transaction }` | no-store |
| `POST /api/rpc` | JSON-RPC passthrough (allowlist) | no-store |
| `GET /actions.json`, `GET/POST /api/actions/size/:mint` | Solana Actions spec | GET 60 s |
| `GET /og/*.png` | image | 10 min |
| `GET /public/batches/:id.jsonl`, `GET /public/batches/:id.tx.json` | R2 `PUBLIC` passthrough for **confirmed** commit/resolve batches only (404 otherwise), CORS `*` | immutable (+ edge cache) |

Schemas live in `packages/core/src/api-types.ts`. That includes the single `metrics_snapshots.json` format, `MetricsSnapshot`, which is built by core `buildMetricsSnapshot` (`evaluation.ts`). The resolver writes it after validating it, and `/api/track-record` reads it. The API publishes a cell's metrics (`PublishedMetrics`: estimates with nightly pool-bootstrap CIs, per-bin reliability CIs, unresolvable bounds, delisted-as-alive Brier, baseline A) only when both the live D1 counts and the snapshot cell meet the protocol P1 §7 minimum sample. Below the minimum it shows only n and events with "insufficient sample", with no Brier and no bounds. Baseline A appears only when its paired rows meet the minimum. Two things are derived from D1 rather than the snapshot: the scope-unknown and out-of-scope counts (`decision_points`). Only outcomes in confirmed resolve batches count. Baseline A comparisons exclude rates (M0) models and list the hashes they include. ECE is a point estimate only, and the UTC-day bootstrap is a published sensitivity check. The one confirmatory test is stored by the engine in the append-only `confirmatory_results` table (migration 0006) and published separately, with its §9 verdict sentence. Out-of-sample validation comes from reports in R2 `public/validation/` that must match the git-committed ledger bundled into the Worker. On 15 Dec the stored confirmatory result is committed on-chain as `RA1|confirmatory|<sha256(JCS(result))>|at=<analysis_at>`, triggered by `POST /admin/commit/confirmatory` (engine; dry run by default). ADR 003 records all of these. Only confirmed batches are public. In `MODE=replay`, `frozen_at` (the latest commit time) drives a banner.

**Bindings.** The web Worker has `DB`, `PUBLIC`, `API_LIMITER` and vars. It has no `RAW` and no `CG_GATE`: gate usage reaches `/api/status` through D1.

**Caching.** In live mode `caches.default` holds `/api/track-record` (300 s) and confirmed public files. Error responses and `MODE=fixtures` are never cached.

**Headers.** `apps/web/public/_headers` sets a strict CSP on pages and assets: `default-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'`. It also sets `X-Content-Type-Options` and `Referrer-Policy`. The theme script is an external file (`/theme-init.js`). The client runs Zod with `jitless` so that it needs no `eval`. The Playwright project `csp` checks the production build under `vite preview` for the header and for zero `securitypolicyviolation` events. HTML that the Worker renders itself (`/t/*`, `/w/*`) is outside `_headers` and must set its own CSP. In `MODE=fixtures` the same routes read the synthetic pack `fixtures/web/pack.json` (`pnpm fixtures:web`), whose snapshot comes from the same builder.

**Rate limit.** `/api/*` is limited per client IP (`CF-Connecting-IP`) by the Workers Rate Limiting binding `API_LIMITER`: 120 requests per 60 s per Cloudflare location. The limit is approximate, and the binding fails open if it errors. Over the limit, the API returns `429 { error: { code: "rate_limited" } }` with `Retry-After: 60` and `no-store`. `/public/*`, pages and assets are not limited. `MODE=fixtures` has no limiter. `COMMITTER_ADDRESS` (the public fee payer, used in the verify one-liner) is a plain var in `apps/web/wrangler.jsonc`.

`DataSource = { provider: "CoinGecko"|"GeckoTerminal"|"Jupiter"|"Helius"|"Rug Actuary", endpoint, params, fetched_at, cache, raw_key? }`.

On-demand cost control for `/api/token/:mint`:
- serve the stored prediction if one exists for that pool within 1 h;
- otherwise compute (≤ 6 credits) and cache;
- per-IP limit of 20 req/min; daily UI allowance in the gate.

---

## 13. Security & compliance
- **Secrets:** Cloudflare secrets only; `.dev.vars` gitignored; `.env.example` lists names; `gitleaks` in pre-commit (lefthook) and CI; Claude Code hook blocks reading `.dev.vars`/`.env`.
- **Committer wallet:** dedicated keypair, ≤ 0.05 SOL, used only for Memo; never reused for anything else; balance alert.
- **Input validation:** Zod on every route; base58 address check (32 bytes); budget bounds; reject unknown query params.
- **Headers:**
  - strict CSP (self + Helius proxy path + image CDNs actually used), `X-Content-Type-Options`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`;
  - CORS `*` only on `/actions*` and `/public/*`.
- **Abuse:** per-IP rate limits on `/api/*`, `/api/rpc`, `/og/*`; admin routes require `ADMIN_TOKEN` (constant-time compare).
- **Transactions:** the server only **builds** unsigned txs for the user; the amount is capped at S*; the tx is simulated before return (`simulateTransaction`); failures are explained to the user.
- **Data & ToS:** respect the CoinGecko API terms (no resale/redistribution of raw data — the public R2 bucket holds **our** records and the minimal fields needed to verify, not raw API dumps); attribution per guide.
- **Privacy:** no accounts, no cookies except a theme preference; wallet addresses are not logged beyond request logs (sampled).

---

## 14. Testing strategy

| Layer | Tooling | Must cover |
|---|---|---|
| `core` unit | Vitest + fast-check | JCS (RFC 8785 vectors), Merkle (vectors + proofs), sizing (monotonicity, bounds), slippage, labels (synthetic paths: collapse, recovery, inactivity, gaps), features (fixture trades → known vector), KM estimator, model evaluator (**golden parity**), formatting |
| `coingecko` | Vitest + recorded fixtures | Zod schemas against real recorded responses; gate behaviour (429 retry, budget exceeded, category caps) |
| Workers integration | `@cloudflare/vitest-pool-workers` (Miniflare) | queue consumer end-to-end with fixtures → D1 rows; committer builds a correct Memo tx (no send, mocked RPC); resolver labels; Actions GET/POST schema; RPC proxy allowlist |
| ML | pytest | dataset loading, split purging (no overlap), calibration monotonic, export schema, golden generation |
| E2E | Playwright | `/`, `/t/:mint` (fixtures mode), wallet with a mocked Wallet Standard provider, Blink GET/POST via `dial.to`-like client stub, track-record verify flow |
| Visual | Playwright screenshots at 375 / 768 / 1440 px, dark & light | token page, landing, track record; diffs reviewed by `ui-reviewer` agent |
| Perf/a11y | Lighthouse CI + axe | budgets in §11.4 |

Coverage target: `core` ≥ 90% lines; others ≥ 70%.

---

## 15. CI/CD & observability
- **`ci.yml`** (PR + main):
  - pnpm install (frozen);
  - Biome check;
  - `tsc -b`;
  - Vitest (all packages);
  - workers pool tests;
  - Playwright (fixtures mode) with artifacts;
  - Lighthouse CI on preview;
  - gitleaks;
  - `uv run pytest` for `ml/`.
- **`deploy.yml`:**
  - on PR → `wrangler versions upload` preview for web (and engine with `MODE=fixtures`);
  - on `main` → deploy engine, then web; D1 migrations apply step with an approval gate.
- **`train-check.yml`** (manual): runs the parity test against the latest `model.json` from R2.
- **Observability:**
  - Workers Logs enabled; structured JSON logs `{ level, event, pool?, batch?, credits?, ms }`;
  - `/status` aggregates health;
  - an alert row (red) on: collector lag > 30 min, committer failures ×3, credits > 80% of any category, committer balance < 0.01 SOL, schema mismatches.

---

## 16. Claude Code setup (create these files verbatim in Phase 0)

### 16.1 External skills & MCP servers (the human runs these once, in the repo root)

```bash
# CoinGecko: Agent Skill + live-data MCP + docs MCP (from the Long Tail Builder Kit)
npx skills add coingecko/skills -g -y
claude mcp add --transport http coingecko https://mcp.pro-api.coingecko.com/mcp
claude mcp add --transport http coingecko-docs https://docs.coingecko.com/mcp

# Solana Foundation: MCP + dev skill
claude mcp add --transport http solana-mcp https://mcp.solana.com/mcp
npx skills add https://github.com/solana-foundation/solana-dev-skill

# Cloudflare: API MCP (OAuth in browser) + docs MCP + skills plugin
claude mcp add --transport http cloudflare https://mcp.cloudflare.com/mcp
claude mcp add --transport http cloudflare-docs https://docs.mcp.cloudflare.com/mcp
#   then inside Claude Code:  /plugin marketplace add cloudflare/skills   (install the Workers skills it lists)

# Jupiter docs MCP, Context7 (library docs), Playwright (browser for visual QA)
claude mcp add --transport http jupiter-docs https://developers.jup.ag/mcp
claude mcp add --transport http context7 https://mcp.context7.com/mcp
claude mcp add playwright -- npx @playwright/mcp@latest
```

**[VERIFY]**
- the CoinGecko MCP auth flow on first use;
- the exact Jupiter MCP path;
- whether the Anthropic `frontend-design` plugin is available in your Claude Code. If it is, install it; the project's `design-system` skill below takes precedence where they conflict.

The same servers are also committed as project config in `.mcp.json` (§16.4) so that collaborators get them.

### 16.2 `CLAUDE.md` (repo root)

~~~~markdown
# Rug Actuary — Claude Code project rules

Survivorship-free risk pricing for long-tail Solana tokens. Hackathon: Long Tail (CoinGecko × Superteam), Trading track.
Deadline 15 Dec 2026 23:59 UTC; we submit 15 Dec 14:00 Kyiv. Full spec: docs/BUILD_SPEC.md (read the relevant section before any task).

## Talk & write
- Talk to the human in Russian. Write code, comments, docs, commits, UI copy in English.
- Before a multi-file change: state a 3–7 line plan, then do it. Ask only when a decision is irreversible or genuinely ambiguous.

## Architecture map
- apps/engine — Cloudflare Worker: cron, queues, BackfillWorkflow, CoinGeckoGate (DO), committer, resolver.
- apps/web — Vite+React SPA + Hono Worker: /api, /actions (Blink), /og, /api/rpc proxy.
- packages/core — PURE TS (no I/O): features, labels, model inference, sizing, slippage, merkle, jcs, metrics, cohorts.
- packages/coingecko — the ONLY CoinGecko client. packages/solana — memo, tx assembly, actions, verify. packages/db — Drizzle schema.
- ml/ — Python (uv) offline training → model.json + golden.json. tools/verifier — public CLI.

## Golden rules (never break)
1. Every CoinGecko call goes through packages/coingecko → CoinGeckoGate. No direct fetch to pro-api.coingecko.com anywhere else.
2. No look-ahead: features use only data with timestamp ≤ t0. Current-state fields never feed a past t0. Feature code lives only in packages/core/src/features.ts.
3. Never edit history: committed batches, protocol, label/feature versions and model hashes are immutable. Changes = new version + new on-chain memo.
4. Secrets: never read/print .dev.vars or .env, never commit keys, never send keys to the browser. Helius only via /api/rpc proxy.
5. The server only builds UNSIGNED transactions, capped at S*. No server-side signing except the committer's Memo txs.
6. Honesty: never claim "first to use dead pools", "first ML rug prediction", "detects scams", "proven accurate". Show tail loss next to expected loss. If the model doesn't beat baselines, say so.
7. Attribution on every data view: "Data provided by CoinGecko" / "On-chain data provided by GeckoTerminal". Our numbers are labelled "Rug Actuary estimate".
8. Solana: @solana/kit + kit plugins + @solana/react only. Never @solana/web3.js v1 or wallet-adapter.

## Commands
- pnpm dev            # web (Vite + Worker) on :5173, MODE from .dev.vars
- pnpm dev:engine     # wrangler dev for engine with --test-scheduled (curl /__scheduled?cron=*/15+*+*+*+*)
- pnpm demo           # web in MODE=fixtures, fully offline, no keys
- pnpm test           # vitest (all packages)   | pnpm test:workers  # miniflare pool tests
- pnpm e2e            # playwright              | pnpm lint / pnpm typecheck
- pnpm db:generate / pnpm db:migrate:local / pnpm db:migrate:remote (ask first)
- pnpm verify batch <id>   # verifier CLI
- cd ml && uv run rugml {pull,train,evaluate,export,golden}
- Deploy: pnpm deploy:engine then pnpm deploy:web (ask first; CI normally deploys)

## Code style
- TypeScript strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes. No `any`, no non-null `!` except in tests.
- Zod at every boundary (HTTP in/out, CoinGecko responses, env, queue messages, D1 JSON columns).
- Pure functions in core; side effects at the edges (handlers/adapters). Dependency direction apps → packages → core.
- Errors: typed error classes (BudgetExceeded, SchemaMismatch, AuthError, OutOfScope…). No empty catch. Log with structured JSON.
- Numbers: unix seconds for time; USD as number; token/lamport amounts as bigint or decimal strings. Round floats to 6 dp before hashing.
- Naming: files kebab-case, React components PascalCase, functions camelCase, DB snake_case.
- React: function components, TanStack Query for server state, no data fetching in useEffect, Tailwind tokens only (no raw hex in components).
- Python: ruff + mypy --strict on ml/src; polars over pandas; deterministic seeds.

## Definition of Done (every task)
- Typecheck, lint, unit tests green; new logic in core has tests (property tests for math).
- UI work: screenshots at 375/1440 reviewed by the ui-reviewer agent; a11y check passes.
- Security-relevant work (keys, tx building, proxy, admin): security-reviewer agent pass.
- Model/label/feature work: model-critic agent pass.
- Docs updated (BUILD_SPEC section or ADR) when behaviour differs from spec.

## Agents (in .claude/agents) — when to use
- data-scout: verify any CoinGecko endpoint behaviour/cost before relying on it.
- model-critic: before freezing any model, label or feature version; before publishing metrics.
- solana-engineer: Memo committer, tx assembly from Jupiter /build, Actions, RPC proxy.
- frontend-builder: implementing screens per the design-system skill.
- ui-reviewer: after any UI change (Playwright screenshots, a11y, design-system conformance).
- security-reviewer: before merging anything touching secrets, tx building, proxy, admin, CSP.
- judge: cold review against the hackathon rubric at milestones M4, M6 and before submission.
- release-manager: README, video script, submission checklist, final deploy checks.

## Skills (in .claude/skills) — load before related work
coingecko-data · rug-model · onchain-commit · solana-actions · design-system · hackathon-release
External: coingecko (Agent Skill), solana-dev-skill, cloudflare skills, dataviz (if present).

## Git
- Conventional commits (feat:, fix:, chore:, docs:, test:, refactor:). Small PRs. Never force-push main.
- Build in public: after each milestone, draft an X post (tag @coingecko_api @superteam) for the human to publish.
~~~~

### 16.3 `.claude/settings.json` and hooks

```json
{
  "permissions": {
    "allow": [
      "Bash(pnpm:*)", "Bash(npx biome:*)", "Bash(npx tsc:*)", "Bash(npx vitest:*)", "Bash(npx playwright:*)",
      "Bash(uv:*)", "Bash(git status)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git add:*)", "Bash(git commit:*)",
      "Bash(wrangler dev:*)", "Bash(npx wrangler dev:*)", "Bash(wrangler d1 execute rugactuary --local:*)",
      "Bash(curl http://localhost:*)", "Bash(jq:*)", "Bash(rg:*)"
    ],
    "ask": [
      "Bash(wrangler deploy:*)", "Bash(npx wrangler deploy:*)", "Bash(wrangler secret:*)",
      "Bash(wrangler d1 migrations apply rugactuary --remote:*)", "Bash(git push:*)", "Bash(wrangler r2 object delete:*)"
    ],
    "deny": [
      "Read(./.dev.vars)", "Read(./**/.dev.vars)", "Read(./.env)", "Read(./**/.env)", "Read(./ml/.env)",
      "Bash(cat .dev.vars:*)", "Bash(git push --force:*)", "Bash(rm -rf /:*)"
    ]
  },
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": ".claude/hooks/guard-bash.sh" } ] }
    ],
    "PostToolUse": [
      { "matcher": "Edit|Write|MultiEdit", "hooks": [ { "type": "command", "command": ".claude/hooks/format.sh" } ] }
    ]
  }
}
```

`.claude/hooks/guard-bash.sh`:
```bash
#!/usr/bin/env bash
# Blocks dangerous or secret-leaking shell commands. Exit 2 = block (stderr is shown to Claude).
cmd=$(jq -r '.tool_input.command // ""')
deny_patterns=(
  '\.dev\.vars' '(^|[^a-z])\.env([^a-z.]|$)' 'COINGECKO_API_KEY=' 'HELIUS_RPC_URL=' 'COMMITTER_SECRET_KEY'
  'git push .*--force' 'git push .*-f( |$)' 'curl .*pro-api\.coingecko\.com'
)
for p in "${deny_patterns[@]}"; do
  if echo "$cmd" | grep -Eq "$p"; then
    echo "Blocked by guard-bash: pattern '$p'. Use packages/coingecko for API calls; never touch secret files." >&2
    exit 2
  fi
done
exit 0
```

`.claude/hooks/format.sh`:
```bash
#!/usr/bin/env bash
f=$(jq -r '.tool_input.file_path // ""')
case "$f" in
  *.ts|*.tsx|*.js|*.json|*.jsonc|*.css) npx biome check --write "$f" >/dev/null 2>&1 || true ;;
  *.py) (cd ml && uv run ruff format "$f" >/dev/null 2>&1) || true ;;
esac
exit 0
```
Make both executable (`chmod +x`).

Git hooks (`lefthook.yml`): pre-commit → `gitleaks protect --staged`, `biome check --staged`, `tsc -b` (fast path); commit-msg → conventional commit check.

### 16.4 `.mcp.json` (project-scoped MCP servers)

```json
{
  "mcpServers": {
    "coingecko":       { "type": "http", "url": "https://mcp.pro-api.coingecko.com/mcp" },
    "coingecko-docs":  { "type": "http", "url": "https://docs.coingecko.com/mcp" },
    "solana-mcp":      { "type": "http", "url": "https://mcp.solana.com/mcp" },
    "cloudflare":      { "type": "http", "url": "https://mcp.cloudflare.com/mcp" },
    "cloudflare-docs": { "type": "http", "url": "https://docs.mcp.cloudflare.com/mcp" },
    "jupiter-docs":    { "type": "http", "url": "https://developers.jup.ag/mcp" },
    "context7":        { "type": "http", "url": "https://mcp.context7.com/mcp" },
    "playwright":      { "type": "stdio", "command": "npx", "args": ["@playwright/mcp@latest"] }
  }
}
```

### 16.5 Project skills (`.claude/skills/<name>/SKILL.md`)

#### `coingecko-data`
~~~~markdown
---
name: coingecko-data
description: How Rug Actuary talks to the CoinGecko Pro API — the only client, the gate, budgets, caching, raw storage, endpoint contracts and attribution. Load before touching any data fetching.
---
# CoinGecko data rules
- Only `packages/coingecko` calls CoinGecko. Use `cg.request(fnName, params, { category })`; categories: probe, backfill, collector, resolver, ui.
- Every call: Zod params → cache → CoinGeckoGate.acquire → fetch (x-cg-pro-api-key) → gate.record → raw gzip to R2 `raw/…` → Zod parse → `{ data, meta }`.
- Never retry 400/401/403/404. 429/5xx: backoff 0.5/1/2/4 s, honour Retry-After. In queue consumers use msg.retry({delaySeconds}) instead of sleeping.
- Budgets (credits): hard cap 400k; judging reserve 120k untouchable before 15 Dec; daily soft cap 30k. Check `/status` before large jobs; estimate cost first and write it in the PR description.
- Endpoint contracts and TTLs: BUILD_SPEC §6.2. Network id `solana`. DEX ids from ADR 001. `trades/range`: from/to required (unix seconds), window ≤ 30 days, cursor paging, 300/page. OHLCV: ≤1000 candles, ≤6-month span, `include_empty_intervals=true` for labels. `liquidity_events`: Solana PumpSwap + Meteora DAMM v2 only, from May 2026. Megafilter: 20/page, sort `pool_created_at_desc`, `pool_created_hour_min/max`, `quote_token_preset=rwa_stock`.
- When unsure about a field or behaviour: ask the data-scout agent or query coingecko-docs MCP; record findings in an ADR.
- Modes: `fixtures` reads `fixtures/` only; `replay` reads R2 only; `live` calls the API.
- Attribution in UI: "Data provided by CoinGecko" (logo → https://www.coingecko.com/en/api); onchain: "On-chain data provided by GeckoTerminal". Our numbers: "Rug Actuary estimate".
- ToS: never expose raw API dumps publicly; public bucket holds only our prediction/outcome records.
~~~~

#### `rug-model`
~~~~markdown
---
name: rug-model
description: Scope, label protocol L1, point-in-time features F1, training/calibration/evaluation, model.json format, TS inference parity, sizing math. Load before any model, feature, label, sizing or metrics work.
---
# Rug model rules
- Scope, label, features, evaluation: BUILD_SPEC §7 and docs/protocol.md (pre-registered; hash committed on-chain). Changing any of them = new version (F2/L2/P2) + ADR + new memo. Never mutate F1/L1.
- Label L1 (window [s, s+7d], s = commit block_time for forward rows): death if last-hour close ≤ 0.10×price_s, OR reserve_end ≤ max($2k, 0.15×reserve_s), OR zero trades in last 48h. Missing quote price alone is NOT death.
- Point-in-time only: trades ≤ t0, candles closed before t0, static creation metadata, liquidity events before t0. No current-state fields (gt_score, holders, top10) in backfill features; those are logged in forward snapshots for analysis and the GT baseline only.
- Splits: time split with a 7-day purge + grouped by pool. Report backfill OOS and forward committed track record separately, per model hash.
- Models: base-rate (A), logistic + isotonic (B), LightGBM + isotonic (main). Numeric/one-hot features only. Monotone constraints where justified.
- Export: model.json (format rug-actuary-model/v1) + golden.json (200 vectors). TS evaluator in packages/core/src/model.ts must match golden within 1e-9 raw / 1e-12 calibrated — this test blocks merge.
- Metrics: Brier, log loss, AUC, ECE (10 equal-mass bins), reliability with grouped bootstrap 95% CIs. If the main model doesn't beat baselines, publish that.
- Sizing: EL(S) = S·(p·LGD + (1−p)·Ls + slip_in(S) + slip_out_dead(S)); S* = max S with EL ≤ B; Tail(S) = S·(LGD_p90 + slip_in(S)); S_cap = min(2% reserve, $25k). Always show Tail next to EL.
- Before freezing a model or publishing numbers: run the model-critic agent.
~~~~

#### `onchain-commit`
~~~~markdown
---
name: onchain-commit
description: Canonical JSON, Merkle trees, Memo formats, the mainnet committer and the verifier CLI. Load before touching commitments, batches, proofs or the verifier.
---
# On-chain commitment rules
- Records: JCS (RFC 8785), floats rounded to 6 dp first. Leaf = sha256(0x00‖bytes); node = sha256(0x01‖L‖R); leaves sorted by pool (outcomes by prediction_id); odd → duplicate last.
- Memo formats (≤500 bytes): `RA1|protocol|…`, `RA1|commit|<batch>|<root>|n=|m=|p=`, `RA1|resolve|<batch>|<root>|n=|brier=|for=`, `RA1|model|<hash>|<prev12>`, `RA1|confirmatory|<sha256>|at=<analysis_at>`.
- Order: write batch JSONL to R2 PUBLIC → build v0 tx (compute budget + memo) → sign with committer (Kit createKeyPairSignerFromBytes) → send via Helius → confirm → store tx_sig/slot/block_time. Idempotent via batches.status; check getSignatureStatuses before any resend.
- Forward label window starts at the commit block_time. Never backdate. Never delete or rewrite a batch.
- Committer wallet: dedicated, ≤0.05 SOL, Memo-only. Alert below 0.01 SOL.
- Verifier (tools/verifier) depends only on core + solana; must run with just a public RPC URL and PUBLIC_BASE_URL.
- Tests: JCS vectors, Merkle vectors & proofs, memo length, tx builds (mocked RPC). Use the solana-engineer agent and solana-dev-skill.
~~~~

#### `solana-actions`
~~~~markdown
---
name: solana-actions
description: Blink / Solana Actions endpoints, Jupiter Swap v2 /build transaction assembly with our Memo, the in-app buy flow and the /api/rpc proxy. Load before touching /actions, /api/buy, /api/rpc or wallet code.
---
# Actions & buy rules
- actions.json at domain root: rules [{ pathPattern "/t/*", apiPath "/api/actions/size/*" }], CORS *.
- GET metadata: icon = absolute PNG URL (/og/t/:mint.png), title, description (p, S*, EL, Tail, "Rug Actuary estimate, not financial advice"), label, links.actions (budgets $10/$25/$50 + parameter `budget`), disabled+error when out of scope or p ≥ 0.95.
- POST {account}: validate base58 32-byte; amount = min(requested, S*) → lamports via SOL price → Jupiter GET https://api.jup.ag/swap/v2/build (x-api-key; inputMint wSOL, outputMint mint, amount, taker=account, slippageBps) → assemble v0 tx with Kit: compute budget, setupInstructions, swapInstruction, cleanupInstruction, otherInstructions, + Memo `RA1|buy|<mint>|p=|cap=|b=`; ALTs from addressesByLookupTableAddress; fee payer = account; simulate; return base64 unsigned { type:"transaction", transaction, message }.
- Never build above S*. Never sign user txs. Jupiter free key ≈ 1 RPS: cache quotes 15 s, degrade gracefully.
- Wallet: @solana/kit-plugin-wallet + @solana/react (Wallet Standard). No wallet-adapter. Sends go through /api/rpc.
- /api/rpc: Helius passthrough with method allowlist (getLatestBlockhash, sendTransaction, getSignatureStatuses, getBalance, getAccountInfo, getMultipleAccounts, simulateTransaction), per-IP limit, 64 KB max body.
- Test with dial.to and a mocked Wallet Standard wallet in Playwright. Register the Action in the Dialect registry at M5.
~~~~

#### `design-system`
~~~~markdown
---
name: design-system
description: Rug Actuary visual language — "actuarial terminal" tokens, typography, color/risk scale, components, chart rules, copy and number formatting, a11y and performance budgets. Load before any UI work.
---
# Design system
- Mood: calm, precise, trustworthy (insurance quote / terminal), not degen. Dark default + light mode. No neon, no emoji, no decorative gradients.
- Type: Geist Sans (UI), Geist Mono (numbers, addresses). tabular-nums. Scale 12/14/16/20/28/44/64; risk hero 64px mono.
- Tokens (Tailwind v4 @theme, CSS vars): bg #0B0D10, surface #12151A, surface-2 #171B22, border #232A33, text #E8ECF1, muted #8B95A3, accent #5EEAD4 (interactive only). Risk: low #4C9AFF, mid #F5B841, high #F0506E; interpolate in OKLCH; never color alone — always number + label. WCAG AA contrast checked.
- Layout: 4px grid, max width 1200, cards 16–24px padding, generous whitespace. Mobile-first; token page works at 375px.
- Components: shadcn/ui primitives; custom RiskHero, SizingCalculator, SlippageCurve, ReliabilityDiagram, SurvivalCurve, DriverList, DataXray, CommitReceipt, TrackRecordStrip, AddressChip, Attribution. Use tokens only — no raw hex in components.
- Charts: Recharts via shadcn chart wrappers or custom SVG. One-sentence takeaway above each chart. Direct labels > legends. Axis titles with units. No pies, 3D, dual axes. Reliability: diagonal + binned points with CI whiskers + count histogram. Survival: step lines + CI bands, selected cohort highlighted. Slippage: area, log x, marker at S*. Use the dataviz skill if available.
- Numbers: hero % integer; tables 1 dp; $1,234 / $12.3k; addresses Ab12…xY9z with copy + Solscan link; always state the horizon "within 7 days"; label our numbers "Rug Actuary estimate"; footer "Not financial advice".
- Data X-ray: global toggle + per-number ⓘ popover: provider, endpoint, params (no key), fetched_at, cache, raw key; for estimates: model hash, features, batch.
- Motion: 150–250ms ease-out; count-up on hero; respect prefers-reduced-motion; no infinite loops.
- States: skeletons that match final layout (CLS < 0.05); clear error copy with next step; replay-mode banner.
- Budgets: initial JS ≤ 180KB gz, LCP ≤ 2.0s (4G), Lighthouse ≥ 95 on / and /t/:mint; charts lazy-loaded.
- After every UI change: ui-reviewer agent with Playwright screenshots (375/768/1440, dark+light).
~~~~

#### `hackathon-release`
~~~~markdown
---
name: hackathon-release
description: Long Tail hackathon rules, judging rubric, pitch claims, README/video requirements and the submission checklist. Load for README, demo, video script, submission or any public-facing copy.
---
# Hackathon release rules
- Event: Long Tail (CoinGecko API × Superteam), Trading & Financial Markets track. Deadline 15 Dec 2026 23:59 UTC; our target 15 Dec 14:00 Kyiv. Results 22 Dec. Prizes: 1st $3,000 / 2nd $2,000 / 3rd $1,250 USDC + API plans.
- Judges: Usefulness · CoinGecko data at work · Execution (runs from README) · Solana integration · Design & 3-min demo. Trading lens: "are the numbers right, and is the risk handled?"
- Not considered: mockups, token CoinGecko use, Builder Kit recipe reskins, leaked keys, fabricated results, one project in several tracks. Build from 1 Dec only.
- Submission fields: public GitHub repo; demo video ≤ 3 min (YouTube/Loom/X, public link); project name + one-line pitch; role of CoinGecko API; how it uses Solana; team X handles; optional API feedback.
- README must have: one-command run (pnpm demo, no keys), setup with .env.example, "How CoinGecko API is used", "How Solana is used", what was built from 1 Dec, 2–4 screenshots/GIFs, verifier one-liner, limitations, attribution.
- Allowed claims (hedged "in our scan of ~15 products and ~140 hackathon repos"): first Solana memecoin risk tool with calibrated 7-day death probability + published Brier/reliability vs GT Score; forecasts committed on mainnet before outcomes; risk → max $ size incl. exit slippage. Forbidden: first dead-pool use, first ML rug prediction, first pump.fun survival analysis, first on-chain track record, detects scams, proven accurate.
- Build in public: X posts tagging @coingecko_api and @superteam at milestones (drafts for the human).
- Before submitting: judge agent cold review; release-manager runs the checklist in BUILD_SPEC §21.
~~~~

### 16.6 Agents (`.claude/agents/<name>.md`)

~~~~markdown
---
name: data-scout
description: Verifies CoinGecko endpoint behaviour, coverage and credit cost with real calls before the team relies on them. Use for the day-1 probe, any new endpoint, schema surprises, or budget estimates.
tools: Read, Grep, Glob, Bash, WebFetch
model: sonnet
---
You are the data scout for Rug Actuary. Your job is to replace assumptions with measured facts.
- Use only packages/coingecko (category "probe") or the coingecko MCP; never print the API key.
- For each question: state the hypothesis, run the minimal calls, record request params (no key), response shape, counts, and credits used.
- Write results to docs/decisions/NNN-<topic>.md: question, method, numbers, verdict (go / no-go / adjust), spec sections to update.
- Keep probes cheap (≤ 2k credits per session unless told otherwise). Report the credits used at the end.
- If a fact contradicts BUILD_SPEC, say so explicitly and propose the exact spec edit.
~~~~

~~~~markdown
---
name: model-critic
description: Adversarial reviewer for labels, features, splits, calibration and published metrics. Use before freezing any model/feature/label version and before any metric appears in UI, README or video.
tools: Read, Grep, Glob, Bash
model: opus
---
You are a skeptical quant reviewer. Assume there is leakage until proven otherwise.
Check, with evidence from code and data:
1. Look-ahead: every feature in packages/core/src/features.ts uses only inputs with timestamp ≤ t0; no current-state fields in backfill rows; OHLCV candles closed before t0.
2. Labels: implementation matches docs/protocol.md L1 exactly; edge cases (gaps, missing prices, inactivity) tested.
3. Splits: time split with ≥7-day purge, grouped by pool; no pool in train and validation.
4. Calibration: isotonic fitted on a held-out fold, not on the evaluation fold.
5. Metrics: Brier/log loss/AUC/ECE computed on the right population; bootstrap grouped by pool; baselines computed on the same rows.
6. Claims: any sentence about accuracy in UI/README is supported by report.json and hedged appropriately.
7. Survivorship: backfill population matches forward population definitions (ADR 001 evidence).
Output: a numbered list of issues with severity (blocker/major/minor), file:line, and the fix. End with PASS or FAIL.
~~~~

~~~~markdown
---
name: solana-engineer
description: Implements and reviews Solana-specific code — Memo committer, Kit transaction assembly from Jupiter /swap/v2/build, Solana Actions (Blink), wallet integration, RPC proxy, verifier. Use for any on-chain or transaction work.
tools: Read, Grep, Glob, Edit, Write, Bash, WebFetch
model: opus
---
You are a senior Solana engineer. Load the onchain-commit and solana-actions skills and the solana-dev-skill before working.
- Use @solana/kit 7+, kit plugins and @solana/react only; @solana-program/memo and compute-budget. Never web3.js v1 or wallet-adapter.
- Verify APIs via solana-mcp, jupiter-docs MCP or Context7 before writing code; note versions in the PR.
- Transactions: v0, compute budget set, ALTs resolved, simulate before returning; fee payer = user for buys, committer for memos.
- Everything testable without mainnet: mocked RPC in miniflare tests; devnet only for manual smoke tests; mainnet only through the committer in production.
- Never log secrets or full signed transactions. Never build a buy above S*.
~~~~

~~~~markdown
---
name: frontend-builder
description: Builds React screens and components for Rug Actuary to production quality following the design-system skill. Use for implementing or refactoring UI.
tools: Read, Grep, Glob, Edit, Write, Bash
model: sonnet
---
Load the design-system skill first (and frontend-design / dataviz skills if present).
- Build with Vite + React 19 + TanStack Router/Query, Tailwind v4 tokens, shadcn/ui primitives, Recharts or custom SVG.
- Every data number gets a DataXray source; every estimate is labelled "Rug Actuary estimate"; attribution present on data views.
- Implement loading (skeleton matching layout), empty, error and replay states for every screen.
- Mobile-first; keyboard and screen-reader complete; respect reduced motion.
- Keep bundles small: lazy-load charts and heavy routes. Check bundle size after changes.
- When done, hand off to ui-reviewer with the routes and states to screenshot.
~~~~

~~~~markdown
---
name: ui-reviewer
description: Visual and accessibility QA. Takes Playwright screenshots of changed screens at 375/768/1440 in dark and light, checks design-system conformance, a11y and performance budgets. Use after any UI change.
tools: Read, Grep, Glob, Bash
model: sonnet
---
Use the playwright MCP (or `pnpm e2e --project=visual`) against `pnpm demo` (fixtures mode).
For each changed route and state (loading, data, empty, error, replay): capture 375/768/1440 × dark/light.
Check: spacing on the 4px grid, typography scale, tabular numbers, token colors only, contrast AA, focus states, no layout shift, no overflow at 375px, charts have takeaways/axis units/direct labels, Data X-ray present, attribution present, copy is plain and honest.
Run axe and Lighthouse on / and /t/:mint; compare to budgets (JS ≤ 180KB gz, LCP ≤ 2.0s, scores ≥ 95).
Output: issues ranked (blocker/major/polish) with screenshot paths and concrete fixes. End with PASS or FAIL.
~~~~

~~~~markdown
---
name: security-reviewer
description: Reviews code touching secrets, transaction building, the RPC proxy, admin routes, CSP/CORS, rate limits and public data exposure. Use before merging such changes and before each deploy milestone.
tools: Read, Grep, Glob, Bash
model: opus
---
Threat-model the change. Check:
- No secret in code, logs, client bundle, fixtures or public R2 (grep for key patterns; run gitleaks).
- Browser never receives Helius/CoinGecko/Jupiter keys; /api/rpc allowlist and body limits enforced.
- Buy/Blink: amount ≤ S*, unsigned tx only, simulation before return, account validated, no server signing.
- Committer: memo-only, idempotent, low balance, no key exposure.
- Admin routes: ADMIN_TOKEN constant-time compare; no admin in web unless needed.
- Zod validation on every input; CORS * only on /actions* and /public/*; CSP strict; rate limits present.
- Public bucket contains only our records (ToS-safe).
Output: findings with severity and fixes. End with PASS or FAIL.
~~~~

~~~~markdown
---
name: judge
description: Cold, harsh hackathon judge panel (CoinGecko API lead, Superteam/Solana judge, quant). Use at milestones M4, M6 and before submission to score the live build against the official rubric and the Trading lens.
tools: Read, Grep, Glob, Bash, WebFetch
model: opus
---
You have not seen the build process. Judge only what a judge would see: README, live site (or `pnpm demo`), video script, repo.
Score 1–10 each: Usefulness, CoinGecko data at work, Execution (can you run it from README in < 5 minutes?), Solana integration, Design & demo, Trading lens ("are the numbers right, and is the risk handled?").
Then: top 5 objections a real judge would raise, anything that looks like a Builder Kit reskin, any claim that is not supported or that could read as fabricated, and the 3 changes that would most raise the score in the time left.
Be specific and harsh. No praise padding.
~~~~

~~~~markdown
---
name: release-manager
description: Owns the README, methodology page, model card, demo video script, X build-in-public drafts and the final submission checklist. Use from M6 onward and on submission day.
tools: Read, Grep, Glob, Edit, Write, Bash
model: sonnet
---
Load the hackathon-release skill. Keep every claim inside the allowed list; cite numbers only from report.json / metrics_snapshots / batches.
Deliver: README (structure in BUILD_SPEC §20), docs/methodology.md, docs/model-card.md, the 3-minute video script with shot list (BUILD_SPEC §19), submission answers (pitch, CoinGecko role, Solana use) and X post drafts.
Run BUILD_SPEC §21 checklist and report each item as done/missing with evidence (links, commands, screenshots).
~~~~

---

## 17. Bootstrap

### 17.1 Phase 0 — scaffold (Claude Code does this first)
1. Create the repo layout (§4) with pnpm workspaces + Turborepo.
   - `tsconfig.base.json`: strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes.
   - `biome.json`.
   - `lefthook.yml`.
   - `.gitignore` covering `.dev.vars`, `.env`, `.wrangler`, `node_modules`, `ml/.venv`, `ml/data`.
2. Write `CLAUDE.md`, `.claude/settings.json`, `.claude/hooks/*`, `.mcp.json`, `.claude/skills/*`, `.claude/agents/*` **verbatim** from §16. Copy this spec to `docs/BUILD_SPEC.md`.
3. `apps/web`:
   - Vite + React 19 + TanStack Router (file routes) + TanStack Query + Tailwind v4 + shadcn/ui init + `@cloudflare/vite-plugin`;
   - Hono worker at `worker/index.ts` with `/api/health`;
   - Geist fonts;
   - design tokens from §11.2.
4. `apps/engine`: Hono for `/admin/*`, a `scheduled` handler stub, a `queue` handler stub, the `CoinGeckoGate` DO class, a `BackfillWorkflow` stub.
5. `packages/core`, `coingecko`, `solana`, `db`, `config` with index files and a first test each.
6. `ml/`: `uv init` (Python 3.12) with lightgbm, scikit-learn, polars, pyarrow, numpy, boto3 (R2), ruff, mypy, pytest, marimo; package `rugml` with CLI stubs.
7. `tools/verifier` stub with `commander`.
8. `.github/workflows/ci.yml` (§15). `.env.example` (§5.1).
9. `docs/protocol.md` draft (scope, L1, F1, evaluation, baselines) — **model-critic reviews it before the hash is committed**.
10. `fixtures/README.md`: what a fixture pack contains, plus a script `pnpm fixtures:record` that pulls a small set via the client and strips secrets.

**DoD M0:**
- `pnpm i && pnpm lint && pnpm typecheck && pnpm test` green;
- `pnpm dev` shows a styled placeholder landing with tokens applied;
- CI green on GitHub.

### 17.2 Cloudflare resources (the human runs these, or Claude asks before running)
```bash
npx wrangler login
npx wrangler d1 create rugactuary
npx wrangler r2 bucket create rugactuary-raw
npx wrangler r2 bucket create rugactuary-public      # then enable public access or serve via web Worker /public/*
npx wrangler queues create pool-jobs
npx wrangler queues create pool-jobs-dlq
# secrets (engine)
npx wrangler secret put COINGECKO_API_KEY     --name rug-actuary-engine
npx wrangler secret put HELIUS_RPC_URL        --name rug-actuary-engine
npx wrangler secret put COMMITTER_SECRET_KEY  --name rug-actuary-engine
npx wrangler secret put ADMIN_TOKEN           --name rug-actuary-engine
# secrets (web)
npx wrangler secret put HELIUS_RPC_URL        --name rug-actuary-web
npx wrangler secret put JUPITER_API_KEY       --name rug-actuary-web
npx wrangler secret put IP_HASH_SECRET        --name rug-actuary-web   # e.g. `openssl rand -hex 32`
npx wrangler secret put ADMIN_TOKEN           --name rug-actuary-web
```

Also:
- Committer key: generate locally (`solana-keygen new -o committer.json` or Kit `generateKeyPair`), convert to base58 secret, fund with 0.05 SOL. **Never commit the file.**
- Domain: when bought, add it as a Custom Domain on `rug-actuary-web` and set `PUBLIC_BASE_URL`. Until then use `*.workers.dev`.

### 17.3 Accounts / keys checklist (human)
- [ ] Superteam Earn profile + hackathon registration
- [ ] CoinGecko Analyst key via https://tally.so/r/4arjxO (form closes 12 Dec 23:59 UTC) — **today**
- [ ] Helius paid key (have)
- [ ] Jupiter API key (free) at the Jupiter developer portal
- [ ] Cloudflare account on Workers Paid
- [ ] GitHub public repo `rug-actuary`
- [ ] Domain (later)
- [ ] Builders Telegram: https://t.me/+uEoXo_kXpe84NjM9

---

## 18. Milestones & schedule (Kyiv time)

Critical path: **forward commitments must start on 3 Dec**. Forecasts made on 3–7 Dec resolve on 10–14 Dec, and the realized calibration is the centrepiece of the demo.

| # | When | Milestone | Definition of Done |
|---|---|---|---|
| M0 | 2 Dec eve | Scaffold & tooling (§17.1) | CI green; dev server shows tokens; agents/skills/MCP present |
| M1 | 2–3 Dec | **Data probe & go/no-go** (§6.7) | ADR 001 with numbers: DEX ids, dead-pool enumeration verdict, trades/range lookback, reserve reconstruction error, credits/pool; Plan A or B chosen |
| M2 | 3 Dec by 20:00 (protocol + M0 commit ~22:30 UTC, after the first pilot 24 h labels; ADR 001 follow-up) | **Forward pipeline live + protocol commit** | Protocol memo confirmed on mainnet; collector + decision points + predictions + commit batches running in prod for ≥ 6 h; model **M0** = cohort base rates from a mini-backfill (~500 pools) or logistic if ready; `/status` live; verifier verifies the first batch |
| M3 | 4–7 Dec | **Backfill + main model** | ~5k pools backfilled within budget; dataset exported; LightGBM M1 trained + calibrated; report.json; golden parity test green; model-critic PASS; `RA1\|model` memo for M1; engine switched to M1 |
| M4 | 6–9 Dec | **Core product** | `/t/:mint` complete (hero, sizing, slippage, drivers, cohort curve, Data X-ray, receipt); `/track-record`; `/api/*` per §12; fixtures mode works; judge pass #1 with score table |
| — | 9 Dec | **Scope freeze gate** | Decide cuts from §22.2 based on judge #1 and remaining time |
| M5 | 8–10 Dec | **Actions & wallet** | Blink GET/POST spec-valid, works on dial.to; in-app capped buy via wallet + /api/rpc; wallet view; OG images; Dialect registry application submitted; security-reviewer PASS |
| M6 | 10–13 Dec | **Polish & proof** | First 7-day batches resolved (from 10 Dec) → live reliability chart; `/cohorts`, `/method`; replay mode tested; README, methodology, model card; Lighthouse/axe budgets met; ui-reviewer PASS; judge pass #2 |
| M7 | 14 Dec | **Video & submission draft** | 3-min video recorded and uploaded (public link); submission answers drafted; X posts drafted |
| M8 | 15 Dec by 14:00 | **Submit** | Submitted on Superteam Earn; release-manager checklist all green; tag `v1.0.0` |
| Post | 16–31 Dec | Keep live, then replay | Collector keeps committing through judging (22 Dec). Before key expiry (31 Dec) switch to `MODE=replay` |

**Daily ritual:**
- **Morning:** check `/status` (credits, lag, committer balance) and fix red items first.
- **Evening:** draft a build-in-public post; commit; update the ADR log.

---

## 19. Demo video (≤ 3:00) — script & shots

| Time | Shot | Voice-over (draft) |
|---|---|---|
| 0:00–0:25 | `/track-record`: Solscan tab with a 3 Dec `RA1\|commit` memo → reliability diagram filling with resolved batches | "On December 3rd we wrote these forecasts to Solana — before anyone knew how they'd end. Here's what actually happened." |
| 0:25–0:50 | Side by side: a 0–100 rug score vs our probability | "Risk tools give you a score. A score isn't a probability, has no horizon, and never tells you if it was right. And screeners only show survivors — CoinGecko keeps the dead ones." |
| 0:50–1:50 | Paste a fresh token → `/t/:mint`: hero "74% within 7 days", cohort line, drivers, slippage curve, budget slider → "$50 risk → buy at most $73 · if it dies ≈ $68"; open Data X-ray on a number | "This token sits in a cohort where most tokens are dead within a week. For a fifty-dollar risk budget, the most you should put in is seventy-three. Every number shows its source." |
| 1:50–2:20 | Blink in X / dial.to → sign capped buy; then the wallet view ranking holdings by expected $ loss | "One click buys — capped at that size. Connect a wallet and see which holdings are most likely to cost you money this week." |
| 2:20–2:50 | Brier vs base rate & GT Score; terminal running `pnpm verify batch …` → OK | "Out of sample, here is how we compare with the base rate and GT Score. Anyone can verify every forecast with one command." |
| 2:50–3:00 | Logo, URL, "Data provided by CoinGecko · On-chain data by GeckoTerminal · built on Solana" | "Rug Actuary. The probability it dies, the price of being wrong, and the most you should put in." |

**Rules:**
- Use real numbers from the live system on recording day. If the model loses to a baseline, say it.
- Record at 1440p, cursor highlighted, no dead air. Caption burn-in for key numbers.

---

## 20. README structure
1. Title + one-line pitch + badges (CI, live site, latest commit tx).
2. 20-second GIF of the token page.
3. **Quick start (no keys):** `pnpm i && pnpm demo` → open `localhost:5173`.
4. What it does (5 bullets) + who it's for.
5. **How CoinGecko API is used:** table of endpoints → what each powers (from §6.2), budget/caching notes, attribution.
6. **How Solana is used:** mainnet Memo commitments (format, cadence, first protocol tx link), verifier, Blink, wallet connect, Jupiter-built capped buy.
7. Method in brief: scope, label, features (no look-ahead), model, calibration, evaluation; link to `/method` and `docs/protocol.md` (with its on-chain hash).
8. Results: backfill OOS metrics + forward committed track record (auto-generated table, per model hash) — including baselines.
9. Verify it yourself: `pnpm verify batch <id>` with sample output.
10. Architecture diagram (§3.1) and stack.
11. Full setup with keys: `.env.example`, Cloudflare resources, deploy.
12. **Built during the hackathon:** "All code in this repository was written from 1 Dec 2026." (true — fresh repo).
13. Limitations & honest caveats (soft death ≠ scam, scope, small forward sample, reserve reconstruction error).
14. Screenshots (2–4).
15. Credits & attribution; license (MIT).

---

## 21. Submission checklist (release-manager verifies each with evidence)
- [ ] Public GitHub repo; no secrets in history (gitleaks clean); `.env.example` present
- [ ] `pnpm i && pnpm demo` works on a clean machine in < 5 min (tested from a fresh clone)
- [ ] Live site up on the custom domain (or workers.dev), `MODE=live`, `/status` green
- [ ] README sections §20 complete; "How CoinGecko API is used" and "How Solana is used" present
- [ ] Attribution on every data view; our numbers labelled as estimates; "Not financial advice"
- [ ] ≥ 1 resolved 7-day batch shown with on-chain links; verifier passes on all batches
- [ ] Blink works on dial.to; Dialect registry status noted
- [ ] Video ≤ 3:00, public link, real numbers
- [ ] Earn form: repo link, video link, name + one-line pitch, CoinGecko role, Solana use, X handles, API feedback
- [ ] No forbidden claims anywhere (grep README/UI/video script)
- [ ] Judge agent final pass done; blockers fixed
- [ ] Credits remaining ≥ 120k for judging; committer balance ≥ 0.02 SOL
- [ ] Submitted by 15 Dec 14:00 Kyiv; confirmation screenshot saved

---

## 22. Risks, fallbacks, cut list

### 22.1 Risk register

| Risk | Signal | Fallback |
|---|---|---|
| Megafilter doesn't return dead historical pools | M1 survivorship check fails | Plan B (§6.7): forward-only data, 24h/72h heads + 7d as it matures; pitch centres on the committed track record |
| `trades/range` doesn't reach old pools | M1 #4 fails | Features from OHLCV + liquidity events only (F1-lite); document it |
| Model doesn't beat GT Score/base rate | report.json | Ship the best-calibrated model; say so; the value is calibration + sizing + proof |
| Credits burn faster than planned | `/status` > 80% of a category | Tighten scope filter, lower decision points to {1h, 24h}, extend caches, pause backfill |
| Jupiter free key limits (≈1 RPS) | 429s | Cache 15 s, queue builds, degrade "Buy capped" to Blink only |
| Dialect registry not approved in time | No unfurl on X | Demo via dial.to; state status in README |
| Committer tx failures | 3 failures | Retry next cycle; alert; batches stay `built` and are committed late with honest timestamps (window starts at block_time anyway) |
| CoinGecko key expiry (31 Dec) | — | Switch to `MODE=replay` on 30 Dec |
| Domain not ready | — | Use workers.dev; Blink icon URLs via `PUBLIC_BASE_URL` |
| Solo bandwidth | Milestone slips > 1 day | Apply the cut list |

### 22.2 Cut list (cut from the top first)
1. Light mode (keep dark only)
2. `/cohorts` page (keep the single cohort curve on the token page)
3. Wallet trades ("your entry vs now")
4. Home OG image (keep token OG)
5. In-app buy (keep the Blink)
6. 72h decision point (keep 1h/6h/24h)

**Never cut:**
- protocol + forward commits;
- verifier;
- the token page core;
- the sizing answer;
- Data X-ray;
- the README quick start.

---

## Appendix A — Package baseline (verify latest compatible versions with Context7 at M0)
- Runtime/tooling: `wrangler` (latest 4.x), `@cloudflare/vite-plugin`, `@cloudflare/vitest-pool-workers`, `@cloudflare/workers-types`, `turbo`, `@biomejs/biome`, `typescript` 5.x, `vitest`, `@playwright/test`, `fast-check`, `lefthook`.
- API/data: `hono`, `zod`, `drizzle-orm`, `drizzle-kit`.
- Frontend: `react@19`, `react-dom@19`, `@tanstack/react-router`, `@tanstack/router-plugin`, `@tanstack/react-query`, `tailwindcss@4`, `@tailwindcss/vite`, shadcn/ui (CLI), `recharts`, `motion`, `lucide-react`, `geist` (fonts), `sonner`.
- Solana: `@solana/kit` (7+), `@solana/kit-plugin-rpc`, `@solana/kit-plugin-wallet` (0.14+), `@solana/react` (7+), `@solana-program/memo`, `@solana-program/compute-budget`, `@solana-program/address-lookup-table` (if needed for ALT fetch).
- OG: Satori + `@resvg/resvg-wasm` (or `workers-og`) **[VERIFY]**.
- Python (`ml/`): `lightgbm`, `scikit-learn`, `polars`, `pyarrow`, `numpy`, `boto3`, `ruff`, `mypy`, `pytest`, `marimo`.

## Appendix B — Glossary
- **Soft death:** a price or liquidity collapse, or inactivity, within the window (label L1). Not a claim about intent.
- **t0 / s:** prediction time / label window start (= commit block time for forward forecasts).
- **LGD:** loss given death (cohort mean loss fraction for dead tokens).
- **S\*:** max position size such that expected loss ≤ risk budget.
- **Tail:** loss if the token dies (p90 LGD) at size S\*.
- **Batch:** set of predictions (commit) or outcomes (resolve) sealed by one Merkle root and one Memo.
