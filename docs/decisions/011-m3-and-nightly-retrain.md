# ADR 011 — M3 (cut rule `cal20-latest`) and the nightly retrain

Date: 2026-12-10. Status: accepted (pre-declaration). Basis: protocol P1 §5–§9 (which wins on any conflict),
ADR 004 (A1, A4), ADR 009 (model memos, no-revert rule) and ADR 010 (M1, `a4-latest`, pre-declarations).

This ADR is committed to `main` and to the public mirror **before** any model is fitted under it. Its git commit
time is the pre-declaration time.

## Context

M1 (`44d2bbbb…`) has three isotonic levels on its 24 h head. The resolved outcomes of its committed 24 h records
(10 Dec 2026, about 07:00 UTC; interim and descriptive, protocol §7) show the levels below 0.98 do not separate risk:

| Committed p (M1, 24 h) | Resolved | Dead | Observed |
|---|---|---|---|
| 0.999 | 744 | 737 | 99% |
| 0.833 | 51 | 22 | 43% |
| 0.2 | 37 | 16 | 43% |

Interpolated values between the knots (one record each) are left out of the table.

**This ADR is a reaction to those interim numbers.** That is why M3 is kept out of the confirmatory test by
construction (decision 4).

There are two causes, and both are in the fold design, not in the data volume.

1. **`a4-latest` minimises the calibration fold.** It takes the *latest* T_a whose calibration fold meets A4, which
   asks for ≥ 5 survivals. M1's calibration fold had exactly 5.
2. **The §6 window purge empties the calibration fold of survivors.** Calibration keeps only rows with e ≤ T_cut. For
   pools created close to T_cut, this drops the late offsets (24 h, 72 h), and survivors are concentrated in those
   offsets. What remains is offsets 1 h and 6 h, where about 99% die.

The fix is a calibration fold with more survivors, reached by moving T_a earlier.

**Fold class counts on the 10 Dec nightly export.** The export is `datasets/F1/L1/2026-12-10`, sha256
`d87ef5ae…`; 24 h rows: 2,180 resolved, 170 alive. These counts use class counts only, with no fit and no score.
For ≥ 100 validation pools:

| Calibration minimum per class | Train rows / alive | Calibration rows / alive | Validation rows / alive |
|---|---|---|---|
| 5 (`a4-latest`) | 1,080 / 88 | 55 / 5 | 117 / 4 |
| 10 | 941 / 82 | 155 / 11 | 117 / 4 |
| 20 | 687 / 61 | 393 / 21 | 117 / 4 |
| 25 | 646 / 59 | 434 / 28 | 117 / 4 |

**72 h head.** On the same export the 72 h head has 1,332 resolved rows, 52 of them alive. No T_a meets even the A4
minimums (≥ 5 per class) for its own folds. ADR 010 already pre-declared that no trained 72 h head is attempted before
the analysis time.

## Decisions

### 1. The cut rule `cal20-latest`

Implemented in `ml/src/rugml/splits.py: cuts_cal20_latest` and run with `rugml train --cut-rule cal20-latest`. It is
`a4-latest` with the calibration minimum raised to the §7 per-class minimum. It is computed on the resolved rows of the
24 h head, from fold class counts only:

1. T_end = the latest resolved window end (whole hour).
2. T_cut = the latest whole hour that leaves ≥ 100 validation pools. This makes M3's validation fold evaluable under §6.
3. T_a = the latest whole hour < T_cut that meets both of these:
   - the train fold has ≥ 100 rows with ≥ 10 per class (A4);
   - the calibration fold has ≥ 50 rows with ≥ 20 deaths and ≥ 20 survivals.
4. If no T_a qualifies: `SplitError`, and no model is built.

The rule name and text are written to `card.splits.cut_rule`, so they are covered by `model_hash`. `a4-latest` is
unchanged, and M1's card and hash still reproduce.

### 2. Release gates

These live in `ml/src/rugml/gates.py` and run as `rugml gate model.json`. They read the model.json only, with no
validation rows and no scores, so they can run before the memo. A model is released only if all of them pass:

- `kind` ≠ `rates`, and the 24 h head is trained (§7 no-revert).
- `card.data.synthetic` is false, and `backfill_rows` is 0 (ADR 007).
- The cut rule is `cal20-latest (ADR 011)`, with ≥ 100 validation pools.
- Before 2026-12-15 00:00 UTC, the 72 h and 7 d heads are `baseline_a` (ADR 010).
- **The 24 h isotonic map has ≥ 5 distinct output values below 0.98.** This is the problem this ADR exists to fix. M1
  fails this gate with 2.
