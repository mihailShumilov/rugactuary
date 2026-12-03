# ADR 009 — Confirmatory test: 24 h fallback, eligibility, no-revert guard

Date: 2026-12-03. Status: accepted (implementation). Basis: protocol P1 §5 (Replacements), §7 "Confirmatory test" as
amended on 3 Dec before the protocol memo; ADR 003 (resolver, confirmatory storage).

## Decisions

- **One test, two heads in a fixed order.** Core `confirmatoryTest` (`packages/core/src/confirmatory.ts`) selects the
  eligible 72 h rows. Only if they miss the §7 minimum sample (≥ 200 rows, ≥ 100 pools, ≥ 20 deaths, ≥ 20 survivals,
  on the eligible rows) does it select the eligible 24 h rows; otherwise the 24 h rows are never selected. Exactly one
  result is stored: `head` (72 or 24), `fallback_used`, and with the fallback the 72 h counts in `primary_sample`. If
  the 24 h rows miss the minimum too, the result is `not_evaluable` with `head: 24`, `fallback_used: true`. The
  verdict is labelled "72 h: …" or "24 h (fallback): …".
- **Eligibility (a)–(d)** as listed in ADR 003. (b) uses the resolver's window end `floor_hour(s + h)` with `s` = the
  commit batch's block time, against `analysis_at − 30 h` (2026-12-13 18:00 UTC). Rows that meet (a)+(b) but not
  (c)/(d) are reported as `unresolved`, `unresolvable` and `dropped_no_pa`.
- **CI** is the wider (upper − lower) of the pool and the commit-day percentile bootstrap, 1,000 resamples, seed
  20261203. The result is a pure function of the rows and the seed (input order does not matter).
- **Model info** comes from the verified `public/models/<hash>.json` (`verifiedModelInfo` in the engine): `kind`, and
  for trained kinds which heads are `{kind: "baseline_a"}` (a `rates` model counts as baseline A on every head; a
  trained model.json without all three heads is refused).
- **Protocol failure.** Every hash committed before `analysis_at` must verify: hashes with committed records and
  hashes named by a confirmed `RA1|protocol` / `RA1|model` memo. Before 2026-12-15 12:00 UTC a failure throws and
  stores nothing (the next nightly run retries); at or after it the stored result is `status: "protocol_failure"`
  with `unverified_hashes`, never `not_evaluable`. Past the deadline, a model.json whose R2 `uploaded` time is after
  the deadline counts as unverified, so "verifies by 12:00 UTC" holds literally even though the nightly runs at
  03:40 UTC.
- **No records before the memo.** The predictor builds records under `MODEL_HASH` only once a confirmed
  `RA1|protocol` or `RA1|model` batch names that hash (`modelCommittedOnChain`, positive result cached per isolate);
  otherwise the decision point is skipped as `model_not_committed`, before any CoinGecko call. With the protocol memo
  carrying M0's hash, M0 records start only after that memo confirms (protocol §2).
- **No-revert rule.** Core `modelOrderViolations` checks, over commits before `analysis_at`: no `rates` hash after the
  first non-rates commit, and no hash with head H ∈ {24, 72} `baseline_a` (or rates) after a hash with H trained
  committed. It runs (1) in the confirmatory run, where every breach is stored in `order_violations` and named in the
  verdict, and (2) in the new `POST /admin/commit/model` route (`RA1|model|<hash>|<prev12>`), which refuses the commit
  (409 `model_refused`).
- **`RA1|model` route guards.** `prev_model_hash` must equal the active `MODEL_HASH`, so a pre-specified replacement
  (M0.1) is committed only while M0 is still active. The model.json must load (`loadActiveModel`, which also refuses
  backfill cards), every committed model.json must verify, and the no-revert rule must hold. No forks: no other
  `RA1|model` batch may be in flight, and no non-failed one may already name the same predecessor (a resume of the
  same hash's own memo is allowed). The active-hash and no-fork checks apply also after the analysis time. Dry run by default;
  `{"dry_run": false}` sends the memo (idempotent per hash, batch id `model-<hash12>`). Switching `MODEL_HASH` after the
  memo confirms stays a deploy step.
- **Index.** Migration 0009 adds `predictions_h_t0_idx` on `predictions(h, t0)` for `/api/latest` (additive).
- **Storage.** `confirmatory_results.json` keeps the shape of core `ConfirmatoryResult` (`v: 1`); no column changes,
  so no migration. No result was ever stored under the earlier shape. The memo is unchanged:
  `RA1|confirmatory|<sha256(JCS(result))>|at=<analysis_at>`; the hashed result now includes `head`, `fallback_used`
  and the counts above.
- **API.** `/api/track-record` `confirmatory` gains `fallback_head: 24` next to the primary `head: 72`;
  `result.head` is the head the reported test ran on. The track-record page shows the head label, the 72 h counts
  when the fallback was used, the excluded counts, and any unverified hashes or no-revert breaches.

## Known gaps

- Corrections (§7 (c)): selection is ready in core; there is no correction flow (ADR 003 TODO).
- The no-revert guard covers `RA1|model` commits through the admin route. Records are committed under whatever
  `MODEL_HASH` is deployed; a hash deployed without an `RA1|model` memo is caught only by the confirmatory run's
  `order_violations`.
