# ADR 002 — Forward collector, F1 features and the M0 predictor

Date: 2026-12-02. Status: accepted (implementation). Basis: protocol P1 (`docs/protocol.md`, which wins on any
conflict), BUILD_SPEC §6.6 A, ADR 001.

## Decisions

**Discovery (every collect tick, `*/15`).** `megafilterPools` with `networks=solana`,
`dexes=pumpswap,meteora-damm-v2` (the docs confirm a comma-separated list), `sort=pool_created_at_desc`,
`pool_created_hour_max=2`, `include=base_token,quote_token`. Pages until a page contains an already known pool, a
short page, or 10 pages. A second pass with `quote_token_preset=rwa_stock` runs first and marks those pools
`quote_kind = RWA_STOCK`. Otherwise the quote kind is `SOL` / `USDC` by mint address and `OTHER` for anything
else (out of scope, item 2). New pools get `first_seen_at`, `created_at`, `source='forward'` and decision points
at `created_at + {1, 6, 24, 72} h` (`INSERT OR IGNORE`, so re-discovery never duplicates).

**Due decision points.** `pending` points with `due_at ≤ now`:

- `now − due_at > 1800 s` → `skipped: late`, no API call (protocol §2);
- the rest are snapshotted with `poolsMulti` in batches of 50. `t0` = the response fetch time (unix s) →
  `snapshots` row (with `offset_h`, `tx_h6`, `vol_h6`). If `t0 − due_at > 1800 s` the point is still `late`.
- presence is read from the raw `data[].attributes.address` (or `id`) list, not from parsed items: a pool absent
  from the raw response → `skipped: not_found`; a pool present whose item fails the schema → `skipped:
  snapshot_invalid` (logged), never `not_found`;
- exact scope items decidable from the snapshot, in §2 order, before any per-pool call: `scope:dex`,
  `scope:quote`, `scope:reserve` (reserve < $25,000; exact because `reserve_t0` *is* this snapshot),
  `scope:major`; then `no_model` (MODEL_HASH unset). There is **no activity pre-screen** (removed in the fix
  pass; item 4 is decided only from trades/range in the job);
- survivors → status `queued` (with `t0`, `snapshot_id`, `model_hash`) and a `PoolJob {pool, offset_h, t0,
  snapshot_id}`. Every terminal outcome writes `decision_points.model_hash` (the MODEL_HASH in force).

**PoolJob consumer.** Order: freshness → model → pool / snapshot rows → **trades** → exact scope (§2 items
1–7; item 4 counted from the fetched trades) → if out of scope, `skipped: scope:<reason>` *before* tokenInfo and
liquidity events are bought → `tokenInfo` (fresh at every job for `gt_score_t0`) → `liquidityEvents` → F1 →
three prediction rows (h = 24, 72, 168).

- Trades: `trades/range` from `pools.last_trades_ts − 600 s` (first fetch from `created_at − 60 s`) to t0, in
  **ascending 24 h chunks** (`to ≤ t0`, never beyond), `include_anomalous=true`, 300/page, cursor paging. Each
  chunk is persisted as one JSONL segment `trades/<pool>/<fetchedAt>-<from>-<to>.jsonl` in R2 RAW (key order
  = fetch order) and `last_trades_ts`
  advances right after it, so a retried job resumes at the last completed chunk. The coordinator suggested
  ~2 h chunks; 24 h was chosen because every chunk costs ≥ 1 page on every pool (2 h chunks would add ~30
  pages per pool over 72 h), while a failure still loses at most one chunk. On load, a trade id seen in
  several segments keeps the most recently fetched copy (protocol §4).
- Developer address and the two launchpad signals are read at the pool's first prediction job and stored once
  on `pools` (`COALESCE`); later jobs reuse the stored values.
- Liquidity events: `per_page=50`, ≤ 10 pages, filtered to before t0. If the page cap is hit with
  `next_cursor` still set, `lp_events_n` and `lp_removed_usd_frac` are NaN (logged). Unknown event kinds are
  kept as `other`: they count in `lp_events_n` and never fail the job. The decision point leaves `queued` in the same D1 transaction that writes the
