# Rug Actuary — Evaluation Protocol P1 (DRAFT)

> **Status: DRAFT — not yet committed.** The model-critic agent reviews this file before its sha256 is
> committed on Solana mainnet as the first Memo (`RA1|protocol|<sha256>|<model_hash>`). After that commit this
> file is immutable. Any change creates a new protocol version (P2) with its own commit. M1 findings are
> applied (ADR 001, Plan B: forward data only). Items still open for the model-critic review are marked `⟨REVIEW⟩`.

- Protocol version: **P1**
- Label version: **L1**
- Feature version: **F1**
- Horizons: **24 h**, **72 h** and **7 days** (primary). One head per horizon; each is evaluated separately.

## 1. What is predicted

For a long-tail Solana token pool in scope (§2), at prediction time `t0`, the probability that the pool
suffers a **soft death** (§3) within a window of length H ∈ {24 h, 72 h, 7 d} that starts at the forecast's
commit time. The 7-day head is the product's headline number. Soft death is
a price or liquidity collapse, or inactivity. It is not a claim about intent, fraud or scams.

## 2. Population (scope v1)

A prediction is in scope when **all** of these hold at `t0`:

1. Network `solana`; DEX ∈ {PumpSwap, Meteora DAMM v2}. CoinGecko DEX ids: `pumpswap`, `meteora-damm-v2`.
2. The base token is the long-tail token. The quote token ∈ {wSOL, USDC, tokenized stock (megafilter preset `rwa_stock`)}.
3. Pool age at `t0` ∈ [1 h, 7 d].
4. Activity: ≥ 20 trades in the 6 h before `t0`.
5. Reserve at `t0` ≥ $25,000, observed (`reserve_in_usd`). Reserves are never reconstructed (ADR 001).
6. The base mint is not on the majors denylist (SOL, USDC, USDT, JUP, BONK, WIF, …), kept in `packages/core/src/scope.ts`.

Decision points: `t0 = pool_created_at + {1 h, 6 h, 24 h, 72 h}`.
Out-of-scope tokens get no probability. The reason is shown instead.

## 3. Label L1

**Window:** `[s, s + H]`, H ∈ {24 h, 72 h, 7 d}.

- Forward (committed) forecasts: `s` = `block_time` of the commit transaction that contains the forecast.
  Forecasts are never backdated.
- There are no backfill rows in P1 (ADR 001: historical enumeration is survivor-only after ~7 days).

**Reference values:**

- `price_s`: the last trade price at or before `s`.
- `reserve_s`: the observed pool reserve in USD at `s`.

**Soft death = any of:**

1. **Price collapse:** the close of the last hour candle in the window ≤ 0.10 × `price_s`.
2. **Liquidity collapse:** the reserve at window end ≤ max($2,000; 0.15 × `reserve_s`).
3. **Inactivity:** zero trades in the final I(H) of the window: I = 48 h for 7 d, 24 h for 72 h, 12 h for 24 h. `⟨REVIEW⟩`

**Derived fields:**

- `death_time`: the earliest time from which condition 1 or 2 holds continuously to the window end, or the
  start of the inactivity stretch.
- `death_reason`: whichever condition fired first (`price` | `reserve` | `inactive`).
- `end_price_ratio`: last-hour close / `price_s`.
- `loss_frac`: `1 − end_price_ratio`, clipped to [0, 1].

**Data rules:**

- Price paths come from CoinGecko on-chain OHLCV hour candles with `include_empty_intervals=true`.
- A missing price in a quote endpoint is **not** death by itself. Only OHLCV candles and the reserve decide.
- OHLCV has no candles after the last trade; the last close is carried forward to the window end.
- Reserve at window end: observed (`pools/multi`). If the pool can no longer be fetched, condition 2 is not
  evaluated and the label is decided by conditions 1 and 3; such rows are counted and listed. `⟨REVIEW⟩`

## 4. Features F1 (point-in-time)

All features are computed in `packages/core/src/features.ts`.

**Allowed inputs:**

- trades with `block_timestamp ≤ t0`;
- OHLCV candles closed before `t0`;
- static metadata known at pool creation;
- liquidity events before `t0`.

Current-state fields (GT Score, holder counts, top-10 share) **never** feed a past `t0`. They are logged in
forward snapshots for the GT Score baseline and for analysis only.

