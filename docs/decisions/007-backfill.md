# ADR 007 — Backfill (M3): point-in-time rows for past pools, L1-PI labels, dataset export

Date: 2026-12-03 (revised after the security and adversarial model reviews the same day). Status: implemented, **not
run** (no CoinGecko credits spent; a live run is the human's decision). Basis: protocol P1 (which wins on any
conflict and is not changed by this ADR), BUILD_SPEC §6.6 C / D, §7.1–§7.5, ADR 001 (survivorship, reserve
reconstruction), ADR 002 (forward collector), ADR 003 (label code), ADR 004 (ML pipeline).

## Ruling: backfill rows are descriptive only

A backfill row is **descriptive data about a past pool**: cohort context ("lookalike graveyard"), feature sanity
checks, base rates labelled as lower bounds. It is never a prediction record, never committed, never resolved by
the resolver, never part of the forward committed track record (P1 §8) and **never training data** for any model.

Enforcement (hard stops, all tested):

- `rugml train` has no backfill option: `load_rows` refuses backfill rows, and every fitted card records
  `data.backfill_rows` (always 0).
- `rugml export` refuses a fitted card with `backfill_rows > 0` or a `protocol_deviation` field.
- core `loadModel` (used by the predictor, the web worker and the protocol-commit route) refuses a model card with
  `backfill_rows > 0` or a `protocol_deviation`, so such a model can be neither served nor committed. The
  `POST /admin/commit/protocol` route loads the model from R2 PUBLIC first (dry run too) and answers 409
  `model_refused`.

Any later use for training would need a new protocol version (P2) with its own on-chain commit.

Backfill pools live in their own tables (`backfill_runs`, `backfill_pools`, `backfill_points`, `backfill_labels`,
migration `0007_backfill`) and never in `pools` / `decision_points` / `predictions`.

## Pipeline (`apps/engine/src/backfill`, Workflow `BackfillWorkflow`)

Admin (bearer `ADMIN_TOKEN`):

- `POST /admin/backfill`: start. `dry_run: true` validates, plans the slices, resolves the proxy and returns the
  credit estimate with no write and no CoinGecko call.
- `GET /admin/backfill/:id`: run row, instance status, summary counts. A row left `running` / `stopping` whose
  instance has ended or no longer exists is reconciled (`failed` if it errored, otherwise `stopped`).
- `GET /admin/backfill/:id/pilot`: the pilot report (below).
- `POST /admin/backfill/:id/stop`: marks the run `stopping` (the run-capped gate refuses the next call), checks
  `instance.status()`, terminates a live instance and finishes the row `stopped` when the instance is gone or
  ended. A live instance that cannot be terminated finishes the row itself at its next step.

One active run at a time: the run row is inserted by one `INSERT … SELECT … WHERE NOT EXISTS (active run)`
statement, so two concurrent starts cannot both succeed. Run ids are `bf-<UTC time>-<8 random hex>` and are also
the Workflow instance id.

**Modes.** `full` (discover, feature, label) and `label_only` (no discovery and no window limit: one OHLCV call for
each `featured` pool of any run whose next head has matured). The 72 h and 168 h heads mature after the listing
window, so a `label_only` run later completes the labels (the 168 h head of a 72 h point needs pool age ≥ 241 h).

**Window (full mode).** Pools created in `[created_from, created_to)`, split into UTC creation-hour slices × DEX.
`created_from` is rounded **up** to the hour, so no slice starts before the window or the age limit. Refused when:

- `created_from` is older than `max_age_h`: default **96 h**, explicit values up to 156 h. Megafilter lists drained
  pools only while < ~7 d old (ADR 001 §3);
- `created_to` is younger than 27 h: the 1 h point's 24 h head must have matured;
- no slice remains before the forward cutoff.

