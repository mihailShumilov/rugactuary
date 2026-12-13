# ADR 003 — Resolver, label L1 code and track-record metrics

Date: 2026-12-03. Status: accepted (implementation). Basis: protocol P1 §3, §7, §8 (which wins on any conflict),
BUILD_SPEC §6.6 B, §7.7, §9.1–§9.2, ADR 002.

## Decisions

**Label code.** `packages/core/src/labels.ts` (pure). `decideOutcome` takes the committed record (rounded
`price_t0`, `reserve_t0`), `s` = commit `block_time`, the OHLCV state (`valid` series / `pending` / `failed` after 3
attempts), the collector's `end` and `recheck` rows and `now`, and returns a final outcome or "wait". It waits
whenever a later observation could still change the outcome: a pending OHLCV series blocks every step after 1; a
pool absent at `end` waits for the re-check (or for the re-check window to close); a missing `end` row waits for
`[e, e + 2 h]` to close.

**Resolver (`apps/engine/src/resolver`, cron `7 * * * *`).**

- Candidates: committed predictions of confirmed commit batches with `e + 1 h ≤ now` and no outcome, ordered by
  `e` (≤ 5,000 per run; a full page logs `resolver.candidate_limit`). A row that fails permanently (bad committed
  record, label invariant) is marked `resolver_ohlcv.status = 'invalid'` with the error, leaves the candidate set,
  and is counted as `invalid` in its metrics cell.
- OHLCV: `poolOhlcv` (`hour`, `aggregate=1`, `currency=usd`, `token=base`, `include_empty_intervals=true`,
  `before_timestamp=e`, `limit=H+2`), category `resolver`. Attempt k is due at `e + {1, 6, 24} h` and, after an
  outage, at least the protocol gap (5 h, then 18 h, minus 10 min cron jitter) after the previous one, so three
  attempts never bunch together. Table `resolver_ohlcv` (migration 0005) tracks attempts, with an append-only
  `attempts_log` (time, error, raw key of every attempt); the first valid series is kept (raw response in R2 RAW by
  the client, carry-forward series in `series_json`) and never replaced. A budget refusal, a 401, or any failure
  that is not CoinGecko's answer (network, timeout, gate or R2 error) stops OHLCV calls for the run and is not an
  attempt. At most 400 calls per run.
- Reserve: only the collector's `reserve_observations`; the resolver makes no `pools/multi` call.
- Outcomes are written once (`INSERT OR IGNORE … WHERE NOT EXISTS` a batch row with that id, so an outcome never
  joins a resolve batch an overlapping run already sealed; `resolved_at` = write time; one D1 batch per head) with the run's resolve batch id
  `r-<YYYY-MM-DDTHH:MM:SSZ>-<H>h` and the canonical record in `outcomes.record_jcs` (migration 0005). The run then
  seals one resolve batch per head: Merkle root of the outcome records, `brier=` over the batch's dead/alive rows
  from the committed `p_death`, `for=` from `commitBatchesHash`. Outcome rows whose batch was never sealed (run died)
  are sealed by a later run after 30 min.
- Committer change: for `resolve` batches, `advanceBatch` rebuilds the batch from `outcomes.record_jcs`, checks root
  and n against the built row, and writes `public/batches/<id>.jsonl` before every send and after confirmation
  (new store method `resolveOutcomes`). The resolve cron sends its new batches when the committer is configured;
  otherwise the collect cron's committer drives them as in-flight batches. A confirmed commit or resolve batch whose
  public JSONL or manifest is missing (a run died after `markConfirmed`) has them re-written on its next
  `advanceBatch`. A `ConcurrencyConflict` in a committer run is logged as `committer.lost_race`, reported as pending
  and never counted as a batch failure.
- Metrics: `metrics_snapshots` row per run (`json.v = 1`): per head, one cell per model hash and one pooled cell,
  with counts, Brier, log loss, AUC, ECE, reliability bins, unresolvable bounds, delisted-as-alive Brier, paired
  ΔBrier vs the committed `p_a` / `p_b`, minimum-sample flags for the cell and for each paired comparison,
  "incomplete" flag, skipped-record counts, and `overdue` (pending records past `e + 27 h`: stuck or invalid rows
  stay visible instead of disappearing). The
  nightly cron (`40 3 * * *`; the confirmatory test runs at `25 3 * * *` since 9 Dec) adds percentile bootstrap CIs (1,000 resamples, seed 20261203) grouped by pool and by
  UTC commit day, plus per-reliability-bin CIs of the observed rate (pool bootstrap, bin membership fixed). Math
  and the snapshot builder (`buildMetricsSnapshot`) are in `packages/core/src/evaluation.ts`. The JSON format is
  the single Zod schema `MetricsSnapshot` in `packages/core/src/api-types.ts`. The resolver validates against it
  before writing, and `/api/track-record` reads it.
