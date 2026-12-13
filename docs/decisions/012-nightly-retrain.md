# ADR 012 — Nightly retrain: cut rule `cal20pct`, release conditions and automation

Date: 2026-12-12. Status: accepted (pre-declaration). Basis: protocol P1 §5–§9 (which wins on any conflict), ADR 004,
ADR 009 and ADR 011. It replaces ADR 011 decision 5 (the nightly retrain). Everything else in ADR 011 stands.

This ADR is committed to `main` and to the public mirror **before** any model is fitted under it. Its git commit time is
the pre-declaration time.

## Context

ADR 011 declared a gate: the 24 h isotonic map needs at least 5 distinct values below 0.98. The rule `cal20-latest`
failed it twice: 3 values on the 10 Dec export (dry run) and 4 on the 12 Dec export (M3).

A likely cause is the rule. `cal20-latest` takes the latest T_a whose calibration fold has 20 survivals. The fold
therefore stays near 20 survivals however much data there is. An isotonic map fitted on so few survivals has few steps.
This is a hypothesis: no model was fitted to test it.

**This ADR was written after seeing both failures.** The gate is not changed. The cut rule is.

## Decisions

### 1. The cut rule `cal20pct`

Implemented in `ml/src/rugml/splits.py: cuts_cal20pct`. It is computed on the resolved rows of the 24 h head, from fold
counts only:

1. T_end = the latest resolved window end (whole hour).
2. T_cut = the latest whole hour that leaves at least 100 validation pools. Unchanged from ADR 011.
3. T_a = the latest whole hour < T_cut that meets all of these:
   - the calibration fold holds at least 20% of the pools of the train and calibration folds together;
   - the calibration fold has at least 50 rows, with at least 20 deaths and 20 survivals;
   - the train fold has at least 100 rows, with at least 10 per class.
4. If no T_a qualifies: `SplitError`, and no model is built that night.

**Why 20%.** Protocol §6 already says "the calibration fold is about 20% of the pools before T_cut". The figure comes
from there. It was not chosen by trying values. It is used as a floor with no upper limit: when the class minimums need
more pools, the share is higher. Pools that the §6 window purge leaves in no fold are not counted.

**What is known about real data.** The rule was not run on any real export. The published fold counts of ADR 011
already say this much:

- **10 Dec export (dry run).** The calibration fold held at least 32% of the pools. The 20% floor was already met, so
  `cal20pct` picks the same cuts there, and the model would fail the gate with the same 3 values.
- **12 Dec export (M3).** The calibration fold held 253 of 1,670 pools (15%). `cal20pct` picks an earlier T_a there, with
  more calibration pools. How many levels that gives is unknown.

So the rule only differs from `cal20-latest` once there is enough data, and it may still fail the gate. On synthetic data
the calibration fold grows with the number of pools, and under `cal20-latest` it does not (`ml/tests/test_gates.py`).

### 2. Release gates

The gates of ADR 011 decision 2 stay, including at least 5 distinct values below 0.98. The changes:

- The required cut rule is `cal20pct (ADR 012)`. The card must show the 20% share and the minimums of decision 1.
- Only the 24 h head is trained (`--train-heads 24`). The 72 h and 7-day heads stay `baseline_a`. Training them needs its
  own ADR, because the gate above only checks the 24 h map. The gate refuses a trained 72 h or 7-day head at any time.
- Losses come from the 24 h head (`losses --head 24`, `loss_head` = 24), as in M1. The site multiplies them by the
  probability of that head, and it is the only trained one. The default of `rugml losses` is the 72 h head, which M3 used.
  There the probability is only the base rate.

The engine checks the same gates again, on its own, before it stores a model.

### 3. Conditions for a memo and for activation

A nightly model is committed on-chain and activated only if all of these hold. The engine will enforce them (it is
switched on only with that code deployed), within the limits of decision 7:

- The time is at or after 2026-12-15 00:00 UTC.
- The confirmatory result is stored, and a confirmed `RA1|confirmatory` memo names its hash.
- The confirmatory result is "beats baseline A". Otherwise protocol §9 fixes which model ships, and nightly models are
  only built, gated and listed. They get no memo and are never active.
- Every gate of decision 2 passes.
- The nightly pipeline is switched on (`RETRAIN_ENABLED`). It is off by default.

**What §9 would mean here.** M1 is the last non-`rates` hash committed before the analysis time, and its validation fold
is empty. So if the result is "does not beat baseline A" or "not evaluable", §7 names baseline A as the model to ship:

- **Which table:** the `baseline_a` rates inside M1's model.json, with M1's loss figures, exported as a `rates` model.
  These are the `p_a` values M1 already commits in every record. Nothing is refitted.
- **The file is fixed now, before the result:** `docs/decisions/data/m1-a/model.json`, `model_id` `M1-A`, `model_hash`
  `5a055289f18f7bfcec0e2d46f9903b1630f7dfd37ceb2ee1dafca6bbaf85737f`. `trained_at` is M1's. It is built by
  `rugml baseline-model` from M1's model.json alone, and tests compare its rates and losses with M1's. Its 72 h and 7-day
  rates are copies of the 24 h rates, as they are in M1.