- The TS parity test passes on the model's golden vectors (`packages/core`, as for M1).

### 3. M3: a one-off build before the analysis time

- **Data:** the nightly export `datasets/F1/L1/2026-12-12`, written by the 03:25 UTC run on 12 Dec. If that export
  is missing, the 13 Dec export is used and this is reported. No other export is substituted.
- **Commands:**
  1. `rugml train --cut-rule cal20-latest --validation-pools 100 --train-heads 24`
  2. `rugml losses`
  3. `rugml export --model-id M3 --trained-at <the build time>`
  4. `rugml golden`
  5. `rugml gate`
- **72 h and 7 d heads** stay `baseline_a` with `--train-heads 24`. Each uses its own train-fold baseline A table
  where one exists, otherwise the ADR 004 A1 copy.
- **Review:** the model-critic agent reviews M3's card before the memo, as for M1.
- **If the split raises, or a gate fails,** M3 is not committed. M1 stays active, and the failure and its reason are
  reported in ADR 002's operations log and the README.
- **One shot.** If M3 fails the split or any gate, no other model is built or committed before the analysis time:
  no other rule, minimum, export or seed.
- **Validation:** M3's validation fold is scored once, with `rugml evaluate`, after its memo confirms. It is reported
  whatever the result, as descriptive (§7, §8).

### 4. Activation time keeps M3 out of the confirmatory test

M3's `RA1|model` memo is sent **no earlier than 2026-12-12 19:00 UTC**, and `MODEL_HASH` is switched only after it
confirms. This is enforced in code, not only by procedure. `POST /admin/commit/model` refuses every model memo from
2026-12-10 00:00 UTC until 2026-12-12 19:00 UTC (`MODEL_MEMO_BLACKOUT` in `apps/engine/src/committer/model-guard.ts`).

The engine builds records under a hash only after that hash's memo confirms. The pool job checks this with
`modelCommittedOnChain` and otherwise skips the decision point. So every M3 record has a commit block time s later
than the memo's block time, which is at or after 2026-12-12 19:00 UTC. Its window end is
e = floor_to_hour(s + 24 h) ≥ 2026-12-13 19:00 UTC, which is past the §7(b) cutoff of 13 Dec 18:00 UTC. By §7(b),
**no M3 record is eligible for the confirmatory test.**

M1's eligible set consists of records with s < 12 Dec 19:00 UTC. It is the same whether or not M3 is activated, so the
switch cannot change which rows the test uses.

The test therefore runs on M1 alone: the 24 h fallback, as ADR 010 expected. Retraining in reaction to interim numbers
cannot affect the test result.

### 5. The nightly retrain, after the analysis time

From the first nightly export after **2026-12-15 00:00 UTC**, the pipeline runs once a night:

1. Pull the latest nightly export.
2. Run the commands of decision 3, with `--trained-at` set to the run time. `--train-heads` is not set: every head
   is fitted that meets the cut rule's folds and A4 (ADR 004), and the rest stay `baseline_a`.
3. Run the gates of decision 2.

**If every gate passes:**
- The model.json is uploaded to the public bucket.
- The `RA1|model` memo is sent automatically through `POST /admin/commit/model`. The owner authorised automatic
  memos on 10 Dec 2026, only for gated nightly models.
- The engine switches to the new hash after the memo confirms.

**If a gate fails,** the active hash stays and the failure is logged publicly.

Every hash ever built or committed is listed in the report (§8, §9), including failed and retired ones. Each
committed nightly hash's validation fold is scored once, after its memo confirms, and listed (§6).

**§9 comes first.** If the confirmatory result is "does not beat baseline A" or "not evaluable", §9 requires shipping
the best-calibrated model. §7 defines it from the last non-`rates` hash committed before the analysis time: baseline
A, B or Main, chosen by validation Brier. After the analysis time the nightly pipeline switches the active hash only
if that choice is Main. Otherwise the active hash ships the §9 choice, and nightly models are built, gated and listed
but not activated.

With a new hash every night, the per-hash level line on token pages will rarely reach 20 resolved records. The main
track record is the view pooled over hashes (§8.2).