- Only outcomes recorded in a **confirmed** resolve batch count (`batches.kind = 'resolve' AND status = 'confirmed'`).
  An outcome whose resolve batch is built, sent or failed counts as pending, so no metric rests on an outcome that is
  not on-chain.
- Baseline A comparisons exclude rates models. M0 and M0.1 (`model.json` `kind = "rates"`) commit `p = p_a`, so
  pairing them with baseline A would add rows with ΔBrier = 0 and pull the pooled difference towards zero. Their rows
  still count in every other metric. Each cell lists the hashes that feed its paired comparison
  (`baseline_a_hashes`).
- A model's kind comes from R2 `public/models/<hash>.json`, accepted only if the file hashes to its name (sha256 of
  JCS without `model_hash`, as `loadModel` checks). The hash is content-addressed and is committed on-chain in every
  commit memo and in the protocol or `RA1|model` memo, so a verified file fixes the kind durably. No D1 column is
  needed. The two readers treat a hash whose kind cannot be verified differently:
  - The descriptive snapshots fail open: such a hash is treated as non-rates and logged
    (`metrics.model_kind_unknown`).
  - The confirmatory test fails closed: until the §7 verification deadline (2026-12-15 12:00 UTC)
    `runConfirmatoryOnce` throws `ModelKindUnknown` and stores nothing, and the next nightly run retries; at or after
    the deadline it stores `status: "protocol_failure"` with the `unverified_hashes` (ADR 009).
- Published estimates come from the latest **nightly** snapshot, which carries the intervals. The hourly snapshot
  supplies only the counts it owns (overdue, invalid). The API exposes both timestamps
  (`snapshots.nightly_at / hourly_at / metrics_from`) and falls back to the hourly snapshot (point estimates, no
  intervals) only until the first nightly run.
- The pool bootstrap is the primary interval. The UTC-day bootstrap is published next to it as a sensitivity check
  (`brier_day_ci`, `delta_brier_day_ci`) and is not used for claims. Baseline B is published only when its own paired
  rows meet the minimum sample (`sufficient_sample_b`). Baseline C is not computed; the page says so.
- ECE is published as a point estimate only. Binned ECE is biased upwards under the bootstrap: resampling adds noise
  to every bin, and |mean p − mean y| cannot go below zero. The fixture pool's 24 h ECE was 0.046 with a percentile
  CI of 0.058–0.139, which excludes the point estimate. A bias-corrected interval would add a method that is not in
  the protocol, so the page shows "Binned ECE is bootstrap-biased; interval not shown." The snapshot keeps the
  bootstrap values for audit.
- The "incomplete" flag uses the denominator **outcome rows**: unresolvable / (resolved + unresolvable). Pending
  (unresolved, not yet due or overdue) rows are excluded, so an early cell is not flagged only because its windows are
  still open. The published `n` is resolved rows. Unresolvable rows are reported separately and enter only the
  Brier bounds.
