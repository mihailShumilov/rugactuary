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
- pools absent from the response → `skipped: not_found`;
- cheap prefilter before any per-pool call (reason stored on the point): `scope:dex`, `scope:quote`,
  `scope:reserve` (reserve < $25,000; item 5 is exact here because `reserve_t0` *is* this snapshot),
  `scope:major`, `prefilter:activity` (`transactions.h6` buys + sells < 10), `no_model` (MODEL_HASH unset);
- survivors → status `queued` (with `t0`, `snapshot_id`) and a `PoolJob {pool, offset_h, t0, snapshot_id}`.

**PoolJob consumer.** `tokenInfo` fresh at every job (`gt_score_t0`; launchpad and developer are stored on
`pools` once, `COALESCE`); `trades/range` incremental from `pools.last_trades_ts − 600 s` (first fetch from
`created_at − 60 s`) to `to = t0`, `include_anomalous=true`, 300/page, cursor paging, never beyond t0; each fetch
is one JSONL segment in R2 RAW `trades/<pool>/<from>-<to>.jsonl` (deduplicated by trade id on load);
`liquidityEvents` (`per_page=50`, ≤ 10 pages, filtered to before t0); F1; scope (§2 items 1–7); then three
prediction rows (h = 24, 72, 168). The decision point leaves `queued` in the same D1 transaction that writes the
rows (`INSERT … SELECT … WHERE EXISTS(point queued with this t0)`), so redelivery is a no-op.

- Gate wait → `msg.retry({delaySeconds: 30})` (the client runs with `maxGateWaitMs = 0`, never sleeps on the
  gate). Budget refusal → `skipped: budget`. More than 100 trade pages in one job → `skipped: budget:trades_cap`.
  Other errors: retry after 60 s, `skipped: job_error` from the 3rd attempt.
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
`"${h}|${dex}"` and `"${h}"` (dex = CoinGecko dex id) to a probability; lookup falls back in that order
(protocol §6); every head must have its `"${h}"` fallback. `lgd` / `survivor_loss` are `{by_cohort:
{"${dex}|${quote}": x}, default}`. `p` is clipped to [0.001, 0.999]; `el_frac = p·LGD + (1 − p)·Ls`.
Record fields: `p_a` = M0's own p (M0 *is* baseline A), `p_b = null` (no frozen B yet), `gt_score_t0` from
tokenInfo (null if absent or 404). The `logistic` kind has a schema only; inference throws.

**Reserve observations (protocol §3).** Table `reserve_observations (pool_address, e, kind, observed_at, present,
reserve_usd, raw_key)`, one row per `(pool, e, kind)`. Each tick, for committed predictions of confirmed batches,
`e = floor_to_hour(block_time + h·3600)`; if `now ∈ [e, e + 7200]` and no `end` row exists → `poolsMulti` →
`end` row. If the pool was absent at `end`: one `recheck` row in `[e + 86400, e + 93600]`. The fetch time is
re-checked against the window before writing, so nothing is recorded outside it. A failed call writes nothing
(retried next tick while the window is open).

## Credit estimate (collector category)

Inputs from ADR 001: ~3,200 PumpSwap + ~3,000 DAMM v2 pools created per day (~65 per 15 min); ~216 pools/day
reach reserve ≥ $25k with activity; ~10–30 trade pages per pool over 72 h (≈ 14 typical); 1 credit per call.

| Item | Calls/day |
|---|---|
| Discovery, main pass (~4 pages × 96 ticks) | ~380 |
| Discovery, `rwa_stock` pass (1 page × 96) | ~100 |
| Snapshots: ~24,800 points/day ÷ 50 per `poolsMulti` (~6 calls/tick) | ~580 |
| Jobs after prefilter: ~216 pools × ~3 points ≈ 650 jobs × (tokenInfo + liquidityEvents) | ~1,300 |
| trades/range: ~216 pools × (~14 pages history + ~1 partial page per job × 3) | ~3,700 |
| Window-end observations + re-checks (≤ 2 `poolsMulti` per tick) | ~200 |
| **Total** | **~6,300** |

This is within the ~6.5k/day collector budget (BUILD_SPEC §6.3) but with little margin: trade pages are the
dominant and most uncertain term (ADR 001 measured 6 to > 32 pages per pool per 72 h). No tighter prefilter is
applied now. Levers if `/status` shows > 6.5k/day on 4 Dec: (1) raise `PREFILTER_MIN_TX_H6` from 10 to 20,
(2) lower `MAX_TRADE_PAGES` (100), (3) drop the `rwa_stock` pass to every 2nd tick. Any lever that removes pools
that would be in scope changes the population and must be recorded here before use.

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
10. `launchpad_*`: from tokenInfo `gt_category_ids` / `categories` (pump-fun, letsbonk, bags); `other` if
    `launchpad_details` is present without a known category; all zeros if no launchpad signal. Stored once per
    pool (treated as static at creation).
11. Late points get no snapshot (no API call, per §2); §4 "snapshot at every decision point" is applied to points
    that are not late.
12. Prefilter `prefilter:activity` (pools/multi `h6` buys + sells < 10) is a budget pre-screen, not item 4. A pool
    with ≥ 20 trades in trades/range but < 10 in the GT h6 counter would be excluded; this is a (small, declared)
    population restriction on top of §2. Counts per reason stay in `decision_points.reason` for §8.
13. Reserve at `end`: the first successful `poolsMulti` response in the window is the observation, even if its
    `reserve_in_usd` is non-numeric (stored as null → the resolver's `unresolvable: reserve`).

## Conflicts noticed (not edited)

- `.claude/skills/rug-model/SKILL.md` still describes the old label (window `[s, s+7d]`, "zero trades in last
  48 h"); protocol P1 §3 (three heads, < $100 volume over I(H)) is what the code follows.
- BUILD_SPEC §7.3 `dev_sold_frac` "(0 if no dev buys)" vs protocol §4 "NaN if no dev buys": protocol followed.
- BUILD_SPEC §6.6 A.3b "tokenInfo first time per mint; cached" vs protocol §4 "GT Score fetched fresh at each
  t0": fetched at every job.
