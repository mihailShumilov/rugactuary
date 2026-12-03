# Rug Actuary

Survivorship-free risk pricing for long-tail Solana tokens: the probability a pool is in a soft-dead state within a
stated horizon, the price of being wrong, and the most you should put in.

Entry for **Long Tail** (CoinGecko API x Superteam), Trading & Financial Markets track.

> Status: work in progress. This README is a draft written from the repository state of 3 Dec 2026. Items marked
> **TODO** need real numbers or links from the live system before submission. Nothing in this file is a result
> unless it cites a source (report.json, a committed batch, or a transaction).

<!-- TODO: badges (CI, live site, latest commit tx) once they exist -->
<!-- TODO: 20-second GIF of the token page -->

## Quick start (offline, no keys)

```bash
pnpm i
pnpm demo        # http://localhost:5173, MODE=fixtures, fully offline
```

`pnpm demo` serves the web app from the fixture pack in `fixtures/` (see `fixtures/README.md`; TODO: the recorded pack is not committed yet, verify before submission). It needs
no API keys and no network. Requires Node >= 22 and pnpm 10.

## What it does

For a long-tail Solana pool in scope (PumpSwap or Meteora DAMM v2, reserve >= $25,000 at prediction time, see
`docs/protocol.md` section 2), Rug Actuary produces:

- a probability of **soft death** at three horizons (24 h, 72 h, 7 days);
- expected loss and loss-if-dead, shown together (tail loss is never hidden behind the mean);
- an exit-slippage estimate for a given size;
- a maximum position size for a stated loss budget, exit slippage included;
- a public, verifiable forecast record: every forecast is committed to Solana mainnet before its outcome is known.

Soft death means a price collapse, a liquidity collapse or inactivity (definition in `docs/methodology.md`). It is
not a statement about intent, fraud or scams. All probabilities are shown as **Rug Actuary estimate**.

Implementation status of each output is tracked in `docs/release/checklist.md`.

## Why survivorship-free

Screeners that list pools after the fact mostly list the ones that are still alive. We measured this on
CoinGecko's pool index (ADR 001, `docs/decisions/001-data-probe.md`): the number of pools per creation hour falls
from roughly 100-185 to roughly 25 between 168 h and 180 h of age, and what disappears is almost exactly the class
with reserve below $1 (PumpSwap, 69 -> 3 per hour). A 30-60 day window is therefore survivor-only and cannot be
used to train or evaluate a death model.

So we do not backfill. The forward collector records every pool it discovers at creation time, snapshots it at fixed
decision points, and resolves the outcome from the pool's own state at the end of the window, including pools that
have been drained or delisted. How delisted pools are labelled is in `docs/methodology.md`.

## How the forward track record works

1. **Collect.** A cron (`*/15`) discovers new pools, schedules decision points at creation + 1, 6, 24 and 72 h,
   snapshots each one (`t0`), and computes the F1 feature vector using only data with timestamp <= `t0`.
2. **Predict.** For each in-scope decision point, one record per head (24 h, 72 h, 168 h) is written with the
   probability, the frozen baseline probabilities, the SHA-256 of the feature vector and the model hash.
3. **Commit.** Records are batched, ordered and merkleized (RFC 8785 canonical JSON, sha256 leaves). The batch
   file is published to public storage and the Merkle root is written to Solana mainnet in a Memo. The window of
   each forecast starts at the block time of that confirmed transaction; forecasts are never backdated, and a record
   that cannot be committed within an hour of `t0` is skipped and counted.
4. **Resolve.** At the end of each window the resolver labels each record from CoinGecko OHLCV and a pool
   observation, and commits an outcomes root plus the batch Brier score in a resolve Memo.

Memo formats (BUILD_SPEC section 9.2):

