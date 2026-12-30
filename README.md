# Rug Actuary

Survivorship-free risk pricing for long-tail Solana tokens: the probability a pool is in a soft-dead state within a
stated horizon, the price of being wrong, and a position size that caps what you lose if it dies (the cap is your
choice; it does not use the probability unless you also set an average-loss limit, see Sizing).

Entry for **Long Tail** (CoinGecko API x Superteam), Trading & Financial Markets track.
**Result (22 Dec 2026): 4th place** in the track ([submission](https://superteam.fun/earn/feed/submission/f73fd920-b844-4a16-89d9-7ccd4d94b672)).

- Live: <https://rugactuary.com> (production, `MODE=live`)
- Demo with synthetic, labelled fixtures: <https://rug-actuary-web-fixtures.mschumilow.workers.dev>
- Protocol, methodology, model cards: `docs/protocol.md`, `docs/methodology.md`, `docs/model-card-template.md`

> Status: last updated 22 Dec 2026. Nothing in this file is a result unless it cites a source
> (`report.json` via `/api/track-record`, a committed batch, or a transaction). **The pre-registered confirmatory test
> ran on 15 Dec 2026: M1 beats baseline A on the 24 h fallback head** (ΔBrier −0.022, 95% CI −0.028 to −0.015,
> 2,467 rows from 1,935 pools; result hash committed on-chain). That is the only comparison claim made; M1 is not
> shown to beat the logistic baseline B, and no general claim of accuracy is made. See "Confirmatory test result".
> M1 was live from 7 to 16 Dec. Since 16 Dec a **nightly retrained model** is live, a new one each day. The test verdict
> is about M1 only and does not carry over to the nightly models. Only the 24 h head is trained; the 72 h and 7-day heads
> are base-rate placeholders.

### Live numbers (read from the public API on 22 Dec 2026, 19:53 UTC)

Source: `GET https://rugactuary.com/api/status`, `/api/track-record`, `/api/model-runs`. These are counts, not performance.

| Item | Value |
|---|---|
| Active model | nightly model `N-2026-12-22`, hash `e2b74ce846052b952a7bda69fa2b38aa2537086ab0a614ea08da776bb3340ea0` (changes daily; every hash is listed on `/track-record`) |
| Nightly builds since 16 Dec | 7 built, 7 passed the release gate, 7 activated (`/api/model-runs`) |
| Commit batches on mainnet | 1,815 |
| Resolve batches on mainnet | 1,099 |
| Committed forecast records | 24,117 (one per head: 24 h, 72 h, 7 d) |
| Resolved records | 19,768: 24 h 7,683 (6,956 dead, 727 alive), 72 h 6,913 (6,634 dead, 279 alive), 7 d 5,172 (5,087 dead, 85 alive) |
| Decision points | 8,043 done, 26,697 pending, 440,656 skipped (out of scope or not predicted) |
| CoinGecko credits spent since 2 Dec | 265,922 in total |


![Token page with the level record, then the capped buy stopping at the wallet prompt](docs/img/demo.gif)

The token page shows how the stated level has done so far. The buy is a Solana Action. A demo wallet stops it at the
signing prompt, so nothing is signed or sent.

**Pitch video (1:46):** https://youtu.be/HxR8NcT6V_o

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
| `/t/:mint` | for a token with no forecast (untracked or brand new) a "first look": live pool facts, a scope checklist and the cohort base rate, labelled "not a forecast"; for a forecast token: risk hero (probability with horizon and cohort), sizing calculator, slippage curve, graveyard (cohort survival curve), red flags (drivers), data x-ray (source and timestamp of each number), receipts (the on-chain commit behind the forecast) |
| `/track-record` | committed batches, per head and per model hash: due, committed, skipped, resolved, Brier with interval, reliability diagram, the confirmatory test result; "insufficient sample" where the protocol minimum is not met |
| `/builders` | resolution-oracle feed: every forecast as a yes/no question with its committed outcome (`GET /api/markets`), with how to settle against it and verify it |
| `/status` | collector and committer state, active model, decision points by state, CoinGecko credit spend |
| `/cohorts` | cohort survival curves (`/api/cohorts`); empty until a cohort has enough resolved rows |
| `/method` | the method in the app, mirroring `docs/methodology.md` |
| `/wallet` | paste an address (`/wallet#<address>`, `POST /api/wallet`) and see its token holdings ranked by expected loss |
| `/og/t/<mint>.png` | share card for a token page |
| `/blink`, `/blink/<mint>` | Blink preview: the token's Solana Action rendered by this site (`/blink` takes a mint) |
| `/api/actions/size/<mint>` | Solana Action for a capped buy (see below) |

The methodology text is `docs/methodology.md`; the binding protocol is `docs/protocol.md`.

**Known flaws of the live model.** Since 16 Dec the live model is retrained every night under ADR 012
(`docs/decisions/012-nightly-retrain.md`). Read these before using any number:

- **The confirmatory verdict does not cover it.** The 15 Dec test was about M1's records. No comparison claim is made for
  any nightly model.
- **A passed gate is not evidence of skill.** The gate asks for at least 5 distinct calibrated 24 h levels below 0.98,
  among other checks. Building every night is a repeated attempt, so some nights can pass partly by chance. Every build
  is public at `GET /api/model-runs`, passed or not.
- **Validation is always "insufficient sample" so far.** Each nightly validation fold has about 110 to 120 rows with 5 to
  10 survivals; the minimum is 200 rows with 20 per class. Consecutive folds overlap, so they are never pooled.
- **Little data per level.** The 22 Dec model trained on 5,152 rows and calibrated on 1,227 rows with 85 survivals. It has
  10 levels below 0.98, some resting on few rows. The per-level record on token pages ("so far at this level") restarts
  with each new hash, so it is usually empty.
- **Most pools still get a very high probability.** In the latest 200 resolved 24 h questions (22 Dec), 166 had
  a forecast at or above 95%. For those pools the number says little beyond the base rate.
- **The 72 h and 7-day heads are baseline A placeholders** (base rates per DEX and pool age), not trained estimates. Training them needs a new ADR.
- Loss figures from base-rate models were too low for pools that die quietly (they keep their last traded price, so
  they count as almost no loss); the token API returns that as a caveat. See `docs/model-card-m0.md`.

**Earlier models.** They keep their own records on `/track-record`:

- **M1** (live 7 to 16 Dec, ADR 010, `docs/decisions/010-m1-first-trained-model.md`) was the first trained model and the
  one in the confirmatory test. Its 24 h head was trained on **202 rows** and calibrated on **195 rows with 5 survivals**,
  with an empty validation fold. **Below 98% its levels did not separate risk** (12 Dec export, interim, descriptive;
  levels with one or two records left out):

  | Stated | Dead / resolved | Observed |
  |---|---|---|
  | 99.9% | 1,465 / 1,493 | 98% |
  | 83% | 49 / 110 | 45% |
  | 20% | 30 / 84 | 36% |

- **M2 was not built.** It was pre-declared for 9 Dec, but its cut rule found no qualifying cuts (ADR 002 operations log).
- **M3 was built and not released** (ADR 011, `docs/decisions/011-m3-and-nightly-retrain.md`). It had 4 levels below 0.98
  on 12 Dec and the gate, fixed on 10 Dec, needs 5. The failed model is in `docs/decisions/data/m3/`.
- **The nightly rule was written after M3 failed.** ADR 012 keeps the gate and changes the cut rule (`cal20pct`). It was
  published on 12 Dec, before any model was fitted under it.

### What "dead" means

The label (L1, `docs/methodology.md` section 4) is: **price collapse, or reserve collapse, or inactivity**. A pool
that goes quiet is dead even if the token still trades somewhere else, and sometimes even with the price up. In the
latest 200 resolved 24 h questions (`GET /api/markets?state=resolved&h=24&limit=200`, read 22 Dec 2026 about 19:55 UTC), **175
were deaths, and 143 of those 175 were inactivity** (`outcome.death_reason` = `inactive`), 32 were price, 25 were alive.
Death is not loss: a pool that stops trading usually leaves you holding a token you can still sell at about the last
price, which is why the expected loss on the site is much lower than P(dead). The tail loss is shown next to it for
that reason. It is not a statement about intent, fraud or scams.

### For builders: resolution feed

`/builders` and `GET /api/markets?state=open|resolved&h=24|72|168&limit=N&cursor=...` (no key, CORS open; also
`offset_h`, `min_offset_h`, `max_p` filters) list every forecast as a yes/no question: committed probability, the
commit and the outcome with its resolve batch. A market settles YES when the outcome says `died`, NO when not,
void when `unresolvable`; settle only on outcomes in a confirmed resolve batch and check it with
`pnpm verify outcomes <resolve_batch_id>`. Outcomes are our label L1 applied to CoinGecko data, not an on-chain fact:
verifiable, not trustless. `examples/settle-market.ts` is a working settlement consumer: for each resolved question it
proves the committed prediction against its `RA1|commit` memo, rebuilds the resolve batch root against its
`RA1|resolve` memo (committer address pinned), checks the commit predates the outcome, and prints YES / NO / VOID
(`pnpm settle:example --limit 5`; see `examples/README.md`).

### Sizing

Input: **"max I can lose if it dies" T** (1 to 1,000 USD) and an optional **"average loss I'm ok with" B**. The
size is `S* = max S <= min(T, S_cap)` such that the 90th-percentile loss stays within T and, if B is set, the
expected loss `EL(S*)` stays within B (ADR 005, revision 2). The cap limits what you lose if the token dies; it does not say the token will not die. The page shows "in a bad death (90th pct) you lose"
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
- **No size cap, no buy.** Without a trained model's loss tail table, the buy is disabled and says why.
- **No buy at or above 95%.** Most new pools get a probability above that, so most token pages and Blinks refuse the buy and
  say so. The home page lists the few tokens where a capped buy can be offered right now (`GET /api/buyable`:
  loss-head estimate under 95% and younger than 6 h); the token page still runs every check above before it builds
  anything.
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
  **M1** (`44d2bbbbf0ac…`, ADR 010, docs/decisions/data/m1/), the first trained model, replaced M0.1 for new records on 7 Dec 2026 and was itself replaced by the first nightly model on 16 Dec: LightGBM + isotonic for the 24 h head (train 202 rows, calibration 195 rows with 5 survivals, validation empty so "not yet evaluable"); its 72 h and 7-day heads are baseline A placeholders. Its `RA1|model` memo confirmed on 7 Dec (slot 478508939, [tx](https://solscan.io/tx/2MeZFYXRFSDsRLdjPKAtrZkgcdsyvCr9e4Ufg4PUG2zMUmn4pG9c3h8UPP8Cg2i5wQCDo8igMCJHH5e9d5qartKA)). Most pools get p = 0.999 (shown as ≥98%). M2, pre-declared for 9 Dec 12:00 UTC, was not built because its cut rule found no qualifying cuts (ADR 002 operations log). No trained 72 h head existed before 15 Dec, and protocol §7 (a) excludes heads that publish baseline A, so the 72 h test had no eligible rows and the confirmatory test ran as the **24 h fallback**. Result: see "Confirmatory test result" under Results.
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
(`CG_CREDIT_HARD_CAP` 480,000; 400,000 until 30 Dec 2026), a daily soft cap (`CG_DAILY_SOFT_CAP` 30,000), a per-minute limit and a reserve kept
for judging. Observed collector spend (`/api/status`, 22 Dec 19:53 UTC): 3,106 credits on 3 Dec, 14,612 on 4 Dec, 10,932 on 5 Dec, 12,481 on 6 Dec,
13,025 on 7 Dec, 13,716 on 8 Dec, 13,431 on 9 Dec, and 11,694 to 14,525 per day from 10 to 21 Dec. In total 265,922 credits since 2 Dec, all categories (`/api/status`, 22 Dec 19:53 UTC; the pre-launch estimate in ADR 002 was about 7,100 per day). Live figures are on `/status`.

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

Interim and descriptive (protocol section 7); read from `GET /api/track-record` on 22 Dec 2026, 19:53 UTC (nightly
snapshot of 03:40 UTC). Nothing in this table is the confirmatory test (its result is below), and nothing in this
table supports a claim that a model beats a baseline. "Constant at observed rate" is the Brier of predicting the cell's own
observed death rate for every row, `d(1-d)`; it is computed after the fact from the same rows, so it is a reference a
forecaster could not have used, not a published baseline. Brier: lower is better; 95% interval is the pool bootstrap.

| Head | Model hash | Rows | Pools | Deaths | Brier (95% CI) | Constant at observed rate | AUC (95% CI) | ECE | Status |
|---|---|---|---|---|---|---|---|---|---|
| 24 h | M0 `8d82a067…` | 1,402 | 1,150 | 1,295 | 0.0728 (0.0599 to 0.0869) | 0.0705 | 0.549 (0.525 to 0.569) | 0.059 | descriptive; sample minimum met |
| 24 h | M1 `44d2bbbb…` | 4,125 | 3,231 | 3,728 | 0.0601 (0.0515 to 0.0681) | 0.0870 | 0.897 (0.877 to 0.918) | 0.038 | descriptive; sample minimum met; all records resolved |
| 24 h | N-2026-12-16 `7aeb1d1e…` | 353 | 314 | 313 | 0.0499 (0.0346 to 0.0671) | 0.1005 | 0.933 (0.888 to 0.970) | 0.023 | descriptive; sample minimum met |
| 24 h | N-2026-12-17 `20a5d2dd…` | 457 | 399 | 414 | 0.0274 (0.0170 to 0.0402) | 0.0852 | 0.955 (0.897 to 0.995) | 0.014 | descriptive; sample minimum met |
| 24 h | N-2026-12-18 `b6d68523…` | 398 | 346 | 365 | 0.0316 (0.0199 to 0.0457) | 0.0760 | 0.964 (0.919 to 0.990) | 0.015 | descriptive; sample minimum met |
| 24 h | N-2026-12-19 `764ea6d8…` | 398 | 354 | 357 | 0.0381 (0.0258 to 0.0540) | 0.0924 | 0.964 (0.922 to 0.990) | 0.032 | descriptive; sample minimum met |
| 24 h | N-2026-12-20 `864ee9e0…` | 287 | 263 | 259 | 0.0320 (0.0196 to 0.0457) | 0.0880 | 0.964 (0.929 to 0.990) | 0.011 | descriptive; sample minimum met; part of its records |
| 72 h | M0 `8d82a067…` | 1,402 | 1,150 | 1,349 | 0.0443 (0.0350 to 0.0553) | 0.0364 | 0.523 (0.453 to 0.564) | 0.089 | descriptive; sample minimum met |
| 72 h | M1 `44d2bbbb…` | 4,125 | 3,231 | 3,966 | 0.0450 (0.0391 to 0.0519) | 0.0371 | 0.650 (0.621 to 0.677) | 0.082 | descriptive; baseline A placeholder, not a trained model |
| 72 h | N-2026-12-16 `7aeb1d1e…` | 353 | 314 | 331 | 0.0552 (0.0342 to 0.0811) | 0.0584 | 0.694 (0.578 to 0.807) | 0.044 | descriptive; baseline A placeholder, not a trained model |
| 72 h | N-2026-12-17 `20a5d2dd…` | 457 | 399 | 436 | 0.0441 (0.0253 to 0.0662) | 0.0438 | 0.721 (0.629 to 0.821) | 0.030 | descriptive; baseline A placeholder, not a trained model |
| 7 d | M0 `8d82a067…` | 1,402 | 1,150 | 1,380 | 0.0279 (0.0220 to 0.0360) | 0.0154 | 0.468 (0.329 to 0.563) | 0.111 | descriptive; copy of the 24 h rates |
| 7 d | M1 `44d2bbbb…` | 3,447 | 2,694 | 3,389 | 0.0296 (0.0249 to 0.0352) | 0.0165 | 0.678 (0.634 to 0.718) | 0.105 | descriptive; baseline A placeholder, not a trained model |

Left out: M0.1 (22 records per head, insufficient sample), the 21 and 22 Dec models (too few resolved records), and the
other nightly 72 h and 7-day cells (insufficient sample or no data). All of them are on `/track-record`.

**The M0 and M1 72 h and 7-day placeholders do worse than a constant** set to the observed death rate. They are copies of
24 h rates and understate how many pools die. The nightly placeholders use rates from 72 h and 7-day labels. The two with
enough 72 h records overstate deaths and score about the same as the constant.

Committed baselines on the same 24 h rows (paired, descriptive; ΔBrier below zero favours the model). Each model is
compared with the baselines frozen in its own file, so A and B differ between rows. The Δ values are not comparable
across models, and the last row pools different baselines.

| Model | Rows | Δ vs A, base-rate table (95% CI) | Δ vs B, logistic (95% CI) |
|---|---|---|---|
| M1 | 4,125 | −0.027 (−0.033 to −0.021) | −0.001 (−0.007 to +0.005) |
| N-2026-12-16 | 353 | −0.040 (−0.070 to −0.014) | +0.004 (−0.006 to +0.013) |
| N-2026-12-17 | 457 | −0.049 (−0.073 to −0.028) | −0.008 (−0.017 to −0.001) |
| N-2026-12-18 | 398 | −0.019 (−0.040 to −0.001) | +0.002 (−0.007 to +0.010) |
| N-2026-12-19 | 398 | −0.042 (−0.068 to −0.019) | −0.018 (−0.029 to −0.008) |
| N-2026-12-20 | 287 | −0.025 (−0.044 to −0.005) | −0.001 (−0.010 to +0.005) |
| All of the above | 6,018 | −0.030 (−0.035 to −0.024) | −0.002 (−0.007 to +0.002) |

- **Against A:** the M1 rows overlap the confirmatory test, so they are not a second confirmation. The nightly rows were
  never pre-registered as a test. Neither supports a new claim.
- **Against B:** no advantage is shown. The pooled interval includes zero, and two of six intervals lying below zero
  is not evidence when six are compared.

Reading it: deaths dominate these rows (about 91% at 24 h), mostly inactivity (see "What dead means"), so a low Brier here
mostly reflects how common death is. Each nightly row rests on one day of forecasts and 28 to 43 survivals. Models are
scored on different days with different pools, so a lower Brier on a later row does not show that the model improved.

### Confirmatory test result (15 Dec 2026)

**Verdict: M1 beats baseline A on the pre-registered test (24 h fallback head).** This is the one claim-bearing result
of protocol P1 §7; everything else in this README is descriptive.

| | |
|---|---|
| Analysis time | 2026-12-15 00:00 UTC (computed 03:25 UTC by the engine) |
| Head | 24 h (fallback): the 72 h head had 0 eligible rows, because no trained 72 h head was ever committed |
| Model hashes pooled | M1 `44d2bbbbf0ac…` (the only non-rates model committed before the analysis time) |
| Sample | 2,467 rows from 1,935 pools; 2,259 deaths, 208 survivals; 0 unresolved, 0 dropped |
| Brier, M1 | 0.0572 |
| Brier, baseline A (committed `p_a`, same rows) | 0.0790 |
| ΔBrier (M1 − A) | **−0.022**, 95% CI −0.028 to −0.015 (pool bootstrap, the wider of the two; commit-day bootstrap −0.028 to −0.016), 1,000 resamples, seed 20261203 |
| Model files | every committed `model.json` verified against its hash; no order violations |
| On-chain commit | memo `RA1|confirmatory|10ecc8a1e3fc…|at=1797292800`, slot 481660105, 03:35 UTC, [tx](https://solscan.io/tx/3JQ317CRZfLyVF27nnez31dj8SoB6sKTnsKuLQDJwAMzrnFUXYWk92Wz2zVzv7phjL2yhih8X8moVqExLgu5D4bC) |
| Result hash | `10ecc8a1e3fce1003cd3e0b210557616610089f3d4c48bd3f1ed433450b5a5b9` = SHA-256 of the JCS of `confirmatory.result` in `GET /api/track-record` |

What this does and does not show:

- It shows that M1's 24 h probabilities, committed on-chain before each outcome, had a lower Brier score than the
  frozen base-rate table on the same pools, by more than chance would explain under the pre-declared bootstrap.
- It does **not** show that M1 beats the simpler logistic baseline B: the interim ΔBrier(M1 − B) interval above
  includes zero. It says nothing about the 72 h or 7-day heads, which were never trained, or about the nightly models
  that replaced M1 on 16 Dec.
- The population is about 92% deaths, mostly inactivity, and the rows come from about one week of one market
  regime. A lower Brier here mostly means M1 separates the rare survivors from the rest better than a cell table.
- It is not a trading result and does not mean the tool detects scams.

Recompute it: fetch `/api/track-record`, take `confirmatory.result`, canonicalize it with JCS (RFC 8785), SHA-256 it,
and compare with the memo of the transaction above. The live view is
[rugactuary.com/track-record](https://rugactuary.com/track-record).

## Limitations

- **The live model changes every night and has no sufficient validation sample.** The confirmatory test covers M1 only. See
  "Known flaws of the live model".
- **M0 was a placeholder predictor.** M0 is baseline A (frozen base rates). Its 24 h head comes from a pilot cohort;
  its 72 h and 7-day heads are copies of the 24 h table and are expected, not guaranteed, to understate those rates
  (protocol section 5). M0's 7-day number is not an estimate of the 7-day rate.
- **Buys are rare.** No buy is offered at or above 95% P(death), and most new pools are above it. See the
  "buyable now" list on the home page.
- **The 7-day head is not a trained model.** The M0 and M1 7-day records do worse than a constant at the observed rate (see
  Results). No nightly 7-day record has resolved yet.
- **Small samples.** A metric is published as a result only with >= 200 resolved rows from >= 100 pools with >= 20
  deaths and >= 20 survivals. Otherwise it is labelled "insufficient sample". Current sample sizes are in the Results table and on `/track-record`.
- **Pilot deviations.** The M0 24 h table was estimated on a pilot cohort with declared deviations from L1
  (protocol section 5): narrower activity screen, `price_ref` from the latest price at capture, no majors
  denylist, one OHLCV attempt.
- **Out-of-sample status:** on the pre-registered confirmatory test (15 Dec 2026, 24 h fallback head, 2,467 rows),
  M1 beats baseline A (ΔBrier −0.022, 95% CI −0.028 to −0.015). It is not shown to beat baseline B, and the 72 h and
  7-day heads were never tested.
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
- **Base-rate loss figures are not usable.** See "Known flaws of the live model" above and `docs/model-card-m0.md`.
- **Wallet view** ranks holdings by the live model's expected loss, so it inherits the model limits above.
- Not financial advice.

## Built during the hackathon

All code in this repository was written from 2 Dec 2026 (first commit): collector, feature code, models,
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

Taken from the app at 1440 px. Images marked synthetic come from the offline fixtures demo, which shows its
"synthetic demo data" banner; nothing in them is real. The first one is production.

![Builders page on production (live)](docs/img/builders-live-1440.png)
*`/builders` on https://rugactuary.com (live mode).*

![First look for a token with no forecast (synthetic demo)](docs/img/first-look-synthetic-1440.png)
*`/t/<mint>` first look for an untracked or new token (synthetic fixture).*

![Resolved questions feed (synthetic demo)](docs/img/builders-resolved-synthetic-1440.png)
*`/builders`, resolved questions, API examples and caveats (synthetic fixture; the receipts column says "demo data").*

![Blink preview (synthetic demo)](docs/img/blink-preview-synthetic-1440.png)
*`/blink` preview page (synthetic fixture).*

**Full verifier run, 10 Dec 2026.** `pnpm verify all --since 2026-12-03` against the public mainnet RPC checked
every memo the committer paid for: 613 commit batches and 214 resolve batches, all OK, 0 failures. The protocol
memo matched, and no commit landed outside its t0 window. Log:
[`docs/release/verify/verify-all-2026-12-10.txt`](docs/release/verify/verify-all-2026-12-10.txt).

Pitch video (1:46): https://youtu.be/HxR8NcT6V_o

## Credits and attribution

Data provided by [CoinGecko](https://www.coingecko.com/en/api). On-chain data provided by GeckoTerminal.
Probabilities and sizing are **Rug Actuary estimates**, not CoinGecko data. Not financial advice.

License: [MIT](LICENSE). Copyright (c) 2026 Mihail Shumilov.
