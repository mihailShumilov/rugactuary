# Rug Actuary

Survivorship-free risk pricing for long-tail Solana tokens: the probability a pool is in a soft-dead state within a
stated horizon, the price of being wrong, and the most you should put in.

Entry for **Long Tail** (CoinGecko API x Superteam), Trading & Financial Markets track.

- Live: <https://rugactuary.com> (production, `MODE=live`)
- Demo with synthetic, labelled fixtures: <https://rug-actuary-web-fixtures.mschumilow.workers.dev>
- Protocol, methodology, model cards: `docs/protocol.md`, `docs/methodology.md`, `docs/model-card-template.md`

> Status: work in progress, last updated 7 Dec 2026. Items marked **TODO** need real numbers or links from the live
> system. Nothing in this file is a result unless it cites a source (`report.json`, a committed batch, or a
> transaction). **No accuracy or calibration result exists yet and none is claimed.** The live model is M1 (since 7 Dec), the
> first trained model, for the 24 h head; its 72 h and 7-day heads are base-rate placeholders. The first 7-day outcomes
> resolve from 10 Dec.

### Live numbers (read from the public API on 4 Dec 2026, about 08:30 UTC)

Source: `GET https://rugactuary.com/api/status`, `/api/track-record`, `/api/cohorts`. These are counts, not
performance.

| Item | Value |
|---|---|
| Active model | M0 (baseline A, base rates), hash `8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f` |
| Commit batches on mainnet | 42 |
| Committed forecast records | 240 (80 decision points x 3 heads) |
| Resolve batches / resolved records | 0 / 0 (no outcome is known yet, so no Brier score exists) |
| Decision points | 87 done, 16,156 pending, 17,805 skipped (out of scope or not predicted) |
| Out of scope by reason | reserve below $25,000: 16,879; quote not wSOL/USDC: 210; activity: 70 |
| Predictable but not committed | no model at the time: 470; job error: 164; trades budget cap: 13; late: 1 |
| Cohort survival curves (`/api/cohorts`) | none yet (no cohort has 30 resolved rows) |
| CoinGecko credits spent since 2 Dec | 9,637 (collector 6,390 on 4 Dec so far, 3,106 on 3 Dec) |

<!-- TODO: badges (CI, live site, latest commit tx) once the repo is public -->
<!-- TODO: 20-second GIF of the token page -->

## Quick start (offline, no keys)

```bash
pnpm i
pnpm demo        # http://localhost:5173, MODE=fixtures, fully offline
```

`pnpm demo` serves the web app from a synthetic fixture pack (`fixtures/web/`, see `fixtures/README.md`). Every
token, pool, price, model and outcome in it is invented, and the UI says so. It needs no API keys and no network.
Requires Node >= 22 and pnpm 10.

Four demo mints for `/t/:mint` (the same ones work on the hosted demo):

| Mint | What it shows |
|---|---|
| `D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs` | trained model: full risk hero, capped sizing, drivers, graveyard |
| `J4apmk1DXYE2YY631fW1T1mD4We5wPPsAb625kvwaTtD` | base-rate model (no loss-given-death tail table, so no sizing and no buy) |
| `6ntwLhJZgz4DEASGDw3T2DzjdJFths6G7MWP1vEDQUte` | out of scope (reserve): the page shows the reason, not a number |
| `D3wGFjf4mk1uYzDorkLqzgGu9JsG5kv554bjgqApensW` | in scope but its forecast was skipped (committed too late): the page says no forecast was published |

Example: `http://localhost:5173/t/D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs`.

The fixtures run needs no keys and does not touch Solana or CoinGecko. The live site is the only place with real
forecasts.

## What it does

For a long-tail Solana pool in scope (PumpSwap or Meteora DAMM v2, reserve >= $25,000 at prediction time, see
`docs/protocol.md` section 2), Rug Actuary produces:

- a probability of **soft death** at three horizons (24 h, 72 h, 7 days);
- expected loss and the loss in a bad death (90th percentile), always shown together: the tail is never hidden
  behind the mean;
- an exit-slippage estimate for a given size;
- a maximum position size for a stated "max I can lose if it dies", exit slippage included;
- a public, verifiable forecast record: every forecast is committed to Solana mainnet before its outcome is known.