rows (`INSERT … SELECT … WHERE EXISTS(point queued with this t0)`), so redelivery is a no-op.

- Trades cap is sticky: when a job would exceed 100 pages, the pages already fetched are stored as a partial
  segment, `last_trades_ts` advances, `pools.trades_capped_at` is set (migration 0004), and every later point of
  that pool is `skipped: budget:trades_cap` with no CoinGecko call. A pool whose stored history exceeds 150,000
  trade lines is skipped the same way (features need the full history, so old segments are never dropped).
- 401 (AuthError) → `msg.retry({delaySeconds: 300})`, not a counted error. The queue's `max_retries` is 20; a
  gate-wait or 401 retry at delivery ≥ 15 ends as `skipped: rate_wait_exhausted` / `auth_error`, so the reason is
  recorded instead of a silent DLQ. Each message is wrapped: an unexpected failure is logged (redacted) and
  retried after 60 s. In the cron, a 401 stops the snapshot / observation step like a budget refusal.
- Budget priority: the consumer acquires with `dayCapFrac = 0.85` (gate refusal `daily_reserved` above 85 % of
  the daily soft cap → `skipped: budget`); the cron (reserve observations first, then discovery and snapshots)
  may use the full cap.
- Input validation: pool addresses and token ids (after `solana_`) must be base58 (32–44 chars), dex ids
  `^[a-z0-9-]{1,64}$`; an invalid item is counted / logged as invalid, never `not_found`. Endpoint address params
  are base58-validated in `packages/coingecko`.
- The client may wait up to 10 s on the gate inside paging; a longer wait → `msg.retry({delaySeconds: 30})`
  (not counted as an error). Budget refusal → `skipped: budget`. More than 100 trade pages in one job →
  `skipped: budget:trades_cap`. Other errors increment `decision_points.job_errors` (D1, so gate-wait retries
  are excluded) → retry after 60 s; the 3rd counted error → `skipped: job_error`.
