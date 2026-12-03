# Rug Actuary — Evaluation Protocol P1

> This file's sha256 is committed on Solana mainnet as the first Memo (`RA1|protocol|<sha256>|<model_hash>`);
> it is immutable. Any change creates a new protocol version (P2) with its own commit. Basis: ADR 001 (M1 data
> probe; Plan B, forward data only) and the internal methodology review of 2 Dec 2026, with these decisions:
> primary evaluation head 72 h; `delisted` counts as death in the primary analysis; M0 built from a pilot cohort;
> inactivity threshold < $100 volume.

- Protocol version: **P1**
- Label version: **L1**
- Feature version: **F1**
- Horizons: **24 h**, **72 h** and **7 days**. One head per horizon; each is a separate prediction and is
  evaluated separately.
- **Primary evaluation head: 72 h.** The 7-day head is the product's headline number, but before 15 Dec 2026
  its only resolvable evidence is the committed forward track record (§8.2), made with rate tables (M0, M0.1) or `baseline_a` heads (§5); no out-of-sample validation of a
  trained 7-day model is possible before then (§6). This is stated wherever 7-day numbers are shown.

## 1. What is predicted

For a long-tail Solana token pool in scope (§2), at prediction time `t0`, the probability that the pool is in
a **soft-dead state** (§3) at the end of a window of length H ∈ {24 h, 72 h, 7 d} that starts at the commit
time `s` of the forecast. The label is the state at the window end, not "ever dead during the window": a pool
that collapses and then recovers before the window end is labelled alive. Labels of different heads are
determined independently and need not be nested. Soft death is a price or liquidity collapse, or inactivity.
It is not a claim about intent, fraud or scams.

## 2. Population, prediction time and records

A prediction is in scope when **all** of these hold at `t0`:

1. Network `solana`; DEX ∈ {PumpSwap, Meteora DAMM v2}. CoinGecko DEX ids: `pumpswap`, `meteora-damm-v2`.
2. The base token is the long-tail token. The quote token ∈ {wSOL, USDC, tokenized stock (megafilter preset
   `rwa_stock`)}.
3. Pool age at `t0` ∈ [1 h, 7 d].
4. Activity: ≥ 20 trades (anomalous included) with `block_timestamp` in `(t0 − 6 h, t0]`, counted from
   `trades/range`.
5. Reserve at `t0` ≥ $25,000, observed (`reserve_in_usd`). Reserves are never reconstructed (ADR 001).
6. The base mint is not on the majors denylist (tokenized-stock base mints are not excluded) (SOL, USDC, USDT, JUP, BONK, WIF, …), kept in
   `packages/core/src/scope.ts`.
7. `price_t0` (§3) exists, i.e. at least one trade with `is_anomalous = false` at or before `t0`.

Out-of-scope tokens get no probability. The reason is shown instead.

**Population note.** The population is pools that the forward collector discovers through megafilter
(`sort=pool_created_at_desc`, `pool_created_hour_max=2`). Pools that megafilter never lists are outside it.

**Prediction time.** `t0` is the unix-second timestamp of the `pools/multi` snapshot taken for the decision
point (not the scheduled due time). Trades are fetched with `to = t0`. The scheduled points are
`due_at = pool_created_at + {1 h, 6 h, 24 h, 72 h}`. A point with `t0 − due_at > 30 min` is recorded as
`skipped: late` and never committed. The commit transaction must confirm with `s − t0 ≤ 3600` s. A record
that cannot be committed in time is recorded as `skipped: commit_late`, is counted in §8, and is never
committed.

**Prediction records.** For every in-scope decision point, one record is committed per head H ∈ {24 h, 72 h,
7 d}, with field `h`, the same `t0`, `features_sha256`, `price_t0` and `reserve_t0`. Each record also carries:

- `p_death`: the main model's calibrated probability, clipped to [0.001, 0.999];
- `p_a` and `p_b`: the probabilities of the frozen baseline A and B versions that accompany the model hash
  (null if no frozen version exists for that head);