- **Confirmatory test** (protocol P1 §7; core `confirmatory.ts`, ADR 009). `analysis_at` = 1797292800,
  2026-12-15 00:00 UTC. The eligible rows of a head H are committed records with `h` = H that meet all of:
  - (a) the hash's verified model.json has `kind` ≠ `rates` and head H is not `{kind: "baseline_a"}`
    (interpretation 11);
  - (b) window end `e = floor_hour(s + H)` ≤ `analysis_at − 30 h` (2026-12-13 18:00 UTC), with `s` = the commit
    batch's block time, as the resolver computes it;
  - (c) outcome dead / alive in a resolve batch confirmed on-chain with `block_time ≤ analysis_at`. The outcome's own
    `resolved_at` is not used: an outcome resolved before `analysis_at` whose batch confirmed later is excluded. With
    corrections, the latest outcome confirmed by then is used;
  - (d) a committed `p_a`.

  Rows meeting (a)+(b) but not (c) or (d) are counted: `unresolved` (no outcome on-chain by `analysis_at`),
  `unresolvable`, `dropped_no_pa`. The stored result also records its provenance, so anyone can rebuild the row set:
  - `resolve_batches`: the resolve batch ids;
  - `rows_sha256`: sha256 of the eligible prediction ids, sorted in UTF-8 order and joined with `\n`;
  - `rates_hashes`, `baseline_a_head_hashes`: the hashes left out under (a); `window_end_cutoff`.

  The test works as follows:
  - The eligible 72 h rows are selected first. Only if they miss the §7 minimum sample are the eligible 24 h rows
    selected (`head: 24`, `fallback_used: true`, the 72 h counts in `primary_sample`); otherwise the 24 h rows are
    never selected. Exactly one result is stored, labelled "72 h" or "24 h (fallback)".
  - If the selected rows miss the minimum sample (only possible on the fallback) the status is `not_evaluable`.
  - Otherwise ΔBrier gets a pool bootstrap CI and a day bootstrap CI (1,000 resamples, seed 20261203), and the wider
    of the two decides.
  - The status is `beats_a` iff its upper bound is below 0, and `does_not_beat_a` otherwise.
  - `protocol_failure`: not every committed model.json verified by the deadline (see above); no rows are scored.
  - `order_violations` lists every breach of the §7 no-revert rule before `analysis_at` (a rates hash after the first
    non-rates commit; a hash with head H ∈ {24, 72} `baseline_a` after a hash with H trained committed). The same rule
    refuses an `RA1|model` commit up front (ADR 009); the field records any breach regardless.

  The nightly cron calls `runConfirmatoryOnce` after `analysis_at`, and the call is idempotent. It writes one row to
  `confirmatory_results` (migration 0006). Triggers make that table append-only, rejecting UPDATE and DELETE.
  `/api/track-record` publishes that row as `confirmatory.result` with the §9 verdict sentence, including the negative
  and the not-evaluable cases. The sentence names the pooled hashes ("the committed non-baseline models (pooled:
  …)") and, in the negative case, says that protocol §9 calls for shipping the best-calibrated model, without stating
  that this happened. Past `analysis_at` with no stored row the page says "Pending: computed at the first nightly
  run after …". Nothing else is ever labelled confirmatory: there is no switch on time, and every other number is
  descriptive.
- On 15 Dec the stored result is committed on-chain as `RA1|confirmatory|<sha256(JCS(result))>|at=<analysis_at>`
  (batch kind `confirmatory`, id `confirmatory-<analysis_at>`). The operator triggers it with
  `POST /admin/commit/confirmatory`, which is a dry run by default: it returns the memo, the hash and, when the
  committer is configured, a simulation. `{"dry_run": false}` sends the memo. The commit is idempotent and refuses a
  different hash for the same analysis time. Anyone can recompute the hash from `/api/track-record`
  `confirmatory.result` with core `confirmatoryResultSha256`.
- Out-of-sample validation (§6, §8) is reported per (head, model hash) from stored scorings, as follows:
  - **Integrity anchor:** `rugml evaluate` appends each scored hash to the git-committed ledger
    `docs/decisions/data/validation-ledger.json`. The web Worker bundles that file at build time.
  - **Reports:** the operator publishes each report unchanged to R2 `PUBLIC` at `public/validation/<hash>.json`, with
    `wrangler r2 object put`, by hand when a model is scored. A report is used only if its SHA-256 equals the bundled
    ledger's `report_sha256`. An R2 copy of the ledger is not read.
  - **Coverage:** entries cover the union of committed hashes and ledger hashes. Two cases are flagged:
    - a ledger hash with no committed forecast: `scored_not_committed`, shown as "Scored, not committed";
    - a hash scored before the memo committing it confirmed: `scored_before_commit`. That memo is the hash's
      `RA1|model` batch, or the protocol batch for M0.
  - **Status:** the report's head status decides what is published: `reported` (Brier with CI, ΔBrier vs A),
    `insufficient_sample`, or `not_yet_evaluable`, with n and pools where the report has them. An "evaluated" head is
    re-checked against the §7 minimum sample (rows, pools, events, survivals) and downgraded to `insufficient_sample`
    below it.
  - **Other states:** `not_scored` when there is no ledger entry or report, or the hash does not match;
    `not_applicable` for rates models, which have no validation fold of their own.
  - The scores are never pooled with the committed track record.

## Interpretations of the protocol text

1. §2 "Label rules (§3) use the committed, rounded values": the rules compare the values written to the outcome
   record: `end_price` (6 significant digits), `end_reserve_usd` and `tail_volume_usd` (6 dp). `end_price_ratio` =
   rounded `end_price / price_t0`; `loss_frac` = 1 − that ratio, clipped (derived, not stored).