**Forward cutoff.** `min(min(pools.created_at), min(pools.first_seen_at) − 2 h)` at start is stored on the run row
(`forward_cutoff`). The forward discovery lists pools up to 2 h old (ADR 002), so its population starts up to 2 h
before the first `first_seen_at`. Slices with
`slice_start + 1 h > cutoff` are trimmed (the dry run reports how many). From the cutoff on, the forward collector
already holds the whole population. Sampling only the pools it does not hold would bias the backfill. Pools the
forward collector tracks are also excluded at sampling, which is now a no-op safety net.

**Workflow limits.** Cloudflare Workflows allow 10,000 steps per instance by default (25,000 configurable) and
1 MiB per step result. A run plans `(slices + probes) × DEXes + 2 × ceil(pools / 10) + 8` steps and is refused
above 9,000. Pools are processed 10 per step:

- a `page:k` step reads the next 10 addresses from D1 (keyset on `pool_address`, small result);
- a `pools:k` step processes them.

No step returns a list larger than 10 addresses. `run()` is wrapped: any uncaught error finishes the row `failed`
with a redacted reason, so a dead run never blocks new ones.

**Discovery (one step per slice and DEX).** `megafilterPools` with:

- `dexes=<dex>`, `sort=pool_created_at_desc`, `include=base_token,quote_token`;
- `pool_created_hour_min/max` at the slice's fractional ages at call time (HTTP 400 on fractions → integer bracket);
- **no reserve / volume / tx filter**: nothing observed after t0 selects pools.

Paging and counters:

- every page is read up to `max_slice_pages` (default 10);
- a full last page is recorded `truncated = 1` on `backfill_progress`;
- schema-invalid items are counted in `invalid`.

Candidates are pools created in the slice hour with the DEX asked for, quote wSOL or USDC by mint, a base mint that
is not a major, and no entry in the forward `pools` table. The sample is the first `per_slice` (default 15)
candidates ranked by `sha256(seed|slice|dex|pool)`, independent of listing order.

Errors:

- a budget refusal or a 401 stops the run;
- a gate rate wait is rethrown so the step retries with backoff.

**Megafilter-loss probe.** A probe lists a creation hour the same way, samples nothing, and counts the reference pools
created in that hour (same DEX) that megafilter no longer returns (`forward_n`, `forward_missing`). Probe progress
is keyed by run (`probe:<run>:<mode>:<hour>:<dex>`), so every run probes again: loss grows with age. Two references:

- `loss_probe_baseline: true` (**`baseline_diff`, the pilot gate**): re-lists the creation hours of the frozen
  ADR 001 baseline `docs/decisions/data/001-recent-window-pools.json` (pools created 2 Dec 09:40–13:40Z, listed at
  15:43Z: PumpSwap 497, DAMM v2 461) and diffs the pool ids against that file (`kind = probe_baseline`).
- `loss_probe_hours: N` (diagnostic): the first N forward-covered hours after the cutoff, diffed against the forward
  `pools` table (`kind = probe`).

A probe hour that lists more than 200 pools, or hits the page cap, is flagged `truncated` and left out of the
loss gate (its later pages may be cut, which would read as loss).

**Per pool.**

1. **Decision times.** `t0 = ceil_to_hour(created + offset)` for offsets 1, 6, 24, 72 h (core `backfillT0`): every
   hourly candle used before t0 closed at or before t0. Forward t0 is 0–30 min after due; backfill 0–60 min.
2. **One OHLCV call** (`hour`, `currency=usd`, `token=base`, `include_empty_intervals=true`, `before_timestamp` =
   this hour, `limit` = age + 2). It serves two purposes that never mix:
   - pre-screen (cost only): USD volume of the six candles in `[t0 − 6 h, t0 − 1 h]`. The point passes when this
     is > 0 and ≥ `prescreen_frac` (0.5) × the offset's proxy;
   - labels: candles after t0 only.

   Points get these reasons:
   - 24 h head not matured at the fetch → `not_matured`;
   - empty series → `ohlcv_empty`;
   - no usable proxy at the offset → `proxy_unavailable`;
   - failing the pre-screen → `prescreen`.