- `gt_score_t0`: GT Score fetched fresh by the prediction job, after `t0` and before the commit (null if
  absent). It is used only for baseline C.

Every committed record is scored; none is removed after commit. The forward committed track record starts with
the first prediction batch committed after the protocol memo. Decision points before it are not part of the
track record.

**Rounding before hashing.** USD prices (`price_t0`, and `end_price` in outcome records) are rounded to 6
significant digits; every other float is rounded to 6 decimal places. Label rules (§3) use the committed,
rounded values.

## 3. Label L1

**Window.** `[s, e]` with `e = floor_to_hour(s + H)`, H ∈ {24 h, 72 h, 7 d}. `s` is the `block_time` of the
confirmed commit transaction that contains the prediction record. Forecasts are never backdated. There are no
backfill rows in P1 (ADR 001).

**Price source.** CoinGecko on-chain pool OHLCV, `timeframe=hour`, `aggregate=1`, `currency=usd`,
`token=base`, `include_empty_intervals=true`, `before_timestamp=e`. A candle with timestamp `c` covers
`[c, c + 1 h)`. Only candles with `c + 1 h ≤ e` are used. Missing candles after the last returned candle get
the last close carried forward, with volume 0 (ADR 001 §5).

**Reference values** (taken from the committed record):

- `price_ref` = `price_t0`: USD price of the last trade with `block_timestamp ≤ t0` and `is_anomalous = false`.
- `reserve_ref` = `reserve_t0`: `reserve_in_usd` from the `pools/multi` snapshot at `t0`.

**End values:**

- `price_end` = close of the candle `c = e − 1 h` (after carry-forward).
- `reserve_end` = `reserve_in_usd` from the first `pools/multi` observation taken in `[e, e + 2 h]`. The
  collector schedules this observation at `e`. An observation outside `[e, e + 2 h]` is never used. The raw
  value is stored in the outcome record.

**Soft death = any of:**

1. **Price collapse:** `price_end ≤ 0.10 × price_ref`.
2. **Liquidity collapse:** `reserve_end ≤ max($2,000; 0.15 × reserve_ref)`.
3. **Inactivity:** the summed USD volume of the candles `c ∈ [e − I(H), e − 1 h]` is < $100, where
   I = 12 h for H = 24 h, 24 h for 72 h, and 48 h for 7 d.

**Decision order.** Each row gets exactly one outcome:

1. **Price or inactivity.** If a valid OHLCV series is obtained and condition 1 or 3 holds, the row is dead,
   whatever the reserve.
2. **Delisted.** Otherwise, if a successful `pools/multi` response in `[e, e + 2 h]` and a second successful
   response in `[e + 24 h, e + 26 h]` both omit the pool, the row is dead with `death_reason = delisted`
   (primary analysis). ADR 001 §3 shows that pools dropped from the megafilter index are almost entirely those
   with reserve < $1. A sensitivity analysis with `delisted` counted as alive is always reported next to it.
3. **OHLCV unavailable.** Otherwise, if no valid OHLCV series is obtained in 3 attempts at about `e + 1 h`,
   `e + 6 h` and `e + 24 h` (HTTP error, or an empty series for a pool that traded before `t0`), the row is
   `unresolvable: ohlcv`. The first valid series is used and stored. No attempt is made before `e + 1 h`.
4. **Reserve unavailable.** Otherwise, if there is no successful `pools/multi` response in `[e, e + 2 h]`
   (collector outage), or the first successful response in that interval omits the pool or has a non-numeric
   `reserve_in_usd` (including a pool omitted at `e` but present at the re-check), the row is
   `unresolvable: reserve`. Only the first successful response in `[e, e + 2 h]` is the observation.
5. **Reserve.** Otherwise the row is dead (`reserve`) if condition 2 holds, and alive if not.

Unresolvable rows are excluded from point metrics and handled as in §8. A missing price in a quote endpoint is
never death by itself.

**Derived fields** (descriptive only; not used in any P1 metric):

