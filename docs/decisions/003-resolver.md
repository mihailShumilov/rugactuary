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
  `e` (≤ 5,000 per run).
- OHLCV: `poolOhlcv` (`hour`, `aggregate=1`, `currency=usd`, `token=base`, `include_empty_intervals=true`,
  `before_timestamp=e`, `limit=H+2`), category `resolver`. Attempt k is due at `e + {1, 6, 24} h` and ≥ 30 min
  after the previous one. Table `resolver_ohlcv` (migration 0005) tracks attempts; the first valid series is kept
  (raw response in R2 RAW by the client, carry-forward series in `series_json`) and never replaced. A budget
  refusal or 401 stops OHLCV calls for the run and is not an attempt. At most 400 calls per run.
- Reserve: only the collector's `reserve_observations`; the resolver makes no `pools/multi` call.
- Outcomes are written once (`INSERT OR IGNORE`, one D1 batch per head) with the run's resolve batch id
  `r-<YYYY-MM-DDTHH:MM:SSZ>-<H>h` and the canonical record in `outcomes.record_jcs` (migration 0005). The run then
  seals one resolve batch per head: Merkle root of the outcome records, `brier=` over the batch's dead/alive rows
  from the committed `p_death`, `for=` from `commitBatchesHash`. Outcome rows whose batch was never sealed (run died)
  are sealed by a later run after 10 min.
- Committer change: for `resolve` batches, `advanceBatch` rebuilds the batch from `outcomes.record_jcs`, checks root
  and n against the built row, and writes `public/batches/<id>.jsonl` before every send and after confirmation
  (new store method `resolveOutcomes`). The resolve cron sends its new batches when the committer is configured;
  otherwise the collect cron's committer drives them as in-flight batches.
- Metrics: `metrics_snapshots` row per run (`json.v = 1`): per head, one cell per model hash and one pooled cell,
  with counts, Brier, log loss, AUC, ECE, reliability bins, unresolvable bounds, delisted-as-alive Brier, paired
  ΔBrier vs the committed `p_a` / `p_b`, minimum-sample and "incomplete" flags, and skipped-record counts. The
  nightly cron (`40 3 * * *`) adds percentile bootstrap CIs (1,000 resamples, seed 20261203) grouped by pool and by
  UTC commit day. Math in `packages/core/src/evaluation.ts`.

## Interpretations of the protocol text

1. §2 "Label rules (§3) use the committed, rounded values": the rules compare the values written to the outcome
   record: `end_price` (6 significant digits), `end_reserve_usd` and `tail_volume_usd` (6 dp). `end_price_ratio` =
   rounded `end_price / price_t0`; `loss_frac` = 1 − that ratio, clipped (derived, not stored).
2. §3 "first valid series is used": an attempt fails on an HTTP error (after the client's retries), a network error,
   a body that fails the schema, or an empty series after keeping only candles with `c + 1 h ≤ e`.
3. §3 carry-forward: missing hours between returned candles are also filled with the previous close and volume 0.
   No lower bound: the last close before `s` is carried forward.
4. §3 inactivity: candles `c ∈ [e − I(H), e − 1 h]` (I(H) candles); `< $100` is death, `$100` is not.
5. §3 step 1 `death_reason`: only price and inactivity are candidates. Reserve and delisted death times are `e`,
   which is never earlier than the price time (≤ e; ties go to price) nor the inactivity time (`e − I(H) < e`), so
   including them cannot change the result.
6. §3 price `death_time`: closes compared after rounding to 6 significant digits; the suffix of closes ≤ threshold
   is cut at the first candle ending at or before `s`.
7. §3 step 2: a re-check row present in `[e + 24 h, e + 26 h]` decides at once; without one the row waits until the
   window has closed (+5 min settle), then is not delisted.
8. §3 steps 3–4 timing: a window counts as closed 5 min after its end (the collector writes a response a few seconds
   after its fetch time); the hourly run at `:07` therefore sees a window ending at `:00` as closed.
9. §7 equal-mass bins: the first `n mod 10` bins take the extra row; empty bins (n < 10) are omitted. Bootstrap
   replicates where a statistic is NaN are dropped for that statistic (the count of valid replicates is stored);
   percentiles use linear interpolation (type 7); groups are drawn in UTF-8 order of their keys with mulberry32.

## Known gaps

- The confirmatory test (§7, run once at 2026-12-15 00:00 UTC, pooled non-M0 72 h rows) is not automated; the
  snapshot has the per-hash cells it needs.
- §8 counts of due/skipped decision points before the scope check are not in the snapshot yet (only skipped
  prediction records).
- Credit estimate: about one OHLCV call per resolved record (up to three on failures). At ~650 in-scope jobs/day
  × 3 heads (ADR 002) that is ~2,000 calls/day, above the 10k resolver line of BUILD_SPEC §6.3 over 13 days.