3. **Trades.** For candidates, `trades/range` from `created − 60 s` in ascending chunks that end at each candidate
   t0 (≤ 24 h each; `include_anomalous=true`, 300/page). The pages are newest first inside a chunk. The page cap
   (`max_trade_pages`, default 60) stops the pass inside a chunk, and nothing after the last fully read chunk end
   (`coveredTo`) is used. Points with `t0 ≤ coveredTo` keep their rows; only later points are `trades_cap`, and the
   pool gets `reason = trades_cap_partial`. The decision whether a point is kept depends only on data up to its t0.
   This is tested: the kept rows of a capped pool are byte-identical to those of the same pool uncapped. Complete
   segments are stored under `backfill/trades/<pool>/`, and chunk-boundary duplicates are removed by trade id.
4. **Exact scope at t0** (core `pointInTimeState`, `backfillScope`): P1 §2 items in order from trades ≤ t0, with
   the **reserve proxy** (below) in place of item 5.
5. **Features** (core `backfillFeatures` → `computeFeatures`, F1) for in-scope points:
   - `tokenInfo`: only `developer_address` (immutable). Launchpad / category signals are current state → NaN.
   - `liquidity_events` paged to the end, up to `max_liq_pages` (default 40). Beyond that `liq_complete = 0` and
     the lp features are NaN (counted by the pilot report).
   - no `pools/multi` snapshot exists for a past t0, so `reserve_t0_log`, `lp_removed_usd_frac` and
     `net_flow_6h_frac` are NaN, and `reserve_growth` is NaN except its definitional 1 at the 1 h point.

   Property tests (core) cover the no-look-ahead rule: trades, liquidity events or candles after t0 never change
   the vector, the scope inputs or the pre-screen. The pipeline test above covers the cap.