- `death_time` depends on the reason:
  - price: the earliest candle end `c + 1 h` in `(s, e]` from which every later used close is
    ≤ 0.10 × `price_ref`;
  - reserve and delisted: `e`;
  - inactive: `e − I(H)`, but not earlier than `s`.
- `death_reason`: the condition with the earliest `death_time`; ties are broken in the order price, reserve,
  delisted, inactive.
- `end_price_ratio` = `price_end / price_ref`; `loss_frac` = `1 − end_price_ratio`, clipped to [0, 1].

## 4. Features F1 (point-in-time)

All features are computed in `packages/core/src/features.ts`.

**Allowed inputs:**

- trades with `block_timestamp ≤ t0`;
- OHLCV candles closed before `t0`;
- static metadata known at pool creation;
- liquidity events before `t0`;
- `pools/multi` snapshots taken at decision points ≤ `t0`.

**Rules:**

- `t0` is defined in §2. Trade-based features use all trades with `block_timestamp ≤ t0`. Price-based
  features (`price_t0`, `ret_since_open`, `max_drawdown`, `vol_realized_1h`) use only trades with
  `is_anomalous = false`. Prices are USD.
- The `pools/multi` snapshot is taken at every decision point of a discovered pool, whether or not the pool is
  in scope at that point.
- GT Score is fetched fresh for each decision point (not cached; see `gt_score_t0` in §2) and is used only for baseline C. Other current-state fields
  (holder counts, top-10 share) never feed a feature.
- Training and evaluation use the committed feature vectors. Features are never recomputed for a past t0.
- `log` means log10(1 + x) for volumes and reserves.
- The developer address is `tokenInfo.developer_address`.

| Group        | Feature                                          | Definition                                                                                                  |
| ------------ | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Context      | `age_h`                                          | hours since pool creation at t0                                                                             |
|              | `offset_bucket_{1,6,24,72}`                      | one-hot decision point                                                                                      |
|              | `dex_pumpswap`, `dex_damm_v2`                    | one-hot                                                                                                     |
|              | `quote_sol`, `quote_usdc`, `quote_stock`         | one-hot                                                                                                     |
|              | `gt_category_pumpfun`                            | 1 if tokenInfo `gt_category_ids` contains `pump-fun`, else 0; NaN if tokenInfo is unavailable              |
|              | `launchpad_details_present`                      | 1 if tokenInfo `launchpad_details` is non-null, else 0; NaN if tokenInfo is unavailable                    |
|              | `hour_utc_sin`, `hour_utc_cos`, `is_weekend`     | time of t0                                                                                                  |
| Liquidity    | `reserve_t0_log`                                 | log reserve USD at t0                                                                                       |
|              | `reserve_growth`                                 | reserve_t0 / reserve in the 1 h decision-point snapshot; NaN if that snapshot is missing (1 at the 1 h point) |
|              | `lp_removed_usd_frac`                            | sum of USD of `remove` events before t0 / max(reserve in all decision-point snapshots ≤ t0)                 |
|              | `lp_events_n`                                    | count of liquidity events before t0                                                                         |
| Flow         | `vol_first_1h_log`                               | log USD volume in [created, min(created + 1 h, t0)]                                                         |
|              | `vol_last_1h_log`, `vol_last_6h_log`             | log USD volume over the last 1 h / 6 h                                                                      |
|              | `trades_last_1h`, `trades_last_6h`               | trade counts over the last 1 h / 6 h                                                                        |
|              | `buy_sell_ratio_6h`                              | (buy USD + 100) / (sell USD + 100), last 6 h                                                                |
|              | `net_flow_6h_frac`                               | (buy USD − sell USD, last 6 h) / reserve_t0                                                                 |
|              | `anomalous_frac`                                 | share of trades since creation flagged `is_anomalous`                                                       |
| Participants | `uniq_traders_first_1h`                          | distinct `tx_from_address` in [created, min(created + 1 h, t0)]                                             |
|              | `uniq_traders_6h`                                | distinct `tx_from_address` over the last 6 h                                                                |
|              | `top5_buyer_share`                               | top-5 buyer addresses' share of buy USD since creation                                                      |
|              | `new_buyer_rate_6h`                              | addresses whose first buy in this pool since creation falls in (t0 − 6 h, t0], divided by 6                 |
| Developer    | `dev_sold_frac`                                  | dev-address sell USD / dev-address buy USD in this pool; NaN if no dev buys in this pool or dev unknown     |
|              | `dev_sell_usd_log`                               | log dev-address sell USD before t0; NaN if the developer address is unknown                                 |
|              | `dev_sells_n`                                    | count of dev sells before t0; NaN if the developer address is unknown                                       |
|              | `dev_first_sell_h`                               | hours from creation to first dev sell (cap 72; −1 if none); NaN if the developer address is unknown        |
| Price path   | `ret_since_open`                                 | price_t0 / price of the first non-anomalous trade − 1                                                       |
|              | `max_drawdown`                                   | max over trades ≤ t0 of (1 − price / running max price)                                                     |
|              | `vol_realized_1h`                                | stdev of log returns between consecutive 1-minute last prices over (t0 − 1 h, t0], minutes without trades carried forward; NaN if < 5 non-anomalous priced trades in the hour or < 2 returns |
|              | `minutes_since_last_trade`                       | at t0                                                                                                       |

