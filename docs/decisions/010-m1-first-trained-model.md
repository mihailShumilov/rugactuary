# ADR 010 — M1, the first trained model: cut rule, retrain schedule, display of edge probabilities

Date: 2026-12-07. Status: accepted. Basis: protocol P1 §5–§7 (which wins on any conflict), ADR 004 (A1–A4),
model-critic review of the M1 candidate (FIX → fixed below).

## Context

The forward track record holds 914 resolved records (nightly export `datasets/F1/L1/2026-12-07`, manifest sha256
`e504cda8…`, copied to `docs/decisions/data/m1/data-manifest.json`): 879 resolved 24 h rows and 35 resolved 72 h
rows. The confirmatory test (§7) only counts records committed under a non-`rates` hash with e ≤ 13 Dec 18:00 UTC,
and its commit-day bootstrap needs as many UTC-day clusters as possible, so a trained model should go live early.

## Decisions

**Cut rule `a4-latest`** (`ml/src/rugml/splits.py: cuts_a4_latest`, `rugml train --cut-rule a4-latest`), on the
resolved rows of the 24 h head and using fold class counts only, never model scores:

1. T_end = the latest resolved window end (whole hour).
2. T_cut = T_end, or (with `--validation-pools N`) the latest whole hour that leaves ≥ N validation pools.
3. T_a = the latest whole hour < T_cut whose train and calibration folds meet the ADR 004 A4 minimums.

The rule and its text are written into `card.splits.cut_rule`, so they are covered by `model_hash`. The default
`propose_cuts` (pool-creation quantiles) was rejected for M1 because it left 43 train rows.

**M1** (`docs/decisions/data/m1/`): LightGBM 24 h head; 72 h and 7 d heads are `baseline_a` placeholders (copies of
the 24 h baseline A). Cuts T_a = 5 Dec 14:00, T_cut = T_end = 7 Dec 02:00 UTC. 24 h train fold 202 rows / 181 pools /
28 survivals; calibration fold 195 rows / 173 pools / 5 survivals; validation fold empty, so M1's out-of-sample
validation is permanently "not yet evaluable" (§6). Losses from the 24 h train fold (`loss_head` 24). The card's
`notes` record the cut choice, the single-regime caveat, known weaknesses and the pre-declarations below.

**Pre-declared before M1's memo:**

- M2 is built at 2026-12-09 12:00 UTC from the latest nightly export with the same rule and
  `--validation-pools 100`, so it has a validation fold ("best-calibrated model", §7, needs one). If no cuts
  qualify, M2 is not built and this is reported. M2 is not a reaction to interim track-record numbers.
- No trained 72 h head is attempted before the analysis time; §6 needs disjoint ≥ 73 h windows and the eligible
  72 h sample could not reach the §7 minimum. The confirmatory test is therefore expected to be the 24 h fallback.
- Until the analysis time every later hash has kind ≠ `rates` and a trained 24 h head (§7). There is no rollback to
  a rate table; the only remedy for a misbehaving model is another trained model that passes A4.

**Display of edge probabilities.** M1's isotonic map has three levels and gives p = 0.999 (the clip) to most tokens.
The calibration fold had 184 rows in that block and 0 survivors (95% upper bound on survival about 1.6%), which
supports roughly p ≥ 0.98, not 0.999. The UI and share texts show p ≥ 0.98 as "≥98%" and p ≤ 0.02 as "≤2%"
(`formatPDeath` in core). Committed values, the API and receipts are unchanged. Log loss for survivors priced at
0.999 will be large; it is reported, not hidden (descriptive, §7).

## Consequences

- Interim numbers before 15 Dec stay descriptive (§7). If M1 does not beat baseline A on the track record, the site
  says so.
- The ML parity test (`packages/core/src/model-parity.test.ts`) also checks M1's committed golden vectors.
