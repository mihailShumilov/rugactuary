# Submission answers (draft)

Form fields per the release rules: public GitHub repo; demo video (3 min or less, public link); project name and
one-line pitch; role of the CoinGecko API; how it uses Solana; team X handles; optional API feedback. Deadline 15 Dec
2026 23:59 UTC; target submission 15 Dec 14:00 Kyiv. Track: Trading & Financial Markets (one project, one track).

Hedge for any "first" claim: "in our scan of about 15 products and about 140 hackathon repositories". Keep only the
claims below. Last refreshed 9 Dec 2026; every TODO is filled from `report.json`, `/status` or a transaction.

## Project name

Rug Actuary

## One-line pitch (options)

1. Survivorship-free risk pricing for long-tail Solana tokens: a probability of dying within a stated horizon, the
   price of being wrong, and the most you should put in, with every forecast committed on Solana before the outcome.
2. Not a rug score: a horizon-stamped death probability, a position size capped by what you can afford to lose, and a
   forecast record anyone can verify on-chain.

## Links

- GitHub: https://github.com/mihailShumilov/rugactuary (public mirror, MIT)
- Video: TODO (public link, 3:00 or less; Long Tail cut recorded 10 Dec, track-record scene re-recorded after the 15 Dec test)
- Live site: https://rugactuary.com (production, live mode)
- Demo (synthetic fixtures, labelled): https://rug-actuary-web-fixtures.mschumilow.workers.dev
- Protocol commit transaction: <!-- PROTOCOL_TX -->[`3SQB1FSC…`](https://solscan.io/tx/3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8) (slot 477103145, 3 Dec 2026 20:21 UTC; memo `RA1|protocol|7b0d0bd9…|8d82a067…`, M0 model hash `8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f`)

## What it is (short description)

Rug Actuary estimates the probability that a PumpSwap or Meteora DAMM v2 pool is in a soft-dead state (price or
liquidity collapse, or inactivity) within 24 h, 72 h and 7 days, shows expected loss next to the loss in a bad death
(90th percentile), and turns the estimate into a maximum position size for a stated "max I can lose if it dies",
exit slippage included. A Solana Action and an in-app button build an unsigned Jupiter swap capped at that size; the
user signs in their own wallet. Forecasts are written to Solana mainnet before outcomes are known and resolved later,
so the track record cannot be cherry-picked. The evaluation protocol is committed on-chain before any scored
forecast. Soft death is a market-state definition, not a claim about intent or scams.

Allowed claims (use hedged, with the scan sentence above):
- A Solana memecoin risk tool that outputs a death probability for a stated horizon and publishes its Brier score,
  reliability curve and committed baselines as outcomes resolve. Do not say "calibrated" or "beats the base rate"
  before the 15 Dec confirmatory result; interim numbers are descriptive.
- Forecasts committed on mainnet before outcomes.
- Risk converted into a maximum dollar size, exit slippage included.

Say plainly in any longer text: with only "max I can lose" set, the probability does not change the size; it shows
in the expected loss. Setting "average loss I'm ok with" makes the probability shrink the size.

## Role of the CoinGecko API

CoinGecko on-chain data is the only data source and the reason the project is possible. In detail:

- `megafilterPools` discovers every new PumpSwap and Meteora DAMM v2 pool shortly after creation (plus a pass for
  tokenized-stock quote pools).
- `poolsMulti` takes the snapshot at each decision point (reserve, price, volume) and the pool observation at the
  end of each forecast window, which is what lets drained and delisted pools be labelled instead of silently
  dropped.
- `poolTradesRange` provides point-in-time trade history for features (unix-second range, paged) and the activity
  scope check.
- `poolOhlcv` provides price paths for outcome labels, with the last close carried forward after the last trade.
- `tokenInfo` provides developer address, launchpad fields and GT Score at prediction time, used as baseline C.
- `liquidityEvents` provides LP add and remove features.
- `simplePriceSol` provides SOL/USD, stored every collector tick; the capped-buy server cross-checks Jupiter's SOL
  price against it (within 3%) and refuses to build without a fresh CoinGecko price.
- We found that CoinGecko's pool index drops drained pools after about 7 days (ADR 001), which is why the models
  train on forward data; a backfill exists but is descriptive only.
- All calls go through one client and one Durable Object gate with a hard credit cap, a daily soft cap, per-category
  budgets and a judging reserve. A CI check fails if any other code calls the API. Usage is public on `/status`.
- Attribution on every data view: "Data provided by CoinGecko" and "On-chain data provided by GeckoTerminal".
  Our numbers are labelled "Rug Actuary estimate".

Credits used so far: 83,172 since 2 Dec (`/status`, 9 Dec 22:10 UTC; about 12,000–14,000 a day for the collector,
under 1,000 for the resolver). TODO: final figure at submission.

## How it uses Solana

- Every forecast batch is committed to Solana mainnet in a Memo transaction carrying the Merkle root of the batch
  (`RA1|commit|...`); the evaluation protocol and each model hash are committed too (`RA1|protocol|...`,
  `RA1|model|...`); outcome batches commit their root and Brier score (`RA1|resolve|...`). The window of a forecast
  starts at the block time of its confirmed transaction.
- A public verifier CLI (`pnpm verify batch <id>`, `proof`, `outcomes --deep`, `all`) recomputes roots from public
  batch files and checks the memo and block time. Protocol commit tx:
  [`3SQB1FSC…`](https://solscan.io/tx/3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8).
  First commit batch `c-2026-12-03T21:00Z-8d82a067`:
  [`5wHcJyV7…`](https://solscan.io/tx/5wHcJyV7tu43T4m8AA4zzqp5n7VHbU5YMnB6XojETuFn9u2u56BUJTJc8iR2KoqeqV5mimr1bBGfGY83FvN4uznf).
  First resolve batch `r-2026-12-04T21:07:59Z-24h`:
  [`MTer3XDc…`](https://solscan.io/tx/MTer3XDc73WU9TFVZfpL3hAE1URjdq2rxpQg9FovprNpZ6JSK67JvmLtQUuddBuASDaE3f8Yy3uy5RypZq1jsup).
  577 commit and 196 resolve batches by 9 Dec 22:10 UTC.
- Solana Action (Blink) at `/actions.json` and `/api/actions/size/:mint`, and an in-app button, both built on
  `@solana/kit`, Wallet Standard (`@solana/kit-plugin-wallet`) and `@solana/react`. The server builds an **unsigned**
  Jupiter `/swap/v2/build` transaction capped at the computed size, after an instruction allowlist, on-chain lookup
  tables, a simulated balance-delta check, a slippage floor, a SOL price cross-check, a 6 h staleness limit, a
  live-price drift check and daily caps. The only server-side signing is the committer's Memo transactions. No buy
  is offered at or above 95% P(death), which with M1 is most new pools; the home page lists where a capped buy is
  possible right now (`GET /api/buyable`).
- Dialect Actions registry: **not submitted yet**; dial.to is paused by its owner, so the Blink is shown on our own
  preview page `https://rugactuary.com/blink/<mint>`. Update before submitting.

## Honest status (include if the form allows free text)

Until 7 Dec the live model was M0, a frozen base-rate table (24 h: 1,402 resolved rows, Brier 0.073, about the
constant at the observed rate, AUC 0.55). M1, the first trained model (LightGBM + isotonic, 24 h head only, 202
training rows), has been live since 7 Dec; its 72 h and 7-day heads are base-rate placeholders. M2, pre-declared for
9 Dec, was not built because its cut rule found no qualifying cuts. Interim and descriptive, on M1's 647 resolved 24 h
rows (50 survivals): Brier 0.057, AUC 0.90; on the same rows the committed base-rate baseline A scores 0.073 and the logistic
baseline B 0.052 (interim numbers never support a "beats" claim). The one pre-registered confirmatory test runs at 15 Dec 00:00 UTC on the 24 h fallback (M1's 72 h
head is a placeholder, which the protocol excludes); result: TODO. If the model does not beat baseline A we say so.

## Built during the hackathon

All code in the repository was written from 2 Dec 2026 (first commit).

## Team X handles

TODO (owner to provide).

## API feedback (optional)

Draft from measured facts in ADR 001 and ADR 002 (confirm each still holds before sending):
- `trades/range` accepts unix seconds or `YYYY-MM-DD`; ISO timestamps with a time part return HTTP 400.
- Pump-style pools need roughly 10 to 30 trade pages per 72 h at 300 per page; a larger page size or a volume
  filter would cut credit use.
- Megafilter lists drained pools only until about 7 days of age (pools per creation hour drop sharply, and the
  missing class is reserve below $1). A documented retention policy, or a way to fetch pruned pools by address,
  would help risk research. TODO: check on 9-10 Dec whether pruned pools remain fetchable via `poolsMulti`.
- `poolOhlcv` with `include_empty_intervals=true` fills gaps only up to the last trade; no trailing candles.
- PumpSwap liquidity events have no initial add event for most pools sampled.
- The `reserve_in_usd` of small PumpSwap pools appeared to be about 2x lower than a trade-flow estimate of the
  pool state; the convention (one side or both) is not documented in what we read.
