# ADR 007 — Backfill (M3): point-in-time rows for past pools, L1-PI labels, dataset export

Date: 2026-12-03. Status: implemented, **not run** (no CoinGecko credits spent; a live run is the human's
decision). Basis: protocol P1 (which wins on any conflict and is not changed by this ADR), BUILD_SPEC §6.6 C / D,
§7.1–§7.5, ADR 001 (survivorship, reserve reconstruction), ADR 002 (forward collector), ADR 003 (label code),
ADR 004 (ML pipeline).

## What a backfill row is

A backfill row is **descriptive / training data about a past pool**. It is never a prediction record, never
committed, never resolved by the resolver and never part of the forward committed track record (P1 §8). Backfill
pools live in their own tables (`backfill_pools`, `backfill_points`, `backfill_labels`, migration 0007) and never
in `pools` / `decision_points` / `predictions`. A pool the forward collector tracks is never sampled by the
backfill, so the two populations are disjoint.

**P1 §6 trains on resolved forward records only.** Backfill rows therefore cannot train a model that is scored or
committed under P1. The ML loader refuses them by default (`load_rows(..., allow_backfill=False)`);
`rugml train --allow-backfill` accepts them and writes `backfill_rows` and `protocol_deviation` into the model
card. Using backfill rows for a committed model needs a new protocol version (P2) with its own commit. This is a
decision for the human and the model-critic (see "Open decisions").

## Pipeline (`apps/engine/src/backfill`, Workflow `BackfillWorkflow`)

Admin: `POST /admin/backfill` (start; `dry_run: true` validates, resolves the proxy and returns the credit estimate
with no write and no CoinGecko call), `GET /admin/backfill/:id` (run row, instance status, summary counts),
`POST /admin/backfill/:id/stop`. Same bearer `ADMIN_TOKEN` as the other admin routes. One active run at a time;
the run id is the Workflow instance id.

