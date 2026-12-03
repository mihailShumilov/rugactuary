# Model card template (M0 / M1 and later)

One card per model hash. The card is embedded in `model.json` as its `card` object (so `model_hash` covers it) and
is rendered from it for the public site. Each card also states which heads are real estimates, which are
placeholder copies and which are `baseline_a`. Fill every field from the artifact or mark it **TODO**; never
estimate. Add the card to the `RA1|model` memo flow: the hash is committed before the validation fold is scored.

## 1. Identity

- Model name: M0 / M1 / ...
- `model_hash`: **TODO** (sha256 of JCS(model.json without `model_hash`))
- Kind: `rates` (baseline A) | `logistic` (B) | `lightgbm` (Main)
- Previous hash (for the `RA1|model` memo): **TODO**
- Protocol version / label version / feature version: P1 / L1 / F1
- Frozen at (UTC): **TODO**
- Commit transaction of the `RA1|model` memo (for M0: the `RA1|protocol` memo, <!-- PROTOCOL_TX -->[`3SQB1FSC…`](https://solscan.io/tx/3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8) (slot 477103145, 3 Dec 2026 20:21 UTC; memo `RA1|protocol|7b0d0bd9…|8d82a067…`, M0 model hash `8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f`)): **TODO**
- `model.json` published at `public/models/<hash>.json` and verified against its hash: **TODO**
- Sizing support: does the model carry a 90th-percentile loss-given-death table (`lgdP90`)? A rates model does not,
  so it gets no sizing and no buy (ADR 005, ADR 008): **TODO**
- Heads: 24 h / 72 h / 168 h. For each head: is it estimated for this head, or a placeholder copy of another head's
  table (state which)?

## 2. Intended use and out-of-scope use

- Intended: a probability of soft death at the stated horizon for pools in scope (protocol section 2), and, for
  models with a loss table, the expected loss and the loss in a bad death (90th percentile) used for sizing.
- Not intended: judging intent, fraud or scams; pools outside scope; any horizon marked as a placeholder.
- Output is a **Rug Actuary estimate**, not financial advice.

## 3. Training data

- Source: forward committed records / pilot cohort (state which). Pilot rows are never part of the track record.
- Backfill rows used: **0** (`data.backfill_rows` in the card). Backfill is descriptive only (ADR 007); a card with
  backfill rows or a protocol deviation is refused by the exporter and by the model loader.
- Waves used and labelling time: **TODO**
- Rows, distinct pools, deaths, per head and per cell: **TODO** (table)
- Cells with n < 30 and how they fall back (head x DEX x decision point -> head x DEX -> head); cells used as is and
  flagged: **TODO**
- Declared deviations from L1 (pilot only): `price_ref` source, absent-pool rule, OHLCV attempts, offset-bucket age
  windows, denylist, activity screen, one row per (pool, bucket): confirm each or list changes.
- Exclusions and counted reasons: **TODO**
- Data files and their sha256: **TODO**
- Descriptive-only evidence not used for any rate (for example the megafilter 72 h run): **TODO**

## 4. Features and constraints

- Feature version F1; feature list is protocol section 4. List any feature the model does not use.
- Monotone constraints (declared before fitting): **TODO** (n/a for `rates`)
- Missing-value handling: NaN explicit; logistic uses train-fold median plus missing indicator.

## 5. Splits and calibration

- T_a, T_cut, T_end: **TODO** (stored in `model.json`)
- Fold sizes (pools, rows, deaths) for train / calibration / validation: **TODO**
- Calibration method and fold: isotonic on the calibration fold only (n/a for `rates`).
- Hyper-parameters, chosen on the train fold only: **TODO**

## 6. Evaluation

Report only what the protocol allows. Use `report.json` as the single source; cite its path and sha256.

| Head | Rows | Pools | Deaths | Brier | Brier A | Brier B | Brier C | Log loss | AUC | ECE | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 24 h | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | evaluable / insufficient sample / not yet evaluable |
| 72 h (primary) | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | |
| 168 h | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | TODO | |

- Confidence intervals (pool bootstrap, 1,000 resamples, seed 20261203): **TODO**
- Reliability diagram: **TODO** (link)
- Forward track record for this hash: due / committed / skipped (with reasons) / unresolvable / delisted, and Brier
  with unresolvable set to 1 and to 0: **TODO**
- Confirmatory test (only non-rates hashes and heads that are not `baseline_a`; 15 Dec 00:00 UTC): head (72 h
  primary, 24 h fallback), delta-Brier, 95% CI (wider of pool and commit-day bootstrap), verdict (beats baseline A /
  does not / not evaluable / protocol failure): **TODO**
- Loss tables used for sizing (cohort LGD, LGD p90, survivor loss, with n per cell): **TODO**

## 7. Limitations (always include)

- Soft death is a price, liquidity or inactivity rule, not a scam label.
- Population: two DEXes, reserve >= $25,000, >= 20 trades in 6 h, age 1 h to 7 days.
- Placeholder heads and expected direction of bias, if any (M0: 72 h and 7-day heads copy the 24 h table, expected
  but not guaranteed to be too low).
- Sample sizes against the minimum-sample rule; cells labelled "insufficient sample".
- Pilot-versus-forward differences in activity screening and `price_ref`.
- Delisted rows count as dead in the primary analysis; sensitivity with delisted as alive: **TODO**.
- Time coverage: the model has seen at most the period **TODO**; behaviour in other market regimes is unknown.

## 8. Maintenance

- Replacement rule: a new hash for any change; old hash stays reported with its record counts and first/last
  commit time.
- Contact / issue link: **TODO**