2. §3 "HTTP error, or an empty series": an attempt fails on a CoinGecko HTTP error (after the client's retries), a
   2xx whose body is not JSON or fails the `ohlcv_list` schema, or an empty series after keeping only candles with
   `c + 1 h ≤ e`. Network errors, timeouts and our own gate / storage failures are not attempts.
2a. §3 thresholds are compared on the decimal grid of the values: `0.10 × price_t0` rounded to 7 significant digits,
   `0.15 × reserve_t0` to 8 decimals (both exact), so binary float error never flips a row lying exactly on the
   threshold.
3. §3 carry-forward: missing hours between returned candles are also filled with the previous close and volume 0
   (this can move the descriptive price `death_time`, never the label); a duplicated candle timestamp keeps the
   first copy. No lower bound: the last close before `s` is carried forward.
4. §3 inactivity: candles `c ∈ [e − I(H), e − 1 h]` (I(H) candles); `< $100` is death, `$100` is not.
5. §3 step 1 `death_reason`: only price and inactivity are candidates. Reserve and delisted death times are `e`,
   which is never earlier than the price time (≤ e; ties go to price) nor the inactivity time (`e − I(H) < e`), so
   including them cannot change the result.
6. §3 price `death_time`: closes compared after rounding to 6 significant digits; the suffix of closes ≤ threshold
   is cut at the first candle ending at or before `s`.
7. §3 step 2: a re-check row present in `[e + 24 h, e + 26 h]` decides at once; without one the row waits until the
   window has closed (+15 min settle), then is not delisted.
8. §3 steps 2–4 timing: a window counts as closed 15 min (one collector tick) after its end, because the collector
   writes a response after its fetch time; the hourly run therefore decides such rows at the `:07` run after that.
9. §7 equal-mass bins: the first `n mod 10` bins take the extra row; empty bins (n < 10) are omitted. Bootstrap
   replicates where a statistic is NaN are dropped for that statistic (the count of valid replicates is stored);
   percentiles use linear interpolation (type 7); groups are drawn in UTF-8 order of their keys with mulberry32
   seeded 20261203. A reimplementation (e.g. in `ml/`) must use the same PRNG and quantile type to reproduce the
   intervals; these choices are stated in the report.
10. §7 minimum sample for comparisons: checked on the paired rows that carry `p_a` / `p_b`
   (`sufficient_sample_a/b`), not only on all resolved rows.
11. §7 rows (protocol wording since 3 Dec, before the protocol memo) are **non-rates** hashes: every hash whose verified model.json has `kind = "rates"` is
   excluded. Those are M0 and the pre-specified M0.1 (§5), both of which publish baseline A itself, plus any later
   rates model. Pooling such a hash with baseline A would only add ΔBrier = 0 rows. Rows of a head that is
   `baseline_a` inside a non-rates model are excluded too (protocol §7 (a)). The 24 h fallback, the
   e ≤ analysis − 30 h eligibility rule, the corrections rule, the no-revert rule (kinds and heads) and the
   protocol-failure outcome were added to §7 on 3 Dec, before the protocol memo; implemented in ADR 009.

## Known gaps

- Closed on 13 Dec 2026, before the analysis time: the confirmatory memo was to be sent by hand (admin route). The
  engine now sends it. Cron `35 3-23 * * *` (1) runs the one-time test again if the 03:25 UTC run stored nothing, and
  (2) sends the memo for the stored result, whatever its status. The test, its rows, the memo format and the stored
  result are unchanged. Both steps do nothing before the analysis time and once the memo is confirmed. The admin route
  stays as a fallback; both paths use the same batch id, so only one memo is recorded.
- TODO (§7 (c) corrections): `outcomes` is keyed by `prediction_id`, so a record has one outcome and there is no
  correction flow yet. Core already selects the latest outcome confirmed ≤ `analysis_at` per record id when given
  several; a correction flow must keep every version (new table or key) and feed them all to `confirmatoryTest`.
- §8 counts of due/skipped decision points before the scope check are not in the snapshot (only skipped
  prediction records). `/api/track-record` derives them live from `decision_points`.
- Credit estimate: about one OHLCV call per resolved record (up to three on failures). At ~650 in-scope jobs/day
  × 3 heads (ADR 002) that is ~2,000 calls/day, above the 10k resolver line of BUILD_SPEC §6.3 over 13 days.