| Group        | Feature                                                  | Definition                                                  |
| ------------ | -------------------------------------------------------- | ----------------------------------------------------------- |
| Context      | `age_h`                                                  | hours since pool creation at t0                             |
|              | `offset_bucket_{1,6,24,72}`                              | one-hot decision point                                      |
|              | `dex_pumpswap`, `dex_damm_v2`                            | one-hot                                                     |
|              | `quote_sol`, `quote_usdc`, `quote_stock`                 | one-hot                                                     |
|              | `launchpad_{pumpfun,letsbonk,bags,other}`                | one-hot, static at creation                                 |
|              | `hour_utc_sin`, `hour_utc_cos`, `is_weekend`             | time of t0                                                  |
| Liquidity    | `reserve_t0_log`                                         | log10 reserve USD at t0                                     |
|              | `reserve_growth` | reserve_t0 / first observed reserve (the 1 h snapshot) |
|              | `lp_removed_usd_frac`                                    | sum of `remove` liquidity events before t0 / peak reserve   |
|              | `lp_events_n`                                            | count of liquidity events before t0                         |
| Flow         | `vol_first_1h_log`, `vol_last_1h_log`, `vol_last_6h_log` | log10 USD volume                                            |
|              | `trades_last_1h`, `trades_last_6h`                       | counts                                                      |
|              | `buy_sell_ratio_6h`                                      | buy USD / sell USD, smoothed                                |
|              | `net_flow_6h_frac`                                       | (buys − sells) / reserve_t0                                 |
|              | `anomalous_frac`                                         | share of trades flagged `is_anomalous`                      |
| Participants | `uniq_traders_first_1h`, `uniq_traders_6h`               | distinct `tx_from_address`                                  |
|              | `top5_buyer_share`                                       | top-5 buyer addresses' share of buy USD since creation      |
|              | `new_buyer_rate_6h`                                      | first-time buyers per hour, last 6 h                        |
| Developer    | `dev_sold_frac`                                          | dev-address sell volume / dev buy volume (0 if no dev buys) |
|              | `dev_sells_n`                                            | count of dev sells before t0                                |
|              | `dev_first_sell_h`                                       | hours from creation to first dev sell (cap 72; −1 if none)  |
| Price path   | `ret_since_open`                                         | price_t0 / first price − 1                                  |
|              | `max_drawdown`                                           | max peak-to-trough so far                                   |
|              | `vol_realized_1h`                                        | stdev of 1-min log returns over the last hour (from trades) |
|              | `minutes_since_last_trade`                               | at t0                                                       |

- All features are numeric; categorical inputs are one-hot.
- Missing values are explicit `NaN` (LightGBM missing handling).
- Feature vectors are serialized as RFC 8785 canonical JSON, floats rounded to 6 dp, and hashed into each
  prediction record.

## 5. Models and baselines

| Id   | Model                                                                                                                                                                         | Notes                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A    | Base rate per (DEX × offset bucket)                                                                                                                                           | training-set frequency                                                                    |
| B    | Logistic regression, standardized features, L2, isotonic-calibrated                                                                                                           | also the fallback model M0                                                                |
| C    | GT Score observed at t0 → isotonic map to probability                                                                                                                         | forward rows only; fitted on the earliest resolved forward week, evaluated on later weeks |
| Main | LightGBM binary (≤ 400 trees, ≤ 31 leaves, monotone constraints where justified, early stopping on validation log loss) + isotonic calibration on a held-out calibration fold |                                                                                           |

**Cold start (M0).** Forward rows only start resolving on 4 Dec (24 h head). Until then, the committed
model M0 is baseline A estimated from pools created 1–6 days before the first commit. Megafilter still lists
dead pools while they are under ~7 days old (ADR 001), so this window is not survivor-only for the 24 h and
72 h heads. The 7-day head of M0 uses the 72 h rate as a lower bound until 7-day rows resolve. `⟨REVIEW⟩`

## 6. Splits

- Training data: resolved forward rows only (committed forecasts whose window has closed).
- **Time split by `t0`, per head.** Train on rows with `t0 < T_cut − H`; validate on `[T_cut, T_end]`. The
  purge of length H prevents label-window overlap.
- **Grouped by `pool_address`.** No pool appears in more than one of train / calibration / validation.
- Isotonic calibration is fitted on a calibration fold that is disjoint from the evaluation fold.

## 7. Metrics

- Brier score (primary);
- log loss;
- ROC-AUC;
- ECE with 10 equal-mass bins;
- reliability diagram.

95% confidence intervals use a bootstrap of 1,000 resamples, grouped by pool. Every baseline is evaluated on
exactly the same rows as the model.

## 8. What is reported

Two results are reported separately, never pooled:

1. **Out-of-sample validation** on resolved forward rows (section 6 split), per head.
2. **Forward committed track record.** Every forecast committed on mainnet before its window starts. Reported
   **per model hash and per head**, from the first commit onward, with no exclusions except forecasts whose outcome cannot
   be resolved because CoinGecko data is unavailable. Those are counted and listed.

Each resolve batch commits its outcomes root and batch Brier score on-chain (`RA1|resolve|…`).

## 9. Honesty rules

- If the main model does not beat baselines A/B (and C when available) on Brier, this is stated in the UI and
  README, and the best-calibrated model is shipped.
- Results are never hidden or re-run on a different window to look better.
- Any change to scope, label, features or this protocol creates a new version, with an ADR and a new on-chain
  commit. Earlier forecasts stay attributed to the version they were made under.