- **Who and when:** the owner sends its `RA1|model` memo by hand after the `RA1|confirmatory` memo confirms, on the same
  day, and then activates it. Until that moment M1 stays live, and the site shows the negative result.
- **If the result is `protocol_failure`:** §9 names no model. M1 stays, the failure is reported, and nothing is released
  nightly without a new ADR.

**What "beats" covers.** The verdict is about M1's records only. It is never claimed for a nightly model. Building and
gating every night is also a repeated attempt: some night will pass the gate partly by chance. That is why every build is
published, and why a pass is never reported as evidence of skill.

### 4. One build a day

- **Input:** that day's export, `datasets/F1/L1/<date>`. If it is missing, there is no build that day.
- **`trained_at`** is the export's creation time, so a rerun on the same export gives the same hash.
- **Every build is recorded**, also when the split, a training step (`failed`) or a gate fails. The record is append-only,
  one per day, and public at `GET /api/model-runs`. A second, different build for the same day is refused. If the job
  itself breaks (no runner, no network), there is no record, and the day is reported as missing.
- **Commands** (`rugml nightly` runs exactly these): `train --cut-rule cal20pct --validation-pools 100 --train-heads 24`,
  `losses --head 24`, `export --model-id N-<date>`, `golden`, `gate`, then the TS parity test. A parity failure is recorded
  as a failed gate.
- **No build before the analysis time.** `rugml train` refuses committed records before 2026-12-15 00:00 UTC, under every
  cut rule.
- **First build:** the export of 2026-12-16, whatever the confirmatory result. If the pipeline is not running by then, each
  day from 16 Dec until the first build is reported as missing, with the reason. The start date is not chosen later.
- **The switch.** `RETRAIN_ENABLED` is a line in `apps/engine/wrangler.jsonc`, so every change is a commit, copied to the
  public mirror, and it is also written in ADR 002's operations log with the reason. The job runs on GitHub Actions in the
  public mirror (`rugactuary`), so its logs are public, and it reads the same line there. GitHub can also stop a scheduled workflow without a commit; such days are reported as missing too. A day without a build while the switch is on is reported as
  missing. The switch is not used to skip nights because of their results.

### 5. Validation

After a nightly model's memo confirms, its validation fold is scored once and recorded, whatever the result. The fold
holds just over 100 pools, and the §7 minimum is 200 rows with 20 per class. So the usual record is "insufficient sample"
with counts and no Brier score (M3's fold had 113 rows and 8 alive). It is descriptive. It does not decide activation, because protocol §5 allows the validation fold for reporting only.

Validation folds of consecutive nights overlap: each holds roughly the latest 100 pools. The nightly scores are
therefore not independent, and they are never pooled or counted as repeated evidence.

### 6. Interrupted nights, rollbacks and manual switches

- **Interrupted night.** The job repeats the memo call through timeouts and conflicts. If a night still stops between its
  memo and its activation, the next job activates that model first, if decision 3 still holds. Without this, the rule
  that a model has only one successor would block every later night. If its validation fold was not scored that night, it
  is reported as not scored.
- **Rollback.** The owner can make an earlier committed model active again. The job never undoes that. The same
  one-successor rule then refuses new nightly memos, so a rollback stops the releases until a new ADR. Builds go on.
- **Manual switches** (`/admin/commit/model`, `/admin/activate-model`) are for the §9 model and for rollbacks. They refuse
  a nightly build that failed its gates. A manual activation needs a reason, which is stored and public at
  `GET /api/model-runs`.

### 7. What the engine cannot check

The engine recomputes the hash, loads the model and checks the gates on the model file. It cannot check that the file
was trained as this ADR says: the fold counts in the card, the parity result and the validation report are the job's own
statements. Running decision 4's commands on that day's export checks them, but the exports are not public, so today only
the owner can do that.

So whoever holds `RETRAIN_TOKEN` could, after a "beats baseline A" result, have one forged model a day committed and
activated, and a forged validation report stored. The token opens no admin route, cannot choose memo text and cannot sign anything else. It will be kept in a GitHub
environment limited to `main`. In that job, actions are pinned to commits and dependencies to lockfile hashes, and no
dependency install scripts run. The dependencies still run in the process that holds the token. This risk is accepted.

### 8. Memos without a person

The owner authorised automatic `RA1|model` memos on 10 Dec 2026 (ADR 011) and confirmed the nightly pipeline on
12 Dec 2026. This covers only models that meet decision 3. Protocol memos are still sent by hand. (Changed on 13 Dec 2026: the confirmatory memo is sent by
the engine, ADR 003.)

## Consequences

- The active model is stored in D1 (`model_activations`, append-only), not in a deploy variable. `MODEL_HASH` is the
  starting value, used until the first activation.
- Each record still names the model that made it. Every hash stays listed with its own record (§8).
- The per-level line on token pages restarts with each hash. It shows nothing until a level has 20 resolved records, so
  with a new hash every night it will usually be empty.
- A nightly model is not expected to be much better than the last one. The point is a fixed process that uses new data.
- The free CoinGecko key ends on 31 Dec 2026. Without paid access, no new data arrives after that.