- All features are numeric; categorical inputs are one-hot.
- Missing values are explicit `NaN` (LightGBM missing handling).
- Feature vectors are serialized as RFC 8785 canonical JSON, floats rounded to 6 dp, and hashed into each
  prediction record. The vector is an object `{feature_name: value}`; NaN is written as `null`. The model is
  evaluated on the same rounded values.

**Computational details (part of F1):**

- **Trade price.** The USD price of a trade is the price of its base-mint leg: `price_to_in_usd` when the
  `to` token is the base mint, otherwise `price_from_in_usd`. A trade without that price is left out of price
  features but still counts as a trade. A null `volume_in_usd` counts as 0. Trades with the same timestamp are
  ordered by (block timestamp, block number, trade id); a trade id seen twice keeps the most recently fetched
  copy.
- **Windows.** "Last 1 h / 6 h" is `(t0 − X, t0]`. "First 1 h" is `[created, min(created + 1 h, t0)]`. "Since
  creation" is every fetched trade at or before `t0`; trades are fetched from `created − 60 s`.
- **Liquidity events** are those with timestamp strictly before `t0`. If the event pages are capped before
  all events before `t0` are read, `lp_events_n` and `lp_removed_usd_frac` are NaN.
- **Developer.** Dev trades include anomalous ones. `dev_sold_frac` is NaN when dev buy USD is 0.
- **`vol_realized_1h`.** Minute k covers `(t0 − 3600 + 60k, t0 − 3600 + 60(k + 1)]`, k = 0…59. An empty
  minute carries the previous price, seeded from the last price at or before `t0 − 1 h`. Natural log returns;
  sample standard deviation (n − 1).
- **Time of t0.** `hour_utc_sin/cos` = sin/cos(2π·h/24) with h the fractional UTC hour of `t0`; `is_weekend`
  = Saturday or Sunday UTC.
- **`reserve_growth`** is exactly 1 at the 1 h decision point. The `lp_removed_usd_frac` denominator includes
  the `t0` snapshot.
- **Launchpad signals** are read from tokenInfo at the first prediction job of the pool at which tokenInfo is
  available, and stored; they are NaN until then. They are
  literal API fields, not launchpad identities: tokenInfo exposes no letsbonk or bags category, and some bags
  tokens carry `pump-fun` (measured 2 Dec 2026).

## 5. Models and baselines