```text
RA1|protocol|<protocol_sha256>|<model_hash>
RA1|commit|<batch_id>|<merkle_root>|n=<count>|m=<model_hash_12>|p=<protocol_sha256_12>
RA1|resolve|<resolve_batch_id>|<outcomes_root>|n=<count>|brier=<x.xxxx>|for=<commit_batch_ids_hash_12>
RA1|model|<model_hash>|<prev_model_hash_12>
```

The evaluation protocol (`docs/protocol.md`) is itself committed on-chain by its SHA-256 before any scored
forecast. Protocol commit transaction: **TODO (link after the protocol memo is sent)**. Protocol sha256: **TODO**.
Any change to scope, label, features or protocol is a new version with a new commit; earlier forecasts stay
attributed to the version they were made under.

## Verify it yourself

```bash
pnpm verify batch <batch_id>                       # recompute the root, check the memo, check t0 <= block_time <= t0 + 3600
pnpm verify proof <batch_id> <pool> <h>            # inclusion proof for one forecast
pnpm verify outcomes <resolve_batch_id> --deep     # recompute outcomes root and Brier, and the referenced commit batches
pnpm verify all --since 2026-12-03 --committer <address>
```

Options: `--rpc <url>` (default public mainnet RPC), `--base-url <PUBLIC_BASE_URL>`, `--committer <address>`,
`--json`. Exit code 0 = verified, 1 = a check failed, 2 = error. Sample output: **TODO (paste real output from the
first confirmed batch)**.

## Architecture

```text
Cloudflare Worker "engine"                      Cloudflare Worker "web" (Vite + React SPA + Hono)
  cron */15  collector -> Queue -> PoolJob        /api  /actions (Blink)  /og  /api/rpc proxy
  cron hourly resolver                              |
  CoinGeckoGate (Durable Object, credit budget)     |
  committer (Memo txs, the only server-side signer) |
        |                                           |
   D1 (Drizzle)  R2 RAW / PUBLIC  ------------------+
        |
   CoinGecko API (only via packages/coingecko -> CoinGeckoGate)         Solana mainnet (Memo)
```

| Path | Role |
|---|---|
| `apps/engine` | cron, queues, CoinGeckoGate DO, collector, pool-job consumer, committer, resolver |
| `apps/web` | SPA and Hono Worker: `/api`, `/actions` (Blink), `/og`, `/api/rpc` proxy |
| `packages/core` | pure TypeScript: features, scope, labels, model inference, sizing, slippage, merkle, JCS, metrics |
| `packages/coingecko` | the only CoinGecko client |
| `packages/solana` | memo, transaction assembly (`@solana/kit`), actions, verification |
| `packages/db` | Drizzle schema |
| `ml/` | Python (uv) offline training and evaluation: `rugml {pull,train,evaluate,export,golden}` |
| `tools/verifier` | public verifier CLI |
| `tools/probe` | data probe and M0 estimator scripts |

Full spec: `docs/BUILD_SPEC.md`. Decisions: `docs/decisions/`.

## How CoinGecko API is used

All calls go through one client and one rate/credit gate. Endpoints (BUILD_SPEC section 6.2):

| Endpoint | What it powers |
|---|---|
| `megafilterPools` | discovery of new PumpSwap and Meteora DAMM v2 pools (`sort=pool_created_at_desc`) |
| `poolsMulti` | decision-point snapshots (reserve, price, volume) and the end-of-window pool observation |
| `poolTradesRange` | point-in-time features, activity scope check, `price_t0` |
| `poolOhlcv` | outcome labels (price path, inactivity) with forward-fill after the last trade |
| `tokenInfo` | developer address, launchpad signals, GT Score at `t0` (baseline C) |
| `liquidityEvents` | LP add/remove features |
| `dexesList` | DEX ids (`pumpswap`, `meteora-damm-v2`), verified in ADR 001 |
| `simplePriceSol`, `onchainTokenPrice` | USD to SOL for sizing; batch prices |

Credits are budgeted per category (probe, collector, resolver, ui) with a hard cap and a reserve kept for judging;
live usage is shown on `/status` (TODO: real usage figures at submission). The collector's credit estimate is in
ADR 002.