Soft death means a price collapse, a liquidity collapse or inactivity (definition in `docs/methodology.md`). It is
not a statement about intent, fraud or scams. All probabilities are shown as **Rug Actuary estimate**.

### Pages

| Route | Content |
|---|---|
| `/` | landing, mint search, "latest forecasts" board (`/api/latest`) |
| `/t/:mint` | risk hero (probability with horizon and cohort), sizing calculator, slippage curve, graveyard (cohort survival curve), red flags (drivers), data x-ray (source and timestamp of each number), receipts (the on-chain commit behind the forecast) |
| `/track-record` | committed batches, per head and per model hash: due, committed, skipped, resolved, Brier next to baselines, reliability diagram, the confirmatory test once it exists. On 4 Dec it shows counts only (0 resolved) |
| `/status` | collector and committer state, active model, decision points by state, CoinGecko credit spend |
| `/cohorts` | cohort survival curves (`/api/cohorts`); empty until a cohort has enough resolved rows |
| `/method` | the method in the app, mirroring `docs/methodology.md` |
| `/wallet` | paste an address (`/wallet#<address>`, `POST /api/wallet`) and see its token holdings ranked by expected loss |
| `/og/t/<mint>.png` | share card for a token page |
| `/blink/<mint>` | the token's Solana Action rendered as a Blink by this site (`/blink` takes a mint) |
| `/api/actions/size/<mint>` | Solana Action for a capped buy (see below) |

The methodology text is `docs/methodology.md`; the binding protocol is `docs/protocol.md`.

**Known flaw of the live model.** M0 is a base rate: every token in the same cell gets the same probability, and its
loss figures are too low for pools that die quietly or by losing liquidity (they keep their last traded price, so
they count as almost no loss). The token API returns this as a caveat and the page tells you not to use those loss
figures. See `docs/model-card-m0.md`.

### Sizing

Input: **"max I can lose if it dies" T** (1 to 1,000 USD) and an optional **"average loss I'm ok with" B**. The
size is `S* = max S <= min(T, S_cap)` such that the 90th-percentile loss stays within T and, if B is set, the
expected loss `EL(S*)` stays within B (ADR 005, revision 2). The page shows "in a bad death (90th pct) you lose"
next to the expected loss, never one without the other.

To be plain about it: **with T alone, the probability does not change the size.** `S*` equals `min(T, S_cap)`
whatever p is, because the most you can lose is what you put in. The probability shows in the expected-loss figure
and in the hero odds. Set B if you want p to shrink the size. Exit slippage is constant-product at the reserve
observed at `t0`; fees and rent are on top.

### Blink and capped buy

- `GET /actions.json` and `GET|POST /api/actions/size/:mint` implement Solana Actions (spec 2.4) for a capped buy;
  `/t/*` maps to the action.
- The buy is built from Jupiter `/swap/v2/build` (wSOL to the token, ExactIn, slippage bound 3%). The server returns
  an **unsigned** v0 transaction capped at `S*`; the user signs in their own wallet. The server never signs it.
- Jupiter's output is treated as untrusted. Before a transaction is returned the server checks: an instruction
  allowlist (only the Jupiter aggregator, System transfer to the taker's wSOL account, ATA create, SyncNative,
  CloseAccount); lookup tables read on-chain; no writable token account of the taker other than wSOL and the output
  account; a simulated balance delta within the cap plus rent and fees; the slippage floor; a SOL price
  cross-check (Jupiter vs the latest CoinGecko price in D1, within 3%); a 6 h staleness limit on the estimate; a
  live-price drift check (`market_moved` if the implied price is at or below half of the price at `t0`); and daily
  caps and rate limits. Details: `docs/decisions/008-blink-buy.md`.
- **No size cap, no buy.** With the base-rate model (no loss tail table) the buy is disabled and says why. The
  Blink then shows the probability but no buy buttons.
- Browser RPC goes through `/api/rpc`, a narrow proxy (three methods, same-origin only); the RPC key never reaches
  the browser.