The ADR 009 no-revert rule and the single-predecessor rule apply to every automatic memo.

Daily models change little: about 20 new survivals a day. The nightly run is there for a fixed, rule-driven process,
not for large jumps in accuracy.

### 6. Disclosure

The README, `/method` and the M3 model card state all of the following:

- M3 exists because M1's interim level record was poorly calibrated below 0.98.
- M3 is excluded from the confirmatory test by its activation time.
- The 72 h and 7 d heads are still placeholders.
- The gate thresholds (5 levels below 0.98) and the minimum of 20 per class were chosen **after** seeing M1's interim
  level table and the fold counts at minimums of 5, 10, 20 and 25. The minimum of 20 is the §7 per-class minimum.
  Those counts include validation-fold class counts (117 rows, 4 alive); no model was fitted or scored.
- M3's evidence is its own validation fold, which is small (about 4 survivals on the 10 Dec counts), and its forward
  track record.

## Consequences

- The confirmatory result on 15 Dec is about M1 only, and is published verbatim.
- From 12 Dec evening, the token pages show M3's numbers. The per-level track record line restarts for the new hash.
  It shows nothing until a level has ≥ 20 resolved records.
- `card.train_heads` records any pre-declared head exclusion.

## Addendum, 10 Dec 2026 ~08:35 UTC: dry run on the 10 Dec export (disclosed; the rules above are unchanged)

After this ADR was committed and pushed to the public mirror, the pipeline of decision 3 was run end to end on the
**10 Dec** export. The purpose was to check that it runs. This is not M3: it uses a different export, and the hash
was never uploaded or committed.

The run used the commands of decision 3 with `--model-id DRY`; hash `1dd2e25a…`.

**Results:**
- **Split:** T_a = 6 Dec 16:00, T_cut = 8 Dec 17:00 and T_end = 10 Dec 02:00 UTC. The 24 h calibration fold has 393
  rows, 337 pools and 21 survivals.
- **Pipeline:** export, golden and the TS parity test (`PARITY_MODEL_DIR`) all pass.
- **Gate: fails.** The 24 h isotonic map has 3 distinct values below 0.98 (0.600, 0.647, 0.935), plus 0.997. The gate
  needs 5.

**What this means.** `cal20-latest` takes the latest qualifying T_a. Its calibration fold therefore stays near 20
survivals however much data accumulates, so the ≥ 5-level gate may keep failing.

**Decision.** Following decision 3 (one shot), M3 is still built once on the 12 Dec export under the unchanged rule
and gate. If it fails, M1 stays active until the analysis time, and this is reported. Any change to the rule or the
gate for the nightly pipeline after 15 Dec will be a new ADR. It will state that it was written after this dry run.

## Outcome, 12 Dec 2026 ~07:50 UTC: M3 fails the level gate and is not released

M3 was built once, with the commands of decision 3, on the pre-declared export `datasets/F1/L1/2026-12-12` (sha256
`4ea41b9c…`; 5,744 rows, of which 3,131 are 24 h rows with 267 alive). Trained at 2026-12-12 07:45:25 UTC; hash
`d7c9a741d945b32ca064def788b07f30ed75dc79a6339cb97e22e60337cc8ea8`. Files: `docs/decisions/data/m3/`.

- **Split:** T_a = 9 Dec 02:00, T_cut = 10 Dec 18:00, T_end = 12 Dec 02:00 UTC.

| 24 h fold | Rows | Pools | Alive |
|---|---|---|---|
| Train | 1,763 | 1,417 | 144 |
| Calibration | 299 | 253 | 21 |
| Validation (class counts only, not scored) | 113 | 103 | 8 |

- **Gate: fails.** The 24 h isotonic map has 4 distinct values below 0.98 (0.001, 0.286, 0.481, 0.9). The gate needs 5.
  Every other check in `rugml gate` passes.
- **Not run, because the gate had already failed:** the TS parity test and the model-critic review.

**Decision, as pre-declared (decision 3).** M3 is not committed, not uploaded to the public bucket and not activated.
M1 stays the active hash through the analysis time. No other model is built or committed before then. M3's validation
fold is not scored, because a fold is scored only after its model's memo confirms (decision 3).

The miss is by one level. The gate was fixed on 10 Dec, before this build, so it is not relaxed now.

**Nightly retrain (decision 5):** not built. It is replaced by ADR 012.