## How Solana is used

- Mainnet Memo commitments for the protocol, model hashes, forecast batches and outcome batches (formats above),
  sent by a dedicated committer key through `@solana/kit`.
- A public verifier CLI that recomputes roots from public batch files and checks them against the transaction.
- Planned (status in the checklist): a Solana Action (Blink) and an in-app button that build **unsigned** Jupiter
  swap transactions capped at the computed maximum size; wallet connect via `@solana/react`. The server never
  signs user transactions.

## Method in brief

Scope, label L1, features F1 (no look-ahead), models A / B / Main, calibration and the pre-registered confirmatory
test are described in `docs/methodology.md`; the binding text is `docs/protocol.md`.

## Results

**TODO.** To be generated from `report.json` and the committed batches, per head and per model hash, with
baselines A, B and C shown next to the model. Until then no accuracy or calibration result is claimed anywhere.

## Limitations

- **M0 is a placeholder predictor.** M0 is baseline A (frozen base rates). Its 24 h head comes from a pilot cohort;
  its 72 h and 7-day heads are copies of the 24 h table and are expected, not guaranteed, to understate those rates
  (protocol section 5). The 7-day number is not an estimate of the 7-day rate until a model trained on 7-day labels
  exists.
- **The 7-day head cannot be validated out of sample before 15 Dec.** Collection started on 3 Dec, so 7-day
  windows only begin to close around 10 Dec. A head with fewer than 100 validation pools is reported as "not yet
  evaluable".
- **Small samples.** A metric is published as a result only with >= 200 resolved rows from >= 100 pools with >= 20
  deaths and >= 20 survivals. Otherwise it is labelled "insufficient sample". Current sample sizes: **TODO**.
- **Pilot deviations.** The M0 24 h table was estimated on a pilot cohort with declared deviations from L1
  (protocol section 5): narrower activity screen, `price_ref` from the latest price at capture, no majors
  denylist, one OHLCV attempt.
- **Out-of-sample status:** **TODO** (the confirmatory test runs on 15 Dec 00:00 UTC; see methodology). If the model
  does not beat baseline A, this README will say so.
- **Population.** Only pools that megafilter lists at creation, on two DEXes, with reserve >= $25,000 and >= 20
  trades in 6 h. No Raydium or Orca. Out-of-scope tokens get no probability.
- **Soft death is not a scam label.** Price, liquidity and inactivity rules only. A pool can die for benign reasons
  and a rug can stay alive.
- **No reserve reconstruction.** Reserves are observed forward only; the trade-flow reconstruction missed its
  target (median absolute error 83%, ADR 001).
- Not financial advice.

## Built during the hackathon

All code in this repository was written from 1 Dec 2026 (fresh repository): collector, feature code, models,
committer, verifier and web app.

## Full setup with keys

Environment variables are documented in `.env.example` (names only). Local values go in `apps/<app>/` dev vars
files (gitignored). Production secrets are set with `wrangler secret put`.

```bash
pnpm dev                 # web (Vite + Worker)
pnpm dev:engine          # engine Worker with --test-scheduled
pnpm lint && pnpm typecheck && pnpm test && pnpm test:workers
pnpm e2e                 # Playwright against `pnpm demo`
cd ml && uv run pytest   # offline ML
```

Cloudflare resources (D1, R2, Queues, Durable Object) and deploy steps: BUILD_SPEC sections 15 and 17.2.

## Screenshots

TODO: 2-4 screenshots or GIFs (token page, track record, verifier run).

## Credits and attribution

Data provided by [CoinGecko](https://www.coingecko.com/en/api). On-chain data provided by GeckoTerminal.
Probabilities and sizing are **Rug Actuary estimates**, not CoinGecko data. Not financial advice.

License: TODO (placeholder; MIT is the planned license, pending the owner's decision).
