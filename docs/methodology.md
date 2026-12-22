# Methodology (public page source)

Source for a future `/method` page (the web app has no such route yet; this file is the public text). This page
summarises `docs/protocol.md` (version P1). If the two ever differ, the
protocol wins. The protocol file's SHA-256 is committed on Solana mainnet (`RA1|protocol|...`). Transaction:
<!-- PROTOCOL_TX -->[`3SQB1FSC…`](https://solscan.io/tx/3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8) (slot 477103145, 3 Dec 2026 20:21 UTC; memo `RA1|protocol|7b0d0bd9…|8d82a067…`, M0 model hash `8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f`) Protocol sha256: `sha256sum docs/protocol.md`.

Probabilities on this site are **Rug Actuary estimates**. Data provided by CoinGecko. On-chain data provided by
GeckoTerminal.

## 1. What is predicted

For a pool in scope, at prediction time `t0`: the probability that the pool is in a **soft-dead** state at the end
of a window of length H, where H is 24 h, 72 h or 7 days. The window starts at the block time `s` of the Solana
transaction that commits the forecast. The label is the state at the window end, not "ever dead during the window":
a pool that collapses and then recovers before the end is labelled alive. Each horizon is a separate head,
evaluated separately. The **72 h head is the primary evaluation head**; the 7-day head is the headline number, but
before 15 Dec 2026 it has no out-of-sample validation (section 8).

Soft death is a price collapse, a liquidity collapse or inactivity. It is not a claim about intent, fraud or scams.

## 2. Scope

A prediction exists only if all of these hold at `t0`; otherwise the site shows the reason instead of a number.

1. Solana; DEX is PumpSwap (`pumpswap`) or Meteora DAMM v2 (`meteora-damm-v2`).
2. Quote token is wSOL, USDC or a tokenized stock.
3. Pool age between 1 h and 7 days.
4. At least 20 trades (anomalous included) in the 6 h before `t0`.
5. Observed reserve at `t0` of at least $25,000 (never reconstructed; ADR 001).
6. Base mint is not on the majors denylist.
7. A non-anomalous trade price exists at or before `t0`.

Decision points are at pool creation + 1, 6, 24 and 72 h. A point more than 30 minutes late is skipped, and a
forecast that cannot be committed within an hour of `t0` is skipped and counted (never committed late).

## 3. Why forward data only

ADR 001 found that CoinGecko's pool index keeps almost no drained pools after about 7 days (pools per creation
hour fall from roughly 100-185 to roughly 25 between 168 h and 180 h, and the missing class is reserve < $1). A
historical window is therefore survivor-only. Reserve reconstruction from trade flow missed its target (median
absolute error 83%). So the dataset is built forward: every discovered pool is recorded at creation and its outcome
is resolved from its own end-of-window state.

A separate backfill (ADR 007) can add point-in-time rows for pools up to about 96 h old. It is **descriptive only**:
cohort context, feature sanity checks and base rates labelled as lower bounds. Backfill rows are never forecasts,
never committed, never resolved by the resolver and never training data; the training, export and model-loading
code refuse a model whose card records any backfill row. Using them for training would need a new protocol
version with its own on-chain commit.

## 4. Label L1

Window `[s, e]`, `e = floor_to_hour(s + H)`. Reference values come from the committed record: `price_ref` (USD
price of the last non-anomalous trade at or before `t0`) and `reserve_ref` (reserve in the `t0` snapshot). End
values come from hourly OHLCV (last close carried forward after the last trade, volume 0) and from the first pool
observation in `[e, e + 2 h]`.

A pool is **dead** if any of:

1. Price collapse: end price <= 10% of `price_ref`.
2. Liquidity collapse: end reserve <= max($2,000; 15% of `reserve_ref`).
3. Inactivity: summed USD volume of the last I(H) hours before `e` is below $100, with I = 12 h (24 h head),
   24 h (72 h head), 48 h (7-day head).

Decision order, exactly one outcome per row: (1) price or inactivity from a valid OHLCV series, whatever the
reserve; (2) **delisted** (pool absent from two successful observations, at `e` and at `e + 24 h`) counts as dead;
(3) no valid OHLCV after 3 attempts is `unresolvable: ohlcv`; (4) no usable reserve observation is `unresolvable:
reserve`; (5) otherwise reserve decides. Unresolvable rows are excluded from point metrics and reported as bounds
(Brier with them set to 1 and to 0). A sensitivity analysis counting `delisted` as alive is always shown next to the
primary one.

## 5. Features F1 (summary)

All features are computed in one file (`packages/core/src/features.ts`) from data with timestamp <= `t0` only:
trades, closed candles, creation-time metadata, liquidity events before `t0`, and decision-point snapshots <= `t0`.
Current-state fields (holder counts, top-10 share) never feed a feature. Feature vectors are canonicalised (RFC
8785), rounded to 6 decimals, hashed, and the hash is committed in each record; features are never recomputed for a
past `t0`.