| Id   | Model | Notes |
| ---- | ----- | ----- |
| A    | Base rate per (head × DEX × offset bucket), fallbacks in §6 | frozen version committed with each model hash; its `p_a` is in every record |
| B    | Logistic regression, standardized features (NaN → train-fold median plus a missing indicator), L2, isotonic-calibrated on the calibration fold | frozen version committed with each model hash; its `p_b` is in every record |
| C    | GT Score at t0 → isotonic map to probability; rows with null GT Score get C's fitting-set base rate | fitted once per head, at the first resolver run after every record with s in the first 7 days after the first prediction batch committed after the protocol memo is resolved or `unresolvable`; scored only on records with s after that period |
| Main | LightGBM binary (≤ 400 trees, ≤ 31 leaves, monotone constraints listed in the model card before the first fit; early stopping on log loss of a pool-grouped, time-ordered inner hold-out taken from the training fold only), then isotonic calibration fitted on the calibration fold (§6) | the validation fold is used once per model hash, for reporting only |

Baselines on the forward track record are scored only with the `p_a` and `p_b` committed in each record; they
are never refitted after the fact. Comparisons with C use only records with s after C's fitting period, and
the model is scored on exactly those records too.

**Cold start (M0).** M0 is baseline A, frozen and hashed before the protocol commit, with one rate table per
head.

- **24 h head:** rates estimated on the pilot rows whose 24 h label had resolved when M0 was frozen. The pilot
  captured pools in waves from 2 Dec 2026 19:16 UTC until 3 Dec 2026 14:00 UTC at the latest. M0's model card
  (covered by its hash) lists the last wave used and the labelling time, and the numbers of rows, distinct pools and deaths per cell.
  Cells with fewer than 30 rows fall back as in §6. The §2 scope (quotes wSOL/USDC only) and the L1 label for
  H = 24 h apply, with `s` = capture time. Declared pilot deviations: `price_ref` is CoinGecko's latest
  base-token USD price at capture (megafilter `base_token_price_usd`); a pool absent from `pools/multi` in
  `[e, e + 2 h]` counts as delisted without the `e + 24 h` re-check; one OHLCV attempt at labelling time, at or
  after `e + 1 h`; pools are captured at ages in the windows 0.75–1.5, 5–7.5, 22–27 and 68–78 h (so some rows
  are younger than 1 h); the majors denylist is not applied; activity is screened by megafilter
  `tx_count_min = 20` over 6 h (GeckoTerminal's counter, which excludes anomalous trades), not by `trades/range`,
  so the pilot population is narrower than the forward population; rows are unique per (pool, offset bucket),
  keeping the first wave. Pilot rows are not committed forecasts and never enter the track record. Script:
  `tools/probe/scripts/m0-pilot.ts`; data: `docs/decisions/data/m0-pilot-*.json`.
- **72 h and 7-day heads:** M0 publishes the 24 h head's rate table (same cells, same §6 fallbacks) for both
  heads as a placeholder. It is not an estimate of the 72 h or 7-day rate and is expected (not guaranteed) to be
  too low. A megafilter-based 72 h estimate (pools listed by megafilter with pool age ≤ 156 h, sampled per
  creation hour; activity and `price_ref` from `trades/range` at or before `t0`; label conditions 1 and 3 only; no
  reserve filter, because the reserve at `t0` is not observable) was run before the freeze. Its cells,
  exclusions and data hash are in M0's model card as descriptive evidence only. It is not used: about 98% of its
  rows died, almost all of them by inactivity (zero volume over the last 24 h), in a population dominated by
  pools far below the $25,000 reserve scope. Its rates therefore do not describe the in-scope population.
- **M0.1 (pre-specified):** when every pilot row has a 72 h label, or at 2026-12-06 16:00 UTC (whichever comes
  first), M0.1 is built from the pilot rows resolved at that time. Its 24 h table is built as in M0, using every
  resolved pilot 24 h row. Its 72 h table is built in the same way from the pilot's 72 h labels (L1 for H = 72 h,
  with the pilot deviations listed above). Its 7-day head is a placeholder copy of its 72 h table. Nothing else
  changes. M0.1 is committed in an `RA1|model` memo and replaces M0 for new records, subject to the Replacements rule below. M0's records stay
  attributed to M0 and are reported like any other hash (§8).
- **Replacements:** after the protocol commit, the active hash may be replaced at any time by a model trained
  under §6 and committed in an `RA1|model` memo. A head that cannot be trained under §6 is `baseline_a` in that
  model (p = its frozen baseline A). M0.1 is committed at its pre-specified time only if M0 is still the active
  hash then; otherwise it is not committed, and this is stated in the report. Every hash's committed record is
  reported (§8).

