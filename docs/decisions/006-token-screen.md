# ADR 006 — Token screen API: what is computed where

Date: 2026-12-03. Status: accepted. Basis: BUILD_SPEC §8, §11–§12, ADR 004, ADR 005.

## Decisions

- `/api/token/:mint` is read-only over D1 / R2 and never calls CoinGecko. It serves the latest **committed**
  prediction (three heads, confirmed commit batch) of the newest pool of the mint that has one. Without one it says why:
  `out_of_scope` (scope reason from `pools` / the last decision point, copy from `scopeReasonText`), `no_forecast`
  (skip reason, e.g. `commit_late`), or 404 `unknown_token`. No number is shown for out-of-scope pools.
- p on the screen is the committed `p_death` of the record. Sizing uses the committed `p_death` of the model's
  `loss_head` (rule S1) with `lgd`, `lgd_p90`, `survivor_loss` from `predictHead(model, …)`, and goes through
  `sizeFromPrediction` only. A model without `lgd_p90` (M0 rates) gives `{available: false, reason: "Sizing available
  with the first trained model"}`. `pool_fee_percentage` is not stored, so the fee is always the DEX default and flagged
  `fee_assumed`.
- Placeholder heads are read from `model.card.placeholder_heads` (ADR 004 A1); a 7-day head always carries the
  not-validated note.
- Drivers (§8) are computed on request from resolved committed rows of the same `dex|quote|reserve tier` (head =
  `loss_head`): token value against the dead and surviving medians, top 4 at or beyond the midpoint. They need 30 rows
  with at least 5 dead and 5 alive, else the API says "insufficient". A rates model shows the base-rate cell used instead.
  `cohort_stats` is not read: nothing writes it yet.
- Cohort curves are Kaplan–Meier from resolved committed heads (`kmObservationsFromHeads`, one row per pool and
  offset), shown from n ≥ 30. Window start `s` is the commit batch `block_time`; `e = floor_to_hour(s + h)`.
  `/api/cohorts` lists every cohort key with n, events and steps (steps withheld below 30).
- The receipt links `/api/batches/:id/proof/:pool` and the public JSONL; both belong to the track-record API.
- Fixtures: `fixtures/web/token-pack.json` (generator `pnpm fixtures:token`) is synthetic: one trained-like model with
  `lgd_p90`, one M0-like rates model, an out-of-scope pool, a pool whose forecast was never committed.

## Known limits

- Tail(S*) can exceed S* because it adds entry slippage to LGD_p90 = 1 (ADR 005 formulas). The UI states both
  numbers as "If it dies you lose ≈ $Y" without calling it a share of the position.
- `lamports` from BUILD_SPEC §12 `/size` is not returned (needs the SOL price, arrives with the buy flow).
- Computing cohort rows on request is bounded by `RESOLVED_LIMIT` (20,000 rows); move to `cohort_stats` when the nightly
  job writes it.
