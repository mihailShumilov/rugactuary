# Model card: M0 (frozen base-rate predictor, baseline A)

Written from `docs/model-card-template.md`. The machine-readable card is the `card` object inside `model.json`
(covered by the model hash); the rendered copy is `docs/decisions/data/m0/model-card.md`. Numbers below come from
that file, `docs/decisions/data/m0/model.json`, `docs/protocol.md` section 5 and the live API on 4 Dec 2026 (about
08:30 UTC): `/api/status`, `/api/track-record`, a token response from `/api/token/<mint>`.

## 1. Identity

- Model name: M0
- `model_hash`: `8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f` (same value in `/api/status` and
  `/api/track-record`)
- Kind: `rates` (baseline A). No features are read: `features: []`.
- Previous hash: none (first model)
- Protocol / label / feature version: P1 / L1 / F1
- Frozen: 3 Dec 2026, about 20:05 UTC (pilot labelled at 2026-12-03T20:08:32Z per the card)
- Commit: the `RA1|protocol` memo carries the model hash:
  [`3SQB1FSC...`](https://solscan.io/tx/3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8)
  (slot 477103145, 3 Dec 2026 20:21 UTC; protocol sha256 `7b0d0bd93e70b4d0d69853e20f0e8db80283d4eb52df2e9cac1deb2097c9485d`)
- `model.json` published at
  `https://rugactuary.com/public/models/8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f.json`:
  verified on 7 Dec 2026 (recomputing `computeModelHash` over the served file gives its name). Source copy:
  `docs/decisions/data/m0/model.json`.
- Sizing support: **none.** There is no 90th-percentile loss table (`lgd_p90` is null), so no sizing and no buy.
- Heads: 24 h is estimated from the pilot cohort. **72 h and 7-day (168 h) are placeholder copies of the 24 h
  table**, not estimates for those horizons.

## 2. What it is

For each pool in scope it returns the observed pilot death rate of the pool's cell and nothing else. The live token
API says so: "Base-rate model (baseline A): the same probability for every token in a cell." It does not read the
token's own features. It exists to give the track record a baseline from the first committed forecast and to be the
reference the trained model is tested against.

Example (4 Dec 2026, a PumpSwap pool, 1 h decision point): `p_death` = 0.870968 on all three heads, which is 27
deaths in 31 pilot PumpSwap pools (24 h cell `24|pumpswap`). Every 1 h PumpSwap pool in scope gets that same number
on the live board.

## 3. Intended and out-of-scope use

- Intended: a placeholder probability for a pool in scope (PumpSwap or Meteora DAMM v2, reserve >= $25,000 at
  prediction time, protocol section 2), and the baseline the trained model is scored against.
- Not intended: ranking tokens against each other (they share a number), judging intent, fraud or scams, any
  horizon beyond 24 h as an estimate, any money decision that relies on its loss figures.
- Output is a **Rug Actuary estimate**, not financial advice.

## 4. Training data

- Source: the M0 pilot cohort (`tools/probe/scripts/m0-pilot.ts`), not committed forecasts. Pilot rows never enter
  the track record. Backfill rows: 0.
- Waves: 1 of 9 captured waves used (the last, 2026-12-02T19:16:17Z); prediction times fall within a 5-second window
  (19:16:10 to 19:16:15 UTC), so the rows are strongly correlated.
- Size: 36 rows, 36 pools, 32 deaths. By DEX: PumpSwap 31 rows, 27 deaths; Meteora DAMM v2 5 rows, 5 deaths. By
  offset bucket (PumpSwap): 1 h 19 rows / 18 deaths; 6 h 8 / 8; 72 h 4 / 1.
- Cells with n < 30 fall back (head x DEX x offset to head x DEX to head). Cells used as is: `24` (36 rows) and
  `24|pumpswap` (31 rows). Cells that fall back: the Meteora DAMM v2 cells and all offset cells.
- Loss tables: LGD default 0.243698 from 32 dead rows; survivor loss default 0 from 4 alive rows. No cohort-specific
  or p90 table.
- Declared deviations from L1 (protocol section 5): `price_ref` is CoinGecko's latest base-token USD price at
  capture; a pool absent from `pools/multi` in `[e, e+2 h]` counts as delisted without the `e+24 h` re-check; one
  OHLCV attempt; pools captured at ages 0.75-1.5, 5-7.5, 22-27 and 68-78 h (some rows younger than 1 h); no majors
  denylist; activity screened by megafilter `tx_count_min = 20` over 6 h rather than by `trades/range`.
- Descriptive only, not used for any rate: a megafilter 72 h estimate (1,503 rows, 772 pools, 1,475 deaths; about 98%
  died, almost all by inactivity, in a population dominated by pools far below the $25,000 scope). It does not
  describe the in-scope population.
- Data file hashes: in `model.json` under `data_sha256` (`m0-pilot-cohort.json` fa38eccf..., `m0-pilot-labels-24h.json`
  6e27aa23..., and two more).

## 5. Splits and calibration

None. M0 is a table of observed rates; it has no train / calibration / validation fold, and the track record lists
its validation status as "not applicable: Baseline A (rates) model: it has no validation fold".

## 6. Evaluation

**No metrics exist.** On 4 Dec 2026, about 08:30 UTC, `/api/track-record` reports for M0, per head (24 h, 72 h, 7 d):
87 due, 80 committed, 7 in flight, 0 skipped after commit, 0 resolved, 0 dead, 0 alive, `sample: "no_data"`,
`metrics: null`. No Brier score, log loss, AUC, ECE or reliability diagram has been computed, and none is claimed.
Totals: 42 commit batches, 240 committed records, 0 resolve batches. First 24 h outcomes are due as the first
decision points age; first 7-day outcomes resolve from 10 Dec.

M0 is excluded from the confirmatory test by design (protocol section 7: only non-rates hashes and heads that are
not `baseline_a` count). The test runs once, 15 Dec 2026 00:00 UTC, on a trained model against baseline A.

| Head | Rows | Pools | Deaths | Brier | Status (4 Dec) |
|---|---|---|---|---|---|
| 24 h | 0 | 0 | 0 | n/a | no data |
| 72 h | 0 | 0 | 0 | n/a | no data |
| 168 h | 0 | 0 | 0 | n/a | no data |

TODO (from `report.json`, after 10-13 Dec): resolved counts and Brier for M0 per head, with the minimum-sample rule
(>= 200 rows, >= 100 pools, >= 20 deaths and >= 20 survivals) applied.

## 7. Known flaws and limitations

- **Loss figures are too low for quiet and liquidity deaths. Do not use them.** A pool that dies by going quiet or
  by losing its liquidity keeps its last traded price, so it counts as almost no loss. The token API returns:
  "Base-rate model: loss given death and expected loss are too low. A pool that dies by going quiet or by losing its
  liquidity keeps its last traded price, so it counts as almost no loss. Do not use these loss figures; real loss
  figures come with the first trained model." On the 4 Dec example the API still returns `lgd` 0.243698 and an
  expected-loss fraction of 0.212253; read those as lower bounds of unknown tightness. The tail (p90) loss is not
  available, so the tail cannot be shown next to the expected loss until a trained model is live.
- **72 h and 7-day heads are the 24 h rate.** Not estimates for those horizons; expected, not guaranteed, to be too
  low (protocol section 5). The 7-day head cannot be validated out of sample before 15 Dec.
- **Tiny, correlated sample.** 36 pools from one 5-second capture window; the 0.870968 figure rests on 31
  PumpSwap pools and carries a wide uncertainty that the model does not report.
- **Pilot population is narrower than the live one** (activity screen, `price_ref`, no denylist, see section 4).
- **Soft death is a price, liquidity or inactivity rule, not a scam label.**
- **Population:** two DEXes, reserve >= $25,000, >= 20 trades in 6 h, age 1 h to 7 days. Time coverage is one
  evening of pilot capture (2 Dec 2026); behaviour in other regimes is unknown.
- Delisted rows count as dead in the primary analysis; sensitivity with delisted as alive: TODO.

## 8. Maintenance

- M0.1 (`3df0c0342c7e…`) replaced M0 for new records on 7 Dec 2026, one day late: the protocol set 6 Dec 16:00 UTC. Its `RA1|model` memo confirmed at 06:04:30 UTC on 7 Dec (slot 478478582, [tx](https://solscan.io/tx/4hgboArusjQWNWtG5qPuVDFP8nLLDLfGeG5mebyy39zNdfFfLBDxLj3hK9Sb6PtaAJnWRDRNGmNu8fcqU4eYhnEq)). The delay is a declared deviation, recorded in the hashed model card (`card.m01`, docs/decisions/data/m0.1/): the inputs depend only on windows closed before the cutoff, labels were fetched on 7 Dec, LGD and survivor loss are M0's unchanged. 819 records in 57 batches were committed under M0 between 6 Dec 16:00 UTC and the memo; they stay attributed to M0. Model card: docs/decisions/data/m0.1/model-card.md. A trained model replaces M0 for new records under a new hash and a new `RA1|model` memo. M0's
  records stay attributed to M0 and are reported like any other hash.
- Issues: TODO (repository link once public).