## 6. Splits

- Training data: resolved forward records only. Features are the committed feature vectors (matched by
  `features_sha256`); they are never recomputed.
- Folds are assigned per pool by `pool_created_at`, with cut times T_a < T_cut ≤ T_end chosen before any
  validation-fold row is scored and written in the model card:
  - **train:** pools created before T_a, using only rows with window end `e ≤ T_a`;
  - **calibration:** pools created in [T_a, T_cut), using only rows with `e ≤ T_cut`;
  - **validation:** pools created at or after T_cut, all rows with `e ≤ T_end`.
- T_a, T_cut and T_end are stored in `model.json` (so they are covered by `model_hash`), and the hash is
  committed in an `RA1|model` memo before its validation fold is scored. Every model hash scored on a validation
  fold is listed in the report (§8, §9), whether or not it was used for forecasts.
- Therefore no pool is in more than one fold, and every label window in train or calibration closes before any
  validation pool exists. The calibration fold is about 20% of the pools before T_cut.
- Hyper-parameters, monotone constraints and feature choices are fixed using the train fold only (inner
  pool-grouped time split). Isotonic calibration (for B and Main) is fitted on the calibration fold only.
- Baseline A rates are frequencies on the train fold per (head × DEX × offset bucket). A cell with fewer than
  30 rows falls back to (head × DEX), then to (head). A head cell with fewer than 30 rows is used as is and
  flagged in the model card.
- If a head has fewer than 100 validation pools under these rules (expected for the 7-day head before 15 Dec),
  its out-of-sample validation is reported as "not yet evaluable". It is never replaced by a different split.

## 7. Metrics and the confirmatory test

**Population.** Every metric is computed per head over committed prediction records whose outcome is resolved
(§3), one row per record, each row weighted equally. Per-offset-bucket and per-DEX breakdowns are descriptive
only.

**Metrics** (computed on the committed, clipped probability `p_death`, written p below):

- Brier score = mean (p − y)² (primary);
- log loss with p clipped to [1e-6, 1 − 1e-6];
- ROC-AUC (Mann–Whitney, ties count 0.5; reported as NaN if a set has no events or no non-events);
- ECE with 10 equal-mass bins: rows sorted by p, ties broken by prediction id, split into 10 contiguous groups
  whose sizes differ by at most 1; ECE = Σ (n_b/n)·|mean p_b − mean y_b|;
- reliability diagram over the same bins.

**Confidence intervals.** Percentile bootstrap, 1,000 resamples, resampling pools with replacement (all rows
of a pool together), seed 20261203. Comparisons are paired: model and baseline are scored on the same
resampled rows in each replicate. A bootstrap that resamples UTC commit days is also reported. For the
confirmatory test the wider of the two intervals is used; elsewhere the day bootstrap is a sensitivity check.

**Minimum sample.** A metric for a (head, model hash) cell is published as a result only if it has ≥ 200
resolved rows from ≥ 100 distinct pools with ≥ 20 deaths and ≥ 20 survivals. Below that, n and the event count
are shown with the label "insufficient sample", and no comparison claim is made. The same thresholds apply
to every pooled cell, including the confirmatory test.