- **Dialect Actions registry: not submitted yet.** dial.to, the public Blink client, is paused by its owner, so the
  Blink is shown on our own preview page, `https://rugactuary.com/blink/<mint>` (`/blink` takes a mint). It renders
  the public Action the way any Blink client does: it reads only the Action GET metadata and posts `{ account }` to
  the button links, then your wallet signs. Unfurling on X needs the registry (draft in
  `docs/release/dialect-registry.md`).

## Why survivorship-free

Screeners that list pools after the fact mostly list the ones that are still alive. We measured this on
CoinGecko's pool index (ADR 001, `docs/decisions/001-data-probe.md`): the number of pools per creation hour falls
from roughly 100-185 to roughly 25 between 168 h and 180 h of age, and what disappears is almost exactly the class
with reserve below $1 (PumpSwap, 69 -> 3 per hour). A 30-60 day window is therefore survivor-only and cannot be
used to train or evaluate a death model.

So models are not trained on backfilled history. The forward collector records every pool it discovers at creation
time, snapshots it at fixed decision points, and resolves the outcome from the pool's own state at the end of the
window, including pools that have been drained or delisted. A separate backfill (ADR 007) exists but is
**descriptive only**: it supplies cohort context and base rates labelled as lower bounds, is never committed, never
resolved by the resolver, and never trains a model (enforced in the training, export and model-loading code, with
tests). How delisted pools are labelled is in `docs/methodology.md`.

## How the forward track record works

1. **Collect.** A cron (`*/15`) discovers new pools, schedules decision points at creation + 1, 6, 24 and 72 h,
   snapshots each one (`t0`), and computes the F1 feature vector using only data with timestamp <= `t0`.
2. **Predict.** For each in-scope decision point, one record per head (24 h, 72 h, 168 h) is written with the
   probability, the frozen baseline probabilities, the SHA-256 of the feature vector and the model hash. Records are
   built under a model hash only after a confirmed memo names that hash.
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

### Evaluation protocol P1

The evaluation protocol (`docs/protocol.md`, frozen text) is committed on-chain by its SHA-256 before any scored
forecast.

