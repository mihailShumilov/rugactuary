# ADR 004 — Offline ML pipeline: placeholder heads, inner hold-out, frozen configs, losses

Date: 2026-12-03. Status: accepted (implementation). Basis: protocol P1 §5–§7 (which wins on any conflict),
BUILD_SPEC §7.5–§7.8, the adversarial model review of `feat/ml-pipeline` (A1–A4) and the sizing review (B2, B3).

## Decisions

**A1 — heads without train rows (placeholder heads).** In the first days of the forward track record the 72 h and
168 h heads have no resolved rows in the train fold. Training does not fail: such a head gets the next shorter
head's baseline A table relabelled (24 → 72 → 168; a 168 h head copies the 72 h table, which may itself be a copy of
24 h), `heads[h] = {"kind": "baseline_a"}` (p = that baseline A, no baseline B), and the card records
`placeholder_heads`, e.g. `{"72": "copy of 24 h baseline A (no resolved train rows)"}`. Like M0's placeholder
heads, these are not estimates of the 72 h / 7 d rate and are expected (not guaranteed) to be too low. A model
without resolved 24 h train rows is not built.

**A2 — inner hold-out and evaluation.**

- The early-stopping hold-out is chosen on resolved train-fold rows only (latest-created 20% of pools). Inner-train
  rows are purged to `e ≤ min(pool_created_at of the hold-out pools)`, the §6 rule applied inside the train fold.
- If fewer than 50 inner-train rows remain, there is no early stopping: the pre-declared 100 trees
  (`fallback_trees` in `ml/config/main-f1.json`) are fitted on the whole train fold, and the card says so.
- `rugml evaluate` scores each model exactly as a record commits it: `round(clip(p, 0.001, 0.999), 6)`.
- The validation ledger is committed at `docs/decisions/data/validation-ledger.json`. `--model-memo-sig` (the
  signature of the `RA1|model` memo that committed the hash) is required and stored with the entry, so a
  validation fold is only scored for a hash already on-chain (§6). A second run for the same hash refuses.
  The tool does not read the chain, so before scoring the operator checks by hand (e.g. in an explorer or with
  `pnpm verify`) that the transaction's memo is exactly `RA1|model|<model_hash>` for this model.json and that its
  `block_time` precedes the scoring time. `--model-memo-block-time <unix s>` stores that block_time in the ledger
  entry (`model_memo_block_time`); a value not before the scoring time is refused.

**A3 — monotone constraints, frozen configs.** Kept (+1, risk rises with the feature): `dev_sold_frac`,
`dev_sell_usd_log`, `dev_sells_n`, `lp_removed_usd_frac`, `minutes_since_last_trade`. Dropped, because the
direction is not established: `reserve_t0_log` (the liquidity threshold is mostly relative, 15% of reserve_t0),
`max_drawdown` (a completed dump can stabilise), `vol_last_6h_log` and `trades_last_6h` (can be sell-off volume).
The reasons are in `ml/config/monotone-f1.json` (`unconstrained`). Both configs are `"status": "frozen"`; the card
holds their sha256 (`config_sha256`) and status. Changing either is a new model hash with a new card.

**A4 — calibration fold minimum.** A head is trained only if its calibration fold has ≥ 50 resolved rows with
≥ 5 deaths and ≥ 5 survivals (and its train fold ≥ 100 rows with ≥ 10 of each class); otherwise the head is
`baseline_a`.

**B2 — LGD_p90.** Trained models carry `lgd_p90 {by_cohort, default}` next to `lgd` (core `predictHead` returns
`lgdP90`; null for a `rates` model). `rugml losses` estimates `lgd`, `lgd_p90` and `survivor_loss` on resolved
train-fold rows of one head (default 72 h, the primary head) from the rows' outcome `loss_frac`: LGD = mean and
LGD_p90 = 90th percentile (numpy "linear") of the same dead rows; survivor loss = mean over alive rows; per cohort
`${dex}|${quote}` when it has ≥ 30 rows, else the pooled value; 6 dp. `rugml export --loss` requires all three.

**S1 — losses come from the head whose p feeds EL.** `rugml losses --head` defaults to 72 h. If the 72 h head
is a placeholder in fitted.json (`card.placeholder_heads`) or has no dead and alive train-fold rows with a loss, the
24 h head is used, and the card records `requested_head` and `fallback_reason`. `rugml export` writes the head
actually used as top-level `loss_head` (covered by model_hash). Core: `loss_head` (24 | 72 | 168) is required for
trained kinds; for `rates` models it is optional, because M0 / M0.1 were hashed without it, and absent means 24 h
(their losses come from 24 h pilot rows); `lossHeadOf(model)` returns it. The consumer computes EL with the p of
`loss_head`. The losses card also records, per cohort with both dead and alive rows and pooled, the raw
(unrounded, any n) mean LGD and survivor loss and whether LGD < survivor loss (`lgd_below_survivor_loss`): a flag
that the loss data or cohort needs a look before freezing.

**B3 — delisted deaths are total losses.** For LGD and LGD_p90 a `delisted` death counts as `loss_frac = 1`
(a pool that vanished from the index cannot be exited at a price). The count is in the card
(`losses.dead_delisted_as_total_loss`). Other rows with a null `loss_frac` are left out.

## Open

- The 7-day product number is not used for EL until a 7-day head can supply its own losses (S1).