- Freshness: if the next cycle at which the prediction could be sealed is later than `t0 + 3000 s`, the point is
  `skipped: commit_late` before any call (the committer's send deadline is `t0 + 3300 s`).
- A sweep marks `queued` points older than `t0 + 3300 s` as `skipped: job_timeout`.

**Batch ids.** A prediction joins the batch of the *next* collect tick: `c-<YYYY-MM-DDTHH:MMZ>-<model_hash[0:8]>`
(the cycle start; pushed one more tick if less than 120 s away or if that batch already exists). The model-hash
suffix guarantees one model per batch (a committer invariant) across a MODEL_HASH switch. Prediction id is
`${batch}:${pool}:${h}`; rows are `status='pending'` exactly as the committer reads them. Expected `s − t0`:
15–20 min. No committer change was needed.

**Model loading.** `MODEL_HASH` (env) → R2 PUBLIC `public/models/<hash>.json` → `loadModel` recomputes
`model_hash = sha256(JCS(model.json without model_hash))`; mismatch or absence → no prediction
(`skipped: model_invalid`, error logged). Without `MODEL_HASH` the collector still discovers and snapshots.

**model.json `rates` kind (M0 = frozen baseline A).** `rates` maps `"${h}|${dex}|${offset_h}"`,
`"${h}|${dex}"` and `"${h}"` (dex = CoinGecko dex id) to `{p, n}`; lookup falls back in that order and skips any
cell with n < 30 (protocol §6). Every head must have its `"${h}"` cell with n ≥ 30, unless the model sets
`allow_small_head_cells: true` (recorded in the model card). `loadModel` asserts `feature_version = F1` and
`label_version = L1`. A non-rates model must embed `baseline_a` (rates) and may embed `baseline_b`; both are
covered by the hash and give p_a / p_b. `lgd` / `survivor_loss` are `{by_cohort:
{"${dex}|${quote}": x}, default}`. `p` is clipped to [0.001, 0.999]; `el_frac = p·LGD + (1 − p)·Ls`.
Record fields: `p_a` = M0's own p (M0 *is* baseline A), `p_b = null` (no frozen B yet), `gt_score_t0` from
tokenInfo (null if absent or 404). The `logistic` kind has a schema only; inference throws.

**Reserve observations (protocol §3).** Table `reserve_observations (pool_address, e, kind, observed_at, present,
reserve_usd, raw_key)`, one row per `(pool, e, kind)`. Each tick, for committed predictions of confirmed batches,
`e = floor_to_hour(block_time + h·3600)`; if `now ∈ [e, e + 7200]` and no `end` row exists → `poolsMulti` →
`end` row. If the pool was absent at `end`: one `recheck` row in `[e + 86400, e + 93600]`. The fetch time is
re-checked against the window before writing, so nothing is recorded outside it. A failed call writes nothing
(retried next tick while the window is open). Presence is the raw address list (as for snapshots): an item that
fails the schema is stored as `present = 1, reserve_usd = null` (logged). Rows are `INSERT OR IGNORE`: the first
successful response in the window is the observation and is never overwritten.

**Migration.** Migration 0003 was amended in place (never applied remotely) rather than adding 0004: it now also
has `decision_points.model_hash`, `decision_points.job_errors`, `pools.gt_category_pumpfun` and
`pools.launchpad_details_present` (the four `launchpad` text columns are gone). A local dev D1 that applied the
earlier 0003 must be reset (`rm -rf .wrangler/state` then `pnpm db:migrate:local`).

**M0 build tools (not run).** `tools/probe/scripts/m0-72h.ts` estimates the 72 h head per protocol §5: one
megafilter page per DEX for every creation hour 73–155 (age ≤ 156 h), the first `--slice` (default 5) pools per
slice, offsets with age ≥ 72 + o h; trades/range paged newest first and stopped as soon as each row is decided;
one OHLCV attempt per pool with a scoped row; failed rows are excluded with a counted reason. It prints the credit
estimate (≈ 2,240 at the defaults: 166 megafilter + ~1,870 trades + ~210 OHLCV, assuming 25 % active pools;
the first, largest-t0 trades fetch is limited to 2 pages) and
needs `--yes`; `--cap` (default 2500) is enforced by the probe gate. `tools/probe/scripts/m0-export.ts` builds
`model.json` offline with the model card as its `card` object (cells, sampling, deviations, exclusions, scripts,
data paths and their sha256), so `model_hash` covers the card; `model-card.md` is rendered from it. Per protocol
cc08242, M0's 72 h and 168 h heads are copies of the pilot 24 h table (placeholders); the megafilter 72 h run is
kept in the card as `descriptive_72h_megafilter` only (not used for any rate). `--h72-from-pilot <labels72>` builds
M0.1: the 72 h table from the pilot 72 h labels, 168 h a copy of it. Head cells with n < 30 are used as is and
flagged.

## Credit estimate (collector category)

Inputs from ADR 001: ~3,200 PumpSwap + ~3,000 DAMM v2 pools created per day (~65 per 15 min); ~216 pools/day
reach reserve ≥ $25k with activity; ~10–30 trade pages per pool over 72 h (≈ 14 typical); 1 credit per call.

| Item | Calls/day |
|---|---|
| Discovery, main pass (~4 pages × 96 ticks) | ~380 |
| Discovery, `rwa_stock` pass (1 page × 96) | ~100 |
| Snapshots: ~24,800 points/day ÷ 50 per `poolsMulti` (~6 calls/tick) | ~580 |
| Jobs: every reserve ≥ $25k point (no activity pre-screen), est. ~300 pools × ~3.3 points ≈ 1,000 jobs | — |
| trades/range, in-scope pools: ~216 × (~14 pages history + ~1 partial page per job × 3) | ~3,700 |
| trades/range, extra: jobs out of scope by activity (~350 × ~1.5 pages) + chunk overhead (~1 page per pool) | ~800 |
| tokenInfo + liquidityEvents, in-scope jobs only (~650 × 2) | ~1,300 |
| Window-end observations + re-checks (≤ 2 `poolsMulti` per tick) | ~200 |
| **Total** | **~7,100** |

Removing the activity pre-screen (model review B1) makes the estimate exceed the ~6.5k/day collector budget
(BUILD_SPEC §6.3) by ~10 %, with wide uncertainty: trade pages dominate (ADR 001 measured 6 to > 32 pages per pool
per 72 h) and the count of reserve ≥ $25k pools that are inactive is not measured. The extra cost is limited
because out-of-scope jobs stop after trades (no tokenInfo / liquidity). Levers if `/status` shows > 6.5k/day on
4 Dec, none of which change the population: (1) lower `MAX_TRADE_PAGES` (100; affected points are skipped with a
counted reason, which *does* change the population and must be recorded), (2) run the `rwa_stock` pass every 2nd
tick, (3) borrow from the backfill/demo budget categories. A population-changing lever must be recorded here
before use.

## Interpretations of the protocol text

1. §4 "serialized as RFC 8785 canonical JSON … Missing values are explicit NaN": JSON has no NaN. The vector is
   the JCS object `{feature_name: value}` with NaN → `null`, values rounded to 6 dp before hashing;
   `features_sha256 = sha256(JCS bytes)`. The model consumes the same rounded vector.
2. §4 "liquidity events before t0": strictly `block_timestamp < t0` (trades use `≤ t0` as written).
3. §2 item 7 "at least one trade with is_anomalous = false before t0": read as `≤ t0`, identical to `price_t0` (§3).
4. `dev_sells_n` and `dev_first_sell_h` are NaN when the developer address is unknown (the table only says NaN for
   `dev_sold_frac` / `dev_sell_usd_log`; 0 / −1 would claim "no dev sells" without knowing the dev).
   `dev_sold_frac` is NaN when there are no dev buy trades (or their USD sum is 0). Dev trades =
   `tx_from_address == tokenInfo.developer_address`; anomalous trades count (trade-based features).
5. `vol_realized_1h`: minute k covers `(t0 − 3600 + 60k, t0 − 3600 + 60(k+1)]`; the minute's last price is the
   last priced non-anomalous trade in it; empty minutes carry the previous price (seeded by the last price at or
   before `t0 − 3600`); natural-log returns between consecutive minutes; sample stdev (n − 1). "< 5 trades" counts
   non-anomalous priced trades in `(t0 − 1 h, t0]`; also NaN with < 2 returns.
6. `hour_utc_sin/cos`: fractional hour `h = (t0 mod 86400) / 3600`, `sin/cos(2πh/24)`; `is_weekend`: Saturday or
   Sunday UTC.
7. Trade USD price = the base-mint leg (`price_to_in_usd` if `to_token_address` is the base mint, else
   `price_from_in_usd` if `from_token_address` is). Trades without that price are excluded from price features
   but still count as trades. `volume_in_usd = null` counts as 0. Ties in time are ordered by
   `(block_timestamp, block_number, trade id)`.
8. Windows: "last 1 h / 6 h" = `(t0 − X, t0]` (as item 4); "first 1 h" = `[created, min(created + 1 h, t0)]`;
   "since creation" = all fetched trades `≤ t0` (fetching starts at `created − 60 s`).
9. `reserve_growth`: exactly 1 at the 1 h point; otherwise `reserve_t0 / reserve` of the stored offset-1 snapshot
   (NaN if missing or ≤ 0). `lp_removed_usd_frac` denominator = max reserve over offset snapshots `≤ t0`,
   including the t0 snapshot.
10. Launchpad signals (protocol af8f87d, 7d6fef7): `gt_category_pumpfun` = 1 iff tokenInfo `gt_category_ids`
    contains `"pump-fun"`; `launchpad_details_present` = 1 iff `launchpad_details` is non-null; both NaN when
    tokenInfo is unavailable (404). Read at the first prediction job of the pool at which tokenInfo is available
    and stored on `pools` (NaN, not stored, until then). The tokenInfo schema is tolerant: category arrays keep
    only their strings and `launchpad_details` may be any value. tokenInfo is called
    with the `mint` path parameter.
11. Late points get no snapshot (no API call, per §2); §4 "snapshot at every decision point" is applied to points
    that are not late.
12. (Withdrawn.) The earlier `prefilter:activity` pre-screen was removed; item 4 is only decided from trades/range.
13. Reserve at `end`: the first successful `poolsMulti` response in the window is the observation, even if its
    `reserve_in_usd` is non-numeric (stored as null → the resolver's `unresolvable: reserve`).

## Conflicts noticed (not edited)

- The internal model notes still describe the old label (window `[s, s+7d]`, "zero trades in last
  48 h"); protocol P1 §3 (three heads, < $100 volume over I(H)) is what the code follows.
- BUILD_SPEC §7.3 `dev_sold_frac` "(0 if no dev buys)" vs protocol §4 "NaN if no dev buys": protocol followed.
- BUILD_SPEC §6.6 A.3b "tokenInfo first time per mint; cached" vs protocol §4 "GT Score fetched fresh at each
  t0": fetched at every job.

## Operations log

### 31 Dec 2026: automatic replay on key expiry; D1 overload; cohort curves over all rows

- **Key expiry.** The hackathon key expires today and the next one is at least three days away. The engine now detects a
  rejected key and the site switches to `replay` and back by itself (BUILD_SPEC §3.3). Key rejections that arrive as 400
  or 403 with a CoinGecko key code are treated like 401. Before, the resolver would have counted them as failed OHLCV
  attempts, and three of those make a forecast `unresolvable` for good.
- **Known effect on outcomes.** Reserve observations exist only for windows seen live ([e, e + 2 h], protocol §3). A
  forecast whose window closes inside an outage can still be labelled `dead` by price or inactivity once OHLCV is
  available again, but otherwise becomes `unresolvable`, never `alive`. Metrics and training rows from that period are
  therefore biased towards deaths. The labels stay as the protocol defines them; `cg_key_outages` keeps the exact times
  so that these windows can be reported separately.
- **D1 overload.** `/api/status`, `/api/track-record` and `/api/model-runs` answered 500 while D1 reported "D1 DB is
  overloaded. Too many resources consumed within a 10 second window". Status checks run in parallel at that moment added
  to the load. The five heavy counts are now computed by the engine about once an hour (`web_aggregates`), hot answers
  are cached at the edge, and a failed answer is replaced by the last good one if it is under an hour old.
- **Cohort curves.** The site read at most 20,000 resolved heads in no defined order; there were 32,008. It now reads all
  of them in pages. Forecasts, the track record and its metrics never used that query.

### 30 Dec 2026: nightly metrics snapshot missing; bootstrap made faster

- **What happened:** the `40 3 * * *` cron stored no nightly snapshot on 30 Dec. The site keeps showing the intervals of
  29 Dec 03:40 UTC. Hourly snapshots, the dataset export, committing and resolving were not affected.
- **Probable cause:** the 300 s CPU limit. The rows scored over all cells grew from 11,488 on 12 Dec to 56,766 on 29 Dec,
  and each nightly model adds cells. The Worker logs were not read, so this is not confirmed.
- **Fix:** inside the bootstrap, AUC and ECE sort the rows once and count draws instead of sorting every replicate, and
  the reliability bins share one pass. On synthetic data the whole snapshot is byte-identical to the old code and about
  2.5 times faster. The seed, resamples and definitions are unchanged. The work still grows with every nightly model.
- **To check:** the 31 Dec 03:40 UTC snapshot.

### 30 Dec 2026: credit hard cap raised from 400k to 480k

- **Why:** the gate compares `CG_CREDIT_HARD_CAP` with the lifetime credit total. At 10:45 UTC the total was 388,525 and
  29 Dec used 14,119, so the cap would have been reached early on 31 Dec. The gate would then refuse every call, and due
  decision points would be skipped for good (reason `budget`).
- **Change:** the cap is 480,000 of the 500,000 credits budgeted for the hackathon key (BUILD_SPEC §6.3). Nothing else
  in the collector changes. The key itself still expires on 31 Dec.

### 28 Dec 2026: no dataset export since 26 Dec; 26 and 27 Dec builds missing

- **What happened:** the 03:25 UTC cron wrote no export on 26, 27 and 28 Dec (last one: `2026-12-25`, 22,579 rows). The
  retrain job stopped each day with "no dataset export", as ADR 012 decision 4 requires. **The 26 and 27 Dec builds are
  missing.** `N-2026-12-25` stayed active; collecting, committing and resolving were not affected. It was noticed on
  28 Dec at 13:15 UTC, because nothing alerts on a missing export.
- **Probable cause:** the export held every row, its parsed objects and the whole JSONL text in memory at once. On 28 Dec
  the stored JSON alone was about 50 MB for 27,556 records, and a Worker has 128 MB. The Worker logs of those nights were
  not read, so this is not confirmed.
- **Fix:** the export reads 1,000 rows at a time and streams them into gzip and SHA-256. Row content, order and hash rule
  are unchanged, so `F1`, `L1` and the row format keep their versions.
- **Result (28 Dec):** deployed at about 13:20 UTC. The export was started by hand at 13:22 UTC: 27,556 rows (sha256
  `2831c0ea…`), and all 22,579 rows of the 25 Dec export are in it unchanged. The job was then started by hand at 13:32 UTC,
  because that day's scheduled run had already failed. `N-2026-12-28` (hash `b1db11a4b37f…`) passed the gate and was
  activated, so 28 Dec has a build.

### 22 Dec 2026: correction, the 16 Dec build is not missing

The 16 Dec entry below was written at about 11:45 UTC and says that the 16 Dec build is missing and that the first build is
the 17 Dec export. That turned out to be wrong. GitHub started that day's scheduled run late, at 15:25 UTC, after the
switch was on. It built `N-2026-12-16` (hash `7aeb1d1e2c8d…`) on the 16 Dec export; the build passed the gate and was
activated at 15:26 UTC. So the first build is the 16 Dec export, as ADR 012 decision 4 declared, and every day from 16 to
22 Dec has a build (`GET /api/model-runs`). The scheduled runs start about 6 to 11 hours after their 04:20 UTC slot.

### 16 Dec 2026: nightly retrain switched on; 16 Dec build missing

ADR 012 code was merged and deployed on 15 Dec (~08:10 UTC, migration 0012 applied) with `RETRAIN_ENABLED` = `false`.
The job's credentials (`RETRAIN_TOKEN` in the engine and in the `nightly-retrain` environment of the public repository,
and `ENGINE_URL`) were not in place, so the pipeline was not switched on before the first scheduled run (16 Dec 04:20
UTC). **The 16 Dec build is missing** (reason: pipeline not switched on); no model was fitted on the 16 Dec export.
The credentials were set on 16 Dec (~11:45 UTC) and `RETRAIN_ENABLED` set to `true` in this commit. The first build is
the 17 Dec export. The switch was not used to skip a night because of its result.

### 12 Dec 2026: M3 built once, failed its release gate, not committed

M3 (ADR 011) was built at 07:45 UTC on the pre-declared 12 Dec export (sha256 `4ea41b9c…`), hash `d7c9a741d945…`. Its
24 h isotonic map has 4 distinct levels below 0.98 and the gate needs 5, so `rugml gate` failed. As pre-declared, no
memo is sent and M1 stays the active hash through the analysis time (15 Dec 00:00 UTC). No other model is built before
then. Details: the ADR 011 outcome section; files in `docs/decisions/data/m3/`.

### 9 Dec 2026: nightly job hit the CPU limit; M2 not built

- **What happened:** the nightly cron (`40 3 * * *`) on 9 Dec was stopped by the Workers CPU limit
  (`exceededResources`, about 122 s CPU against the 120 s limit; 7 Dec 50 s, 8 Dec 86 s). Nothing was stored that
  night: no metrics snapshot (the site kept showing the 8 Dec 03:40 UTC snapshot) and no dataset export
  (`datasets/F1/L1/2026-12-09` does not exist). Committing and resolving were not affected (other crons).
- **Cause:** M1 gives most tokens p = 0.999, so the ECE inside each bootstrap replicate sorts long runs of tied p
  and breaks the ties by prediction id; `compareUtf8` encoded both strings on every comparison.
- **Fix (9 Dec ~21:00 UTC):** `compareUtf8` compares UTF-16 code units below U+D800 directly (same order as UTF-8
  bytes; property-tested against the byte comparison), 3.5× faster on the bootstrap with identical output. The
  nightly work is split into two invocations: `25 3 * * *` (confirmatory test, then dataset export) and
  `40 3 * * *` (metrics snapshot alone); the CPU limit is raised to 300 s. Results and the protocol are unchanged.
- **M2 (pre-declared in M1's card for 9 Dec 12:00 UTC):** applied late, at about 20:30 UTC, to the latest nightly
  export that exists, `2026-12-08` (sha256 `578e707d…`; it was also the latest at 12:00 UTC because of the failure
  above). `rugml train --cut-rule a4-latest --validation-pools 100` found no cuts: with T_cut = 6 Dec 17:00 UTC
  (100 validation pools), no T_a gives a calibration fold with the A4 minimum of 5 survivals (best: 70 rows,
  2 survivals) together with a train fold of ≥ 100 rows. As pre-declared, **M2 is not built**; M1 stays the
  active hash through the analysis time (15 Dec 00:00 UTC).

### 7 Dec 2026: M1 (first trained model) committed

M1 (ADR 010, `docs/decisions/data/m1/`), hash `44d2bbbbf0ac…`; memo `RA1|model|44d2bbbb…|3df0c0342c7e` confirmed
7 Dec 2026 (block_time 1796629943, slot 478508939), tx
`2MeZFYXRFSDsRLdjPKAtrZkgcdsyvCr9e4Ufg4PUG2zMUmn4pG9c3h8UPP8Cg2i5wQCDo8igMCJHH5e9d5qartKA`. `MODEL_HASH` switched in
engine and web right after. From here until 15 Dec 00:00 UTC every new hash keeps kind ≠ rates and a trained 24 h
head (§7). M2 is pre-declared for 9 Dec 12:00 UTC (ADR 010).

### 6–7 Dec 2026: M0.1 committed one day late

M0.1 was pre-specified for 6 Dec 16:00 UTC (protocol §5) and was not built then (operator oversight). It was built on
7 Dec from inputs that depend only on windows closed before the cutoff (pilot cohort; end-of-window reserve
observations written by the engine cron, latest 6 Dec 13:00 UTC; OHLCV fetched on 7 Dec with `before_timestamp = e`,
one attempt per row, 508 credits). The 24 h table uses all 254 pilot rows (M0's 36 labels kept as labelled on
3 Dec; a relabel of them agreed 36/36 and was discarded). LGD and survivor loss are copied from M0
(`--losses-from`, "Nothing else changes"). Adversarial model review: FIX-THEN-SHIP, then SHIP. Hash `3df0c0342c7e…`; memo
`RA1|model|3df0c034…|8d82a06770da` confirmed 7 Dec 06:04:30 UTC, slot 478478582, tx
`4hgboArusjQWNWtG5qPuVDFP8nLLDLfGeG5mebyy39zNdfFfLBDxLj3hK9Sb6PtaAJnWRDRNGmNu8fcqU4eYhnEq`. 819 records (57 batches) were committed under M0 between the cutoff and the memo; they stay attributed to M0.
`MODEL_HASH` switched in engine and web right after the memo. Full deviation text: `card.m01` in
docs/decisions/data/m0.1/model.json. Lesson: date-bound protocol steps get a calendar reminder, not memory.

### 4 Dec 2026: tokenInfo schema rejected tokens with no `launchpad_details`

- **What:** the `TokenInfo` response schema declared `launchpad_details: z.unknown()`. In zod 4 a bare
  `z.unknown()` object key must be present, so every token whose response has no such key (all non-launchpad
  tokens, i.e. every DAMM v2 pool seen and most PumpSwap pools) failed with `ResponseSchemaError` after its
  trades were fetched, retried three times and ended as `skipped: job_error`.
- **Effect (3 Dec 20:00 – 4 Dec 07:30 UTC):** 158 points `job_error` vs 60 `done`; every committed prediction in
  that window is a token with launchpad details. These points are not re-run (P1 §2: a missed t0 is missed); the
  skip reason is recorded and they stay out of the forward dataset. Trades already fetched for them are stored and
  reused by later decision points of the same pools.
- **Fix:** `launchpad_details: z.unknown().optional()` (absent → `launchpad_details_present = 0`, as protocol §4
  already defines). Feature values of points that passed before are unchanged, so `FEATURE_VERSION` is unchanged.
  Regression test: `apps/engine/test/collector.test.ts` "accepts a tokenInfo with no launchpad_details key".