6. **Labels** (core `labelBackfillRow` → `decideOutcome`, ADR 003 code unchanged) for H = 24, 72, 168 h. The window
   starts at `s = t0` and ends at `e = floor_to_hour(t0 + H)`. A row is labelled only when the OHLCV fetch is at or
   after `e + 1 h`. D1 keeps both views:
   - **strict L1**: `dead` when condition 1 (price) or 3 (inactivity) holds (step 1 is decided "whatever the
     reserve"), otherwise `unresolvable:reserve`. With no valid series it is `unresolvable:ohlcv`;
   - **L1-PI** (price / inactivity only): `dead`, `alive` or `unresolvable`.

   One OHLCV attempt per pass, where P1 has three.

L1-PI deaths are a subset of L1 deaths (no reserve or delisted condition), so L1-PI base rates are **lower bounds**.

## Reserve proxy (P1 §2 item 5 replacement), per offset

The reserve at a past t0 is not observable (ADR 001 §6), so the run uses a declared proxy, fixed at start, stored
on the run row (`proxy_json`) and copied onto every point (`backfill_points.proxy_json` → export `provenance.proxy`).
The modes:

- `auto` (default): calibrated **per offset** on forward decision-point snapshots. The calibration joins each
  `snapshots` row (reserve, GeckoTerminal `vol_h6`, `tx_h6`) to its point's F1 vector, which holds the trade-sum
  `vol_last_6h`. The threshold is the lower `quantile` (0.1) of the **trade-sum** `vol_last_6h` among joined points
  with reserve ≥ $25k: the same measure a backfill row computes. An offset is usable only if all three gates hold:
  1. at least `min_n` (100) such joined points exist;
  2. **precision ≥ `min_precision` (0.5, never lower)**: among snapshots with `vol_h6 ≥ threshold` and
     `tx_h6 ≥ 20`, the share with reserve ≥ $25k;
  3. **agreement** (sanity check that `vol_h6` stands in for the trade sum in gate 2): on ≥ 30 joined points, the
     median of trade-sum / `vol_h6` lies in [0.5, 2].

  Offsets that fail are `proxy_unavailable` (no trades bought). If no offset passes, the start is refused (409).
  Every dry run prints `proxy_offsets[]`: per offset `pass` / `fail`, the failure (`n`, `precision`, `agreement_n`,
  `agreement`), n, precision and threshold.

  **Practical coverage.** An offset calibrates only once forward data exists at that age: the forward collector
  started on 2 Dec, so the 72 h offset cannot reach 100 joined points before ~6 Dec. Until then a backfill covers
  the **1, 6 and 24 h** offsets only; 72 h points are `proxy_unavailable`.
- `fixed` (one threshold for all offsets; precision unknown, so the pilot gate fails) or `none`.

The backfill's 6 h volume is the trade sum over **all** trades in `(t0 − 6 h, t0]`, exactly F1 `vol_last_6h`, the
measure the agreement gate checks. The proxy is not the reserve: the backfill population is "active by volume", not
"reserve ≥ $25k".

## Budget

- Category `backfill`. The CoinGeckoGate gives it **half of the RPM** in its own token bucket (in addition to the
  global bucket), so the collector and the resolver always keep the other half.
- **Run credit cap**: every acquire is first booked on `backfill_runs.credits_used` with one conditional UPDATE,
  then on the global gate; a gate refusal or wait refunds the booking. Default cap 0 (BUILD_SPEC §6.3); explicit
  cap ≤ 150,000.
- `day_cap_frac` ≤ 0.7 (schema max; forward consumer 0.85): the backfill always yields first.
- A step that fails after making calls is retried and can **re-spend** those credits (each retry is booked on the
  run cap, so the cap still holds).
- The run stops (`stopped`, reason) at the first budget refusal, a 401 or a stop request. D1 state makes every step
  idempotent: a new run over the same window skips done slices and pools.

## Pilot success thresholds (before any run above the pilot cap)

**Pilot preset.** Every dry run also returns `pilot_preset`: one concrete plan the human can approve as is. It
covers the oldest 16 creation hours the age limit allows (ending earlier at the forward cutoff), both DEXes,
`per_slice` 15 (≤ 480 pools), cap **1,500** credits and `loss_probe_baseline: true`, with its plan, proxy offsets
and credit estimate.

A pilot run is scaled up only if `GET /admin/backfill/:id/pilot` reports `verdict: pass`, i.e. every gate is
`pass`. Each gate has a minimum n; below it (or when not measured) the gate is `insufficient`, never `pass`.

| Gate | Definition | Threshold | Min n |
| --- | --- | --- | --- |
| Scope share | processed pools with ≥ 1 in-scope point | ≥ 3% | 100 pools |
| Trades cap | candidate points (passed the pre-screen) marked `trades_cap` | < 5% | 40 candidates |
| Proxy precision | lowest precision among the offsets the run applied (auto only) | ≥ 50% | 1 offset |
| Unresolvable: ohlcv | labels with strict L1 `unresolvable:ohlcv` plus pools skipped for an OHLCV error, over labels + those pools | < 5% | 50 |
| Megafilter loss | baseline pools of the non-truncated `baseline_diff` hours missing from megafilter | < 5% | 200 pools |

The report also gives diagnostics:

- developer-null share among in-scope pools;
- liquidity-capped share;
- truncated-slice share;
- forward-table probe loss (diagnostic, not a gate);
- invalid-item share;
- mean `anomalous_frac` by head and L1-PI label.

## Credit estimate for ~5,000 pools

The pattern per run:

- discovery pages;
- 1 OHLCV call per pool;
- trades only for pre-screened points;
- tokenInfo and liquidity events only for in-scope pools.

A later `label_only` run then costs 1 OHLCV call per in-scope pool. Rates are assumptions from ADR 001 / ADR 002 /
the M0 72 h run (`estimateCredits`, returned by the dry run), not measurements.

With the 96 h default and the forward cutoff, the reachable window is at most 69 creation hours (now − 96 h to
now − 27 h), fewer once the cutoff trims it. ~5,000 pools therefore need `per_slice` ≈ 37 over 69 hours:

| Item (69 h × 2 DEXes × 37 = 5,106 pools) | Assumption | Credits |
| --- | --- | --- |
| Discovery | ~150 listed per hour and DEX → 8 pages × 138 slices | 1,104 |
| OHLCV, first pass | 1 per pool | 5,106 |
| Trades, pre-screened but out of scope | 15% pass the pre-screen; (766 − 255) × ~5 pages | 2,555 |
| Trades, in scope | 5% of pools (≈ 255) × ~15 pages | 3,825 |
| tokenInfo + liquidity events | 255 × 2 (more if liquidity paging is long) | 510 |
| **First run (central)** | | **≈ 13.1k** |
| Later `label_only` run (72 h / 168 h heads) | 255 × 1 | 255 |
| Loss probe `baseline_diff` (5 h × 2 DEXes) | ~7 pages each (≈ 125 pools/h/DEX) | ≈ 70 |

The range is ≈ 9k (pre-screen 10%, in scope 3%, 10 pages) to ≈ 28k (pre-screen 30%, in scope 10%, 25 pages).

Expected yield:

- ~255 in-scope pools × ~2.5 in-scope points;
- the first pass labels the 24 h heads and the 72 h heads of the older pools: ≈ 1.0k rows;
- one `label_only` run after the youngest pool is ≥ 241 h old completes all three heads: ≈ 1.9k rows.

All rows are descriptive.

## Dataset export (`apps/engine/src/dataset/export.ts`)

The nightly cron and `POST /admin/dataset/export` write two files to R2 RAW, each with a manifest (sha256 of the
uncompressed JSONL, counts):

- `datasets/F1/L1/<date>.jsonl.gz`: **forward rows only**. A row needs all of these:
  - a confirmed commit batch (`s` = its `block_time`);
  - a **confirmed resolve batch**;
  - the frozen outcome record (`record_jcs`), whose status, death reason and end price ratio are used and must
    match the window (death time in `[s, e]`, reserve read in `[e, e + 2 h]` or `[e + 24 h, e + 26 h]`, with
    `e = floor_to_hour(s + h)`);
  - the committed feature vector, whose sha256 equals the record's `features_sha256`.

  Failures are skipped and counted, never recomputed.
- `datasets/F1/L1-PI/<date>.jsonl.gz`: backfill rows. `status` is the **strict L1 status** (`dead` |
  `unresolvable`, never `alive`), and the L1-PI outcome is `provenance.status_pi`. Provenance also carries:
  - `strict_l1` and `reserve_observed: false`;
  - the offset's proxy rule;
  - `features_sha256` and the run id;
  - every R2 RAW key used and the trades segment prefix.

`rugml pull` validates every row and the manifest sha256, and writes only the files for the sources present:
`rows-forward.jsonl` (training input) and/or `rows-backfill.jsonl` (descriptive, refused by `rugml train`). It
never calls CoinGecko. Use an R2 API token with Object Read only on the RAW bucket for `--r2-key`.

## Interpretations and deviations (all backfill-only; forward code is unchanged)

1. Reserve item 5 → per-offset volume proxy (above). Reserve-derived features NaN.
2. Label: strict L1 without a reserve observation (dead | unresolvable) plus the L1-PI view; one OHLCV attempt per
   pass.
3. `s = t0` (no commit; forward `s − t0` is 15–20 min).
4. `t0` hour-aligned, 0–60 min after due.
5. tokenInfo signals not used (current state); developer address used.
6. No `rwa_stock` quote pass: tokenized-stock quotes count as `OTHER` (out of scope).
7. Megafilter fractional `pool_created_hour_*` values are not verified; a 400 falls back to an integer bracket.
8. Pools sampled per creation hour (creation mix, not the forward collector's discovery timing).

## Open decisions (human)

- Pilot run: approve the dry run's `pilot_preset` (16 oldest hours × 2 DEXes, 15 per slice, cap 1,500,
  `baseline_diff` probe) or a variant. Then read the pilot report (`verdict` must be `pass`) before a ~13k
  (range 9k–28k) run.
- When to run `label_only` (after the youngest pool reaches 241 h for complete 168 h heads; before the deadline).
- Whether the OHLCV endpoint keeps serving pools that left the megafilter index (ADR 001 follow-up, unverified).