- Protocol commit transaction: <!-- PROTOCOL_TX -->[`3SQB1FSC…`](https://solscan.io/tx/3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8) (slot 477103145, 3 Dec 2026 20:21 UTC; memo `RA1|protocol|7b0d0bd9…|8d82a067…`, M0 model hash `8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f`)
- Protocol sha256: `sha256sum docs/protocol.md` (recorded with the transaction above).
- **One confirmatory test**, at **2026-12-15 00:00 UTC**: delta-Brier of the model against baseline A (the committed
  `p_a`) on the same rows, primary head 72 h with a fixed 24 h fallback if the 72 h rows miss the minimum sample.
  Only non-rates model hashes and only heads that are not `baseline_a` count. The 95% interval is the wider of the
  pool bootstrap and the commit-day bootstrap. "Beats baseline A" means the upper bound is below 0. Everything
  else is descriptive.
- **M0** is the frozen base-rate predictor (baseline A), built from a pilot cohort and frozen on 3 Dec (about
  20:05 UTC). **M0.1** (`3df0c0342c7e…`, 72 h table from the pilot 72 h labels, 7-day head a copy of it) replaced M0 for new records on 7 Dec 2026, one day late: the protocol set 6 Dec 16:00 UTC. Its `RA1|model` memo confirmed at 06:04:30 UTC on 7 Dec (slot 478478582, [tx](https://solscan.io/tx/4hgboArusjQWNWtG5qPuVDFP8nLLDLfGeG5mebyy39zNdfFfLBDxLj3hK9Sb6PtaAJnWRDRNGmNu8fcqU4eYhnEq)). The delay is a declared deviation, recorded in the hashed model card (`card.m01`, docs/decisions/data/m0.1/): the inputs depend only on windows closed before the cutoff, labels were fetched on 7 Dec, LGD and survivor loss are M0's unchanged. 819 records in 57 batches were committed under M0 between 6 Dec 16:00 UTC and the memo; they stay attributed to M0.
  **M1** (`44d2bbbbf0ac…`, ADR 010, docs/decisions/data/m1/), the first trained model, replaced M0.1 for new records on 7 Dec 2026: LightGBM + isotonic for the 24 h head (train 202 rows, calibration 195 rows with 5 survivals, validation empty so "not yet evaluable"); its 72 h and 7-day heads are baseline A placeholders. Its `RA1|model` memo confirmed on 7 Dec (slot 478508939, [tx](https://solscan.io/tx/2MeZFYXRFSDsRLdjPKAtrZkgcdsyvCr9e4Ufg4PUG2zMUmn4pG9c3h8UPP8Cg2i5wQCDo8igMCJHH5e9d5qartKA)). Most pools get p = 0.999 (shown as ≥98%). M2 is pre-declared for 9 Dec 12:00 UTC with a validation fold; no trained 72 h head is attempted before 15 Dec, so the confirmatory test is expected to use the 24 h fallback.
- A guard (ADR 009) stops the active model from reverting to a rates model, or a trained head from reverting to
  baseline A, before the analysis time; every committed `model.json` must verify or the result is reported as a
  protocol failure, not as "not evaluable".

Any change to scope, label, features or protocol is a new version with a new commit; earlier forecasts stay
attributed to the version they were made under.

## Verify it yourself

Setup: `pnpm i` once. The commands read the public batch files and Solana mainnet; no keys are needed.

```bash
pnpm verify batch <batch_id>                       # recompute the root, check the memo, check t0 <= block_time <= t0 + 3600
pnpm verify proof <batch_id> <pool> <h>            # inclusion proof for one forecast (h = 24, 72 or 168)
pnpm verify outcomes <resolve_batch_id> --deep     # recompute outcomes root and Brier, and the referenced commit batches
pnpm verify all --since 2026-12-03 --committer <address>
```

Global options: `--rpc <url>` (default public mainnet RPC), `--base-url <PUBLIC_BASE_URL>`, `--committer <address>`,
`--protocol-sig <signature>` (checks each commit's `p=` against the on-chain protocol memo), `--json`. Per-command
`--sig <signature>` overrides the transaction looked up from the public manifest. Exit code 0 = verified, 1 = a
check failed, 2 = error. Sample output, first live commit batch (3 Dec 2026), checked against a public RPC:

```text
$ pnpm verify batch c-2026-12-03T21:00Z-8d82a067 --rpc https://api.mainnet-beta.solana.com --base-url https://rugactuary.com
OK   batch c-2026-12-03T21:00Z-8d82a067
  pass  records_are_predictions_of_batch
  pass  tx_succeeded
  skip  fee_payer_is_committer  (not checked (pass --committer))
  pass  commit_memo_present
  pass  root_matches_memo  (e2220275b933528bf1298e3c65d875b8c8aede8e8ad925920d6ddef04e0e0f1e vs e2220275b933528bf1298e3c65d875b8c8aede8e8ad925920d6ddef04e0e0f1e)
  pass  n_matches_memo  (3 vs 3)
  pass  model_matches_memo  (8d82a06770da)
  skip  protocol_matches_onchain_protocol_memo  (not checked (pass --protocol-sig or use `all`))
  pass  commit_window  (t0 <= 1796330770 <= t0 + 3600 violated by 0)
  url: https://rugactuary.com/public/batches/c-2026-12-03T21:00Z-8d82a067.jsonl
  n: 3
  root: e2220275b933528bf1298e3c65d875b8c8aede8e8ad925920d6ddef04e0e0f1e
  tx_sig: 5wHcJyV7tu43T4m8AA4zzqp5n7VHbU5YMnB6XojETuFn9u2u56BUJTJc8iR2KoqeqV5mimr1bBGfGY83FvN4uznf
  slot: 477110055
  block_time: 1796330770
  memo: RA1|commit|c-2026-12-03T21:00Z-8d82a067|e2220275b933528bf1298e3c65d875b8c8aede8e8ad925920d6ddef04e0e0f1e|n=3|m=8d82a06770da|p=7b0d0bd93e70
  protocol12: 7b0d0bd93e70
  window_violations: 0
```

## Architecture

```text
Cloudflare Worker "engine"                      Cloudflare Worker "web" (Vite + React SPA + Hono)
  cron */15  collector -> Queue -> PoolJob        /api  /actions (Blink)  /api/buy  /api/rpc proxy
  cron hourly resolver (minute 7)                   |
  cron daily 03:40 UTC stats, metrics, export       |
  CoinGeckoGate (Durable Object, credit budget)     |
  committer (Memo txs, the only server-side signer) |
        |                                           |
   D1 (Drizzle)  R2 RAW / PUBLIC  ------------------+
        |
   CoinGecko API (only via packages/coingecko -> CoinGeckoGate)         Solana mainnet (Memo)
```

| Path | Role |
|---|---|
| `apps/engine` | cron, queues, CoinGeckoGate DO, collector, pool-job consumer, predictor, committer, resolver, backfill workflow (descriptive) |
| `apps/web` | SPA and Hono Worker: `/api`, `/actions` (Blink), `/api/buy`, `/api/rpc` proxy |
| `packages/core` | pure TypeScript: features, scope, labels, model inference, sizing, slippage, merkle, JCS, metrics, confirmatory test |
| `packages/coingecko` | the only CoinGecko client |
| `packages/solana` | memo, transaction assembly (`@solana/kit`), actions, verification |
| `packages/db` | Drizzle schema |
| `ml/` | Python (uv) offline training and evaluation: `rugml {pull,train,evaluate,export,golden}` |
| `tools/verifier` | public verifier CLI |
| `tools/probe` | data probe and M0 estimator scripts |

Full spec: `docs/BUILD_SPEC.md`. Decisions: `docs/decisions/`.

## How CoinGecko API is used

All calls go through one client (`packages/coingecko`) and one rate and credit gate (`CoinGeckoGate`, a Durable
Object). A CI check (`pnpm check:cg-direct`) fails if anything else calls the API. The endpoints the engine calls
today:

| Endpoint | What it powers |
|---|---|
| `megafilterPools` | discovery of new PumpSwap and Meteora DAMM v2 pools (`sort=pool_created_at_desc`, plus a `rwa_stock` pass) |
| `poolsMulti` | decision-point snapshots (reserve, price, volume) and the end-of-window pool observation |
| `poolTradesRange` | point-in-time features, the activity scope check, `price_t0` |
| `poolOhlcv` | outcome labels (price path, inactivity) with forward-fill after the last trade |
| `tokenInfo` | developer address, launchpad fields, GT Score at `t0` (baseline C) |
| `liquidityEvents` | LP add and remove features |
| `simplePriceSol` | SOL/USD, one call per collector tick, stored in D1 as the cross-check for the buy's SOL price |

The client registry has more entries (pool, top holders, wallet balances, `onchainTokenPrice`, `dexesList`); they
are defined and tested but not called by the engine, and spend no credits.

Budgets: credits are budgeted per category (probe, collector, resolver, ui, backfill) with a hard cap
(`CG_CREDIT_HARD_CAP` 400,000), a daily soft cap (`CG_DAILY_SOFT_CAP` 30,000), a per-minute limit and a reserve kept
for judging. Observed collector spend was 3,106 credits on 3 Dec and 6,390 on 4 Dec by about 08:30 UTC (`/api/status`); it will
rise once decision points are resolved at full load (the pre-launch estimate in ADR 002 is about 7,100 per day, with
wide uncertainty). Live figures are on `/status`; **TODO: record the figure at submission**.

## How Solana is used

- Mainnet Memo commitments for the protocol, model hashes, forecast batches and outcome batches (formats above),
  sent by a dedicated committer key through `@solana/kit`. The committer is the only server-side signer.
- A public verifier CLI that recomputes roots from public batch files and checks them against the transaction.
- A Solana Action (Blink) and an in-app button that build **unsigned** Jupiter swap transactions capped at the
  computed maximum size; wallet connect through `@solana/kit-plugin-wallet` and `@solana/react`. A `RA1|buy|...`
  memo in the transaction records the estimate and the cap. The server never signs a user transaction.
- No `@solana/web3.js` v1 and no wallet-adapter.

## Method in brief

Scope, label L1, features F1 (no look-ahead), models A / B / Main, calibration and the pre-registered confirmatory
test are described in `docs/methodology.md`; the binding text is `docs/protocol.md`.

## Results

**None yet (4 Dec 2026): 0 outcomes resolved, 0 resolve batches.** To be generated from `report.json` and the committed batches, per head and per model hash, with
baselines A, B and C shown next to the model. Until then no accuracy or calibration result is claimed anywhere.

| Head | Model hash | Rows | Pools | Deaths | Brier | Brier A | Brier B | Brier C | Status |
|---|---|---|---|---|---|---|---|---|---|
| 24 h | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO |
| 72 h (primary) | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO |
| 168 h | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | not yet evaluable before 15 Dec |

Confirmatory test (15 Dec 00:00 UTC): **TODO, not run yet.** If the model does not beat baseline A, this README
says so, with the interval and the sample size.

## Limitations

- **M0 is a placeholder predictor.** M0 is baseline A (frozen base rates). Its 24 h head comes from a pilot cohort;
  its 72 h and 7-day heads are copies of the 24 h table and are expected, not guaranteed, to understate those rates
  (protocol section 5). The 7-day number is not an estimate of the 7-day rate until a model trained on 7-day labels
  exists.
- **No sizing or buy with a base-rate model.** A rates model has no loss-given-death tail table, so the page shows
  "sizing available with the first trained model" and the Blink has no buy buttons until a trained model is active.
- **The 7-day head cannot be validated out of sample before 15 Dec.** Collection started on 3 Dec, so 7-day
  windows only begin to close around 10 Dec. A head with fewer than 100 validation pools is reported as "not yet
  evaluable".
- **Small samples.** A metric is published as a result only with >= 200 resolved rows from >= 100 pools with >= 20
  deaths and >= 20 survivals. Otherwise it is labelled "insufficient sample". Current sample sizes (4 Dec 2026): 0 resolved rows, so every head reads "no data".
- **Pilot deviations.** The M0 24 h table was estimated on a pilot cohort with declared deviations from L1
  (protocol section 5): narrower activity screen, `price_ref` from the latest price at capture, no majors
  denylist, one OHLCV attempt.
- **Out-of-sample status:** none yet, nothing is resolved (the confirmatory test runs on 15 Dec 00:00 UTC). If the model does not beat
  baseline A, this README will say so.
- **Population.** Only pools that megafilter lists at creation, on two DEXes, with reserve >= $25,000 and >= 20
  trades in 6 h. No Raydium or Orca. Out-of-scope tokens get no probability.
- **Soft death is not a scam label.** Price, liquidity and inactivity rules only. A pool can die for benign reasons
  and a rug can stay alive.
- **No reserve reconstruction.** Reserves are observed forward only; the trade-flow reconstruction missed its
  target (median absolute error 83%, ADR 001).
- **Sizing assumptions.** Slippage is constant-product at the reserve at `t0`, split half and half between the two
  sides; the buy drift check can read price but not live reserve in the web Worker.
- **Residual buy-guard risks** (ADR 008): daily caps are check-then-count, and only the owner field of token
  accounts is checked on swap accounts.
- **Not submitted to the Dialect registry yet.**
- **M0 loss figures are not usable.** See "Known flaw of the live model" above and `docs/model-card-m0.md`.
- **Wallet view** ranks holdings by the M0 expected loss, so it inherits the M0 limits above.
- Not financial advice.

## Built during the hackathon

All code in this repository was written from 1 Dec 2026 (fresh repository): collector, feature code, models,
committer, verifier and web app.

## Full setup with keys

Environment variables are documented in `.env.example` (names only). Local values go in `apps/<app>/.dev.vars`
(gitignored). Production secrets are set with `wrangler secret put`.

```bash
pnpm dev                 # web (Vite + Worker)
pnpm dev:engine          # engine Worker with --test-scheduled
pnpm lint && pnpm typecheck && pnpm test && pnpm test:workers
pnpm e2e                 # Playwright against the fixtures demo
cd ml && uv run pytest   # offline ML
```

Cloudflare resources (D1, R2, Queues, Durable Object) and deploy steps: BUILD_SPEC sections 15 and 17.2.

## Screenshots

TODO: 2-4 screenshots or GIFs (token page, track record, wallet view, verifier run).

## Credits and attribution

Data provided by [CoinGecko](https://www.coingecko.com/en/api). On-chain data provided by GeckoTerminal.
Probabilities and sizing are **Rug Actuary estimates**, not CoinGecko data. Not financial advice.

License: [MIT](LICENSE). Copyright (c) 2026 Mihail Shumilov.