**Confirmatory test (the only one).** The analysis time is 2026-12-15 00:00 UTC. The test may be computed
later, but its rows are fixed by the analysis time. For a head H, the *eligible rows* are records of the forward
committed track record (§8.2) with `h` = H that meet all of these: (a) committed under a model hash whose
published `model.json` has `kind` other than `rates` and whose head H in that `model.json` is not `baseline_a`
(so M0, M0.1, any later rate-table model, and any head that publishes baseline A itself are excluded); (b) window
end `e` ≤ 2026-12-13 18:00 UTC (analysis time − 30 h); (c) outcome `dead` or `alive` (not `unresolvable`),
recorded in a resolve batch whose transaction confirmed on-chain at or before the analysis time (if a record's outcome was corrected under §9, the latest correction confirmed at or before the analysis time is used); (d) a committed
`p_a`. Eligible rows are pooled across hashes. Records that meet (a) and (b) but not (c) or (d) are counted and
reported with the result. The minimum sample (above) is checked on the eligible rows. The test is run on the
eligible 72 h rows. Only if they do not meet the minimum sample is the test run once, in the same way, on the
eligible 24 h rows; otherwise the 24 h test is not computed. Exactly one confirmatory result is reported: "72 h:
beats / does not beat baseline A", "24 h (fallback): beats / does not beat baseline A", or "not evaluable" if
neither head meets the minimum sample. The 72 h head remains the primary head, and a 24 h result is always
labelled as the fallback. ΔBrier = Brier(`p_death`) − Brier(`p_a`) on the eligible rows. Its 95% CI is the wider
(upper − lower) of the pool bootstrap and the commit-day bootstrap. "Beats baseline A" means the upper bound of
that CI is < 0. From the first commit of a model hash with `kind` other than `rates` until the analysis time, every model hash committed for new records has `kind` other than `rates`; and once a committed hash has a head H ∈ {24 h, 72 h} that is not `baseline_a`, every hash committed for new records before the analysis time also has head H not `baseline_a`. Every committed `model.json` is
published; the test is computed once every committed hash's `model.json` verifies against its hash. If not every committed `model.json` verifies by 2026-12-15 12:00 UTC, this is reported as a protocol failure, not as "not evaluable". Numbers
shown before the analysis time are interim and descriptive and never support a "beats baseline A" claim.
Everything else (other heads, baselines B and C, AUC, ECE, the out-of-sample validation) is descriptive and is
reported without significance language.

**"Best-calibrated model"** (§9) means, among baseline A, baseline B and Main of the last model hash with
`kind` other than `rates` committed before the analysis time, the one with the lowest Brier score on that hash's
out-of-sample validation fold of the 72 h head; if that head is "not yet evaluable" (§6), of the 24 h head; if
neither is evaluable, or no such hash was committed, baseline A. Ties go to the simpler model (A < B < Main).

## 8. What is reported

Two results are reported separately, never pooled:

1. **Out-of-sample validation** on resolved forward rows (§6 split), per head, per model hash. A head whose
   split is infeasible (§6) is reported as "not yet evaluable".
2. **Forward committed track record.** Every prediction record committed on mainnet. It is reported per head
   and per model hash (every hash ever committed, including retired ones, with its first and last commit
   time), and also per head pooled over all hashes. There are no exclusions except rows marked `unresolvable`
   (§3). For every (head, model hash) cell the report shows:
   - the number of in-scope decision points that were due, committed, and skipped (with reasons); points
     skipped before the scope check (for example late, not found, budget, job error) are reported as "scope
     unknown" with their reason;
   - the number of `unresolvable` and `delisted` rows;
   - the Brier score with `unresolvable` rows set to y = 1 and to y = 0 (bounds).

   If `unresolvable` rows exceed 5% of a cell, that cell is labelled "incomplete".

Resolve batches contain outcomes of a single head. Each resolve batch commits its outcomes root and that
batch's Brier score on-chain (`RA1|resolve|…`).

## 9. Honesty rules

- If the confirmatory result (§7) is "does not beat baseline A" or "not evaluable", this is stated in the UI and
  README together with the head it refers to, and the best-calibrated model is shipped.
- Results are never hidden or re-run on a different window to look better.
- Any change to scope, label, features or this protocol creates a new version, with an ADR and a new on-chain
  commit. Earlier forecasts stay attributed to the version they were made under.
- A bug fix in feature or label code after this commit creates F2/L2 for new records. Records committed
  earlier keep their committed features; their outcomes follow the L1 text. If outcomes already committed
  deviate from the L1 text, corrected outcomes are committed in a new resolve batch that references the old
  one, and both are reported.
- Every model hash ever committed is listed in the report with its record counts, including hashes that were
  replaced or performed badly.