Groups: context (age, decision point, DEX, quote, two literal launchpad API fields, time of day); liquidity
(reserve, reserve growth since the 1 h snapshot, LP removal fraction, LP event count); flow (volume windows, trade
counts, buy/sell ratio, net flow, anomalous share); participants (unique traders, top-5 buyer share, new-buyer
rate); developer (sold fraction, sell size, sell count, hours to first sell, NaN when the developer address is
unknown); price path (return since open, max drawdown, realized volatility, minutes since last trade). Missing
values are explicit NaN. The full table with definitions is protocol section 4.

## 6. Models and baselines

| Id | Model | Role |
|---|---|---|
| A | Base rate per head x DEX x decision point, with fallbacks to head x DEX and then head (cells under 30 rows fall back) | frozen, its probability `p_a` is in every committed record |
| B | Logistic regression, standardized, L2, isotonic-calibrated | frozen, `p_b` in every record (not yet frozen for M0, so null) |
| C | GT Score at `t0` mapped to a probability by isotonic regression | fitted once per head on the first 7 days of records, scored only on later records |
| Main | LightGBM binary, at most 400 trees and 31 leaves, monotone constraints declared in the model card before fitting, then isotonic calibration | the model under test |

**M0 (cold start) is baseline A**, frozen and hashed before the protocol commit. Its 24 h table comes from a pilot
cohort with declared deviations from L1 (protocol section 5). Its 72 h and 7-day heads are copies of the 24 h table
and are placeholders, not estimates; a descriptive megafilter-based 72 h run is stored in the model card and is not
used (about 98% of its rows died, mostly by inactivity, in a population far below the $25,000 scope). M0 was frozen on 3 Dec (about 20:05 UTC). M0.1 (`3df0c0342c7e…`, 72 h table built from resolved pilot 72 h labels) replaced M0 for new records on 7 Dec 2026, one day late: the protocol set 6 Dec 16:00 UTC. Its `RA1|model` memo confirmed at 06:04:30 UTC on 7 Dec (slot 478478582, [tx](https://solscan.io/tx/4hgboArusjQWNWtG5qPuVDFP8nLLDLfGeG5mebyy39zNdfFfLBDxLj3hK9Sb6PtaAJnWRDRNGmNu8fcqU4eYhnEq)). The delay is a declared deviation, recorded in the hashed model card (`card.m01`, docs/decisions/data/m0.1/): the inputs depend only on windows closed before the cutoff, labels were fetched on 7 Dec, LGD and survivor loss are M0's unchanged. 819 records in 57 batches were committed under M0 between 6 Dec 16:00 UTC and the memo; they stay attributed to M0. M1 (`44d2bbbbf0ac…`, ADR 010), the first trained model (LightGBM + isotonic for the 24 h head; 72 h and 7-day heads
are baseline A placeholders), replaced M0.1 for new records on 7 Dec 2026 (memo slot 478508939,
[tx](https://solscan.io/tx/2MeZFYXRFSDsRLdjPKAtrZkgcdsyvCr9e4Ufg4PUG2zMUmn4pG9c3h8UPP8Cg2i5wQCDo8igMCJHH5e9d5qartKA)). Its
calibration fold had 5 survivals, so most pools get p = 0.999 (shown as ≥98%); its validation fold is empty ("not yet
evaluable"). M2 (pre-declared for 9 Dec) was not built because its cut rule found no qualifying split. M3 was built on 12 Dec and not released because it failed its pre-declared gate (4 calibrated levels below 0.98; the gate needs 5).

**Nightly models.** Since 16 Dec 2026 the 24 h head is retrained once a day (cut rule `cal20pct`, ADR 012). A build that
passes every gate is committed with a `RA1|model` memo and becomes the live model; every build is listed at
`GET /api/model-runs`. The 72 h and 7-day heads stay baseline A placeholders. The confirmatory verdict of 15 Dec covers M1
only, and a passed gate is not evidence of skill. Every model
hash ever committed is listed in the report, including replaced ones.

**No reverting.** Before the analysis time, no `rates` hash may be committed after the first non-rates hash, and no
hash may carry baseline A on a head (24 h or 72 h) after a hash trained that head. The guard runs in the
confirmatory run and in the model-commit route (ADR 009).

## 7. Calibration, splits and metrics

**Splits.** Resolved forward records only, with the committed feature vectors. Folds are assigned per pool by
creation time with cut times T_a < T_cut <= T_end written into `model.json` (so covered by the model hash) before any
validation row is scored: train (pools before T_a, windows closed by T_a), calibration (pools in [T_a, T_cut)),
validation (pools at or after T_cut). No pool is in two folds. Hyper-parameters and features are fixed on the train
fold only. Isotonic calibration is fitted on the calibration fold only. The model hash is committed in a
`RA1|model` memo before its validation fold is scored. A head with fewer than 100 validation pools is reported as
"not yet evaluable"; the split is never changed to make it feasible.

**Metrics** on the committed, clipped probability: Brier score (primary), log loss, ROC-AUC, ECE with 10 equal-mass
bins, and the reliability diagram over the same bins. Confidence intervals: percentile bootstrap, 1,000 resamples,
resampling pools (all rows of a pool together), seed 20261203, paired between model and baseline. A bootstrap that
resamples UTC commit days is also reported; for the confirmatory test the wider of the two intervals is used,
elsewhere the day bootstrap is a sensitivity check.

**Minimum sample.** A cell (head, model hash) is published as a result only with at least 200 resolved rows from at
least 100 pools, at least 20 deaths and at least 20 survivals. Otherwise: "insufficient sample" with n and the event
count, and no comparison claim.

## 8. Two results, never pooled

1. **Out-of-sample validation** on resolved forward rows, per head and per model hash; "not yet evaluable" when the
   split is infeasible (expected for the 7-day head before 15 Dec).
2. **Forward committed track record**: every forecast committed on mainnet, per head and per model hash, and pooled
   over hashes. For each cell: points due, committed and skipped with reasons (points skipped before the scope check
   are "scope unknown"), counts of `unresolvable` and `delisted`, and Brier with unresolvable rows set to 1 and to
   0. A cell with more than 5% unresolvable is labelled "incomplete".

Resolve batches carry outcomes of a single head and commit that batch's Brier score on-chain.

## 9. Confirmatory test (pre-registered)

There is exactly one confirmatory test. It runs once, at **2026-12-15 00:00 UTC** (analysis time).

- **Rows:** forward committed records whose `model.json` has a `kind` other than `rates` and whose head is not
  `baseline_a` (so M0, M0.1, any rate-table model and any head that publishes baseline A itself are excluded);
  pooled across those hashes; windows closed and resolved by the analysis time (ADR 009).
- **Primary head 72 h, fixed fallback 24 h.** The 72 h rows are used if they meet the minimum sample (section 7).
  Only if they do not, the same test is run once on the eligible 24 h rows; otherwise the 24 h test is never
  computed. Exactly one result is reported: "72 h: beats / does not beat baseline A", "24 h (fallback): beats /
  does not beat baseline A", or "not evaluable". A 24 h result is always labelled as the fallback.
- **Statistic:** delta-Brier = Brier(model) - Brier(baseline A, the committed `p_a`) on the same rows.
- **Decision rule:** the model "beats baseline A" if and only if the upper bound of the paired 95% interval of
  delta-Brier is below 0. The interval is the wider of the pool bootstrap and the commit-day bootstrap
  (1,000 resamples, seed 20261203).
- **Protocol failure:** the test is computed once every committed hash's `model.json` verifies against its hash. If
  not all verify by 2026-12-15 12:00 UTC, the result is a protocol failure, which is reported as such and not as
  "not evaluable".
- Numbers shown before the analysis time are interim and descriptive and never support a "beats baseline A" claim.
  Everything else (other heads, baselines B and C, AUC, ECE, out-of-sample validation) is descriptive and reported
  without significance language.

## 10. What we report if we do not beat baseline A

- The result is stated plainly in the UI and the README, with the interval and the sample size.
- The best-calibrated model is shipped, meaning the lowest Brier on the 72 h out-of-sample validation fold, ties
  going to the simpler model (A before B before Main). That may be baseline A itself.
- Results are never hidden or re-run on another window. Any change to scope, label, features or protocol is a new
  version with a new on-chain commit; earlier forecasts stay attributed to their version. Bug fixes create F2 or L2
  for new records, and corrected outcomes go into a new resolve batch that references the old one, with both reported.
- The remaining value claims stand on their own: forecasts committed before outcomes, a public verifier, and
  sizing that shows expected loss next to loss-if-dead.

## 11. From probability to size

Sizing is separate from the forecast and uses only the committed `p_death` of the model's loss head (72 h for the
current models), cohort loss tables from the model, the pool's reserve at `t0` and its fee (ADR 005, revision 2).

- Losses compound: entry slippage shrinks the value held, then the price loss and the exit slippage apply to what
  is held. Exit slippage is constant-product at the reserve at `t0`; for a dead position it is evaluated at the
  collapse threshold (15% of `reserve_t0`).
- `EL(S)` is the expected loss over both outcomes (dead and alive). `Tail(S)` is the loss in a **bad death**, the
  90th percentile of loss given death, shown as "in a bad death (90th pct) you lose", not as a worst case.
- The user gives **T**, "max I can lose if it dies", and optionally **B**, "average loss I'm ok with".
  `S* = max S <= min(T, S_cap)` with `Tail(S) <= T` and, if B is set, `EL(S) <= B`.
- **With T alone the size equals `min(T, S_cap)` whatever p is.** The probability then shows in the expected-loss
  figure and in the hero odds, not in the size. Set B to let p shrink the size.
- A model without a 90th-percentile loss table (a rates model, including M0) gets no sizing and no buy.
- The page, the Blink and the server-side buy cap call one function, so for the same limits they show the same
  `S*`.

Sizing is a Rug Actuary estimate under these stated assumptions; it is not advice and not evaluated by the
confirmatory test.

## 12. Known limitations

See the README. In short: M0 heads for 72 h and 7 days are placeholders; the 7-day head has no out-of-sample
validation before 15 Dec; samples are small and thresholds above apply; the pilot cohort deviates from L1 in
declared ways; scope is two DEXes with reserve >= $25,000; no sizing with a base-rate model; soft death is not a scam label. Current sample sizes:
**TODO (from report.json)**.