**Window.** Pools created in `[created_from, created_to)`, split into UTC creation-hour slices × DEX. The start is
refused if `created_from` is older than 156 h (megafilter lists drained pools only while < ~7 d old; ADR 001 §3)
or `created_to` is younger than 27 h (the 1 h point's 24 h head must have matured). So the reachable window is the
~5.4 days before "now − 27 h" at the time of the run.

**Discovery (one step per slice and DEX).** `megafilterPools` with `dexes=<dex>`, `sort=pool_created_at_desc`,
`include=base_token,quote_token`, `pool_created_hour_min/max` set to the slice's fractional ages at call time
(HTTP 400 on fractions → integer bracket; the local `created_at` filter keeps only the slice hour either way), and
**no reserve / volume / tx filter**: nothing observed after t0 selects pools. All pages up to `max_slice_pages`
(default 10; a full 10th page is recorded as `truncated`). Candidates: created in the slice hour, DEX as asked,
quote wSOL / USDC by mint, base mint not a major, not in the forward `pools` table. Sample: the first `per_slice`
(default 15) candidates ranked by `sha256(seed|slice|dex|pool)`; this does not depend on listing order, so a re-run
picks the same pools. A `done` slice (`backfill_progress`) is never listed again.

**Per pool (one step per pool).**

1. **Decision times.** `t0 = ceil_to_hour(created + offset)` for offsets 1, 6, 24, 72 h (core `backfillT0`). Hour
   alignment makes every hourly candle used before t0 close at or before t0. Forward t0 is 0–30 min after due; the
   backfill t0 is 0–60 min after due (a small shift in `age_h`; declared).
2. **One OHLCV call** (`hour`, `aggregate=1`, `currency=usd`, `token=base`, `include_empty_intervals=true`,
   `before_timestamp` = this hour, `limit` = pool age in hours + 2). It serves two purposes that never mix:
   - **pre-screen (cost only):** USD volume of the six candles `c ∈ [t0 − 6 h, t0 − 1 h]` (all closed by t0).
     A point passes when that volume is > 0 and ≥ `prescreen_frac` (0.5) × the reserve proxy. The pre-screen only
     drops points before any trade is bought; the exact scope below decides the rest;
   - **labels:** candles after t0 only (step 6). Never features.
   Points whose 24 h head has not matured at the fetch (`e + 1 h > fetch`) are recorded `not_matured` (not in
   scope, not exported).
3. **Trades.** For points that pass the pre-screen: `trades/range` `[created − 60 s, max candidate t0]` in
   ascending 24 h chunks (`include_anomalous=true`, 300/page), page cap `max_trade_pages` (default 60) per pool
   (cap hit → pool `skipped: trades_cap`, counted). Segments are stored under `backfill/trades/<pool>/` in R2 RAW.
4. **Exact scope at t0** (core `pointInTimeState`, `backfillScope`), P1 §2 items in order from trades ≤ t0: DEX,
   quote, age, activity (≥ 20 trades, anomalous included, in `(t0 − 6 h, t0]`), **reserve proxy** (below) in place
   of item 5, majors, `price_t0` (a non-anomalous priced trade ≤ t0).
5. **Features** (core `backfillFeatures` → `computeFeatures`, F1), only for in-scope points, with:
   - `tokenInfo` (1 call per pool with an in-scope point): **only `developer_address`** (the token deployer,
     immutable). `gt_category_ids` / `launchpad_details` are current state and are **not used**: both launchpad
     signals are NaN in backfill rows. GT Score is never read.
   - `liquidity_events` (all pages ≤ 10; filtered to `< t0` by core).
   - no `pools/multi` snapshot exists for a past t0: `reserve_t0 = null` and no decision snapshots. Hence
     `reserve_t0_log`, `lp_removed_usd_frac`, `net_flow_6h_frac` are NaN, and `reserve_growth` is NaN except its
     definitional 1 at the 1 h point.
   Property tests (`packages/core/src/backfill.test.ts`): perturbing any trade, liquidity event or candle after t0
   never changes the vector, the scope inputs or the pre-screen.
6. **Labels L1-PI** (core `labelBackfillRow` → `decideOutcome`, ADR 003 code unchanged) for H = 24, 72, 168 h with
   `s = t0` (there is no commit), `e = floor_to_hour(t0 + H)`, only when the OHLCV fetch is at or after `e + 1 h`.
   `decideOutcome` gets no `end` / `recheck` observation, so:
   - condition 1 (price) or 3 (inactivity) holds → **dead** (strict L1 agrees: step 1 is decided "whatever the
     reserve");
   - otherwise strict L1 is `unresolvable: reserve` (step 4). The backfill row is stored as **alive with
     `strict_l1 = "unresolvable:reserve"`, `reserve_observed = false`** — the L1-PI view. The label never uses an
     unavailable value silently: both views are in D1 and in the export provenance;
   - no valid series → `unresolvable: ohlcv` in both views. One attempt per pass (P1 has three); declared.
   Heads not yet matured stay pending; the pool is `featured`, and a later run over the same window makes one more
   OHLCV call and labels them. The 168 h head of a pool listed at ≤ 156 h matures after the pool may have left the
   megafilter index; OHLCV by address is expected to keep working (ADR 001 follow-up, not yet verified).

**Liquidity collapse and delisting are not observable** for past windows, so L1-PI deaths are a subset of L1
deaths: an L1-PI "alive" row may be an L1 reserve or delisted death. L1-PI base rates are therefore **lower bounds**
of L1 rates in the same population.

## Reserve proxy (P1 §2 item 5 replacement)

The reserve at a past t0 is not observable (ADR 001 §6: reconstruction median error 83%), so item 5 cannot be
applied. Without it the population is dominated by tiny pools (the M0 72 h megafilter run: ~98% deaths, almost
all inactivity). The run uses a **declared proxy** fixed at run start and stored on the run row
(`min_vol_6h_usd`, `proxy_json`):

- `auto` (default): from forward decision-point snapshots (`snapshots` with `offset_h`), where `reserve_in_usd` and
  GeckoTerminal's 6 h volume are both observed at t0: the lower 10% empirical quantile of `vol_h6` among snapshots
  with reserve ≥ $25,000 (≈ 90% of reserve-in-scope points pass). The calibration also records how many
  below-$25k snapshots pass (`falsePositiveShare`). Refused with fewer than 100 qualifying snapshots.
- `fixed` (`min_vol_6h_usd`) or `none` (no item 5; descriptive runs only).

Backfill volume for the proxy = USD volume of **non-anomalous** trades in `(t0 − 6 h, t0]` (closest to
GeckoTerminal's counter). The proxy is not the reserve: the backfill population is "active by volume", not
"reserve ≥ $25k". Every exported row carries `scope_reserve`, `min_vol_6h_usd`, `vol_6h_usd`.

## Budget

- Category `backfill`. **Run credit cap**: every acquire is first booked on `backfill_runs.credits_used` with one
  conditional UPDATE (`credits_used + cost ≤ credit_cap AND status = 'running'`), then on the global gate; a gate
  refusal or wait refunds the booking.
- **Default cap = 0** (BUILD_SPEC §6.3: the backfill line is 0 since ADR 001). The start is refused until a cap is
  given explicitly; the admin route accepts at most 150,000.
- `day_cap_frac` 0.7 (forward consumer 0.85): the backfill yields to the collector and the resolver.
- The run stops (status `stopped`, reason) at the first budget refusal (`run_cap`, `daily_reserved`, `daily`,
  `hard_cap`), a 401, or a stop request. Everything is idempotent through D1 state: re-starting a run over the same
  window resumes (done slices and pools are skipped, partially labelled pools get their later heads).

## Credit estimate for ~5,000 pools

Pattern: discovery pages + 1 OHLCV per pool + trades only for pre-screened pools + tokenInfo / liquidity only for
in-scope pools + one later OHLCV per in-scope pool for the 168 h heads. Rates are assumptions from ADR 001 /
ADR 002 / the M0 72 h run (`estimateCredits` in `params.ts`, also returned by the dry run):

| Item (129 creation hours × 2 DEXes × 20 pools = 5,160 pools) | Assumption | Credits |
| --- | --- | --- |
| Discovery | ~150 listed per hour and DEX → 8 pages × 258 slices | 2,064 |
| OHLCV, first pass | 1 per pool | 5,160 |
| Trades, pre-screened but out of scope | 15% pass the pre-screen, 10% of pools × ~5 pages | 2,580 |
| Trades, in scope | 5% of pools (≈ 258) × ~15 pages (history to the largest in-scope t0) | 3,870 |
| tokenInfo + liquidity events | 258 × 2 | 516 |
| OHLCV, later 168 h pass | 258 × 1 | 258 |
| **Total (central)** | | **≈ 14.4k** |

Range: ≈ 10k (pre-screen 10%, in scope 3%, 10 pages) to ≈ 30k (pre-screen 30%, in scope 10%, 25 pages). Expected
yield: ~250 in-scope pools × ~2.5 in-scope points × 2–3 matured heads ≈ 1.3k–2k labelled rows (L1-PI). The forward
collector reaches ~216 in-scope pools per day (ADR 001), so a full 5k-pool backfill is worth about one to two days
of forward pools, at a different (proxy) scope and without reserve labels. Not measured: pre-screen pass rate,
in-scope rate under the proxy, trade pages per in-scope pool to the largest in-scope t0. A first run with a small
cap (e.g. 1,500 credits, ~10 creation hours ≈ 400 pools) measures them before a larger run.

## Dataset export (`apps/engine/src/dataset/export.ts`)

Nightly cron (`40 3 * * *`) and `POST /admin/dataset/export` write `datasets/F1/L1/<date>.jsonl.gz` and
`<date>.manifest.json` (sha256 of the uncompressed JSONL, counts) to R2 RAW. Rows are `rug-actuary-rows/v1`
(ml/src/rugml/dataset.py) plus `source` and `provenance`:

- forward rows: committed predictions of confirmed commit batches with an outcome; `s` = commit `block_time`; the
  committed feature vector must hash to the record's `features_sha256` (otherwise skipped and counted, never
  recomputed: P1 §6); `loss_frac` = clip(1 − `end_price_ratio`); provenance = commit and resolve batch ids;
- backfill rows: `prediction_id = bf:<pool>:<offset>:<h>`, `s = t0`, no model and no probabilities; provenance =
  `label_variant: "L1-PI"`, `strict_l1`, `reserve_observed: false`, proxy fields, `features_sha256`, run id, every
  R2 RAW key used (OHLCV, trades pages, tokenInfo, liquidity) and the trades segment prefix.

`rugml pull --src <file>` (or `--r2-key`, S3 API with credentials from the environment) validates every row, checks
the manifest sha256 and writes `rows-forward.jsonl` (the P1 training input), `rows-backfill.jsonl` and
`pull-manifest.json`. Python never calls CoinGecko.

## Interpretations and deviations (all backfill-only; forward code is unchanged)

1. Reserve item 5 → volume proxy (above). Reserve-derived features NaN.
2. Label: L1 conditions 1 and 3 only; strict L1 outcome stored next to it; one OHLCV attempt per pass.
3. `s = t0` (no commit; forward `s − t0` is 15–20 min).
4. `t0` hour-aligned, 0–60 min after due.
5. tokenInfo signals not used (current state); developer address used.
6. No `rwa_stock` quote pass: tokenized-stock quotes count as `OTHER` (out of scope) in the backfill.
7. Megafilter fractional `pool_created_hour_*` values are not verified (docs type: number); a 400 falls back to an
   integer bracket.
8. Pools sampled per creation hour, so the backfill mix follows creation, not the forward collector's discovery
   timing.

## Open decisions (human / model-critic)

- Whether backfill rows may train anything that is committed (needs P2) or stay descriptive (cohort context,
  feature sanity checks, priors for the 72 h / 168 h heads).
- The proxy: quantile (0.1) and whether `auto` is calibrated on enough forward snapshots; the false-positive share
  it reports should be read before a large run.
- Distribution shift: backfill rows always have NaN reserve features and NaN launchpad signals, forward rows
  rarely do. A model trained on both can learn "NaN reserve ⇒ backfill label regime".
- L1-PI vs L1: L1-PI under-counts deaths (no reserve / delisted condition). Any rate shown from backfill rows must
  say so.
- Run size and cap (default 0 by §6.3): suggested first run ≤ 1,500 credits (~10 creation hours) to measure the pre-screen and in-scope
  rates, then the human decides on the ~14k (range 10k–30k) full run.
