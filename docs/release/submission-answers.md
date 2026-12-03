# Submission answers (draft)

Form fields per the release rules: public GitHub repo; demo video (3 min or less, public link); project name and
one-line pitch; role of the CoinGecko API; how it uses Solana; team X handles; optional API feedback. Deadline 15 Dec
2026 23:59 UTC; target submission 15 Dec 14:00 Kyiv. Track: Trading & Financial Markets (one project, one track).

Hedge for any "first" claim: "in our scan of about 15 products and about 140 hackathon repositories". Keep only the
claims below.

## Project name

Rug Actuary

## One-line pitch (options)

1. Survivorship-free risk pricing for long-tail Solana tokens: a probability of dying within a stated horizon, the
   price of being wrong, and the most you should put in, with every forecast committed on Solana before the outcome.
2. Not a rug score: a horizon-stamped death probability, a maximum position size for your loss budget, and a
   forecast record anyone can verify on-chain.

## Repo and video

- GitHub: TODO (public URL)
- Video: TODO (public link, 3:00 or less)
- Live site: TODO

## What it is (short description)

Rug Actuary estimates the probability that a PumpSwap or Meteora DAMM v2 pool is in a soft-dead state (price or
liquidity collapse, or inactivity) within 24 h, 72 h and 7 days, shows expected loss next to the loss if it dies,
and turns the estimate into a maximum position size for a stated loss budget, including exit slippage. Forecasts
are written to Solana mainnet before outcomes are known and resolved later, so the track record cannot be
cherry-picked. Soft death is a market-state definition, not a claim about intent or scams.

Allowed claims (use hedged, with the scan sentence above):
- A Solana memecoin risk tool that outputs a calibrated-target 7-day death probability and publishes its Brier
  score and reliability curve against GT Score. Say "calibrated" only once the calibration result is in
  `report.json`; until then say "a probability, with calibration published as it resolves".
- Forecasts committed on mainnet before outcomes.
- Risk converted into a maximum dollar size, exit slippage included.

## Role of the CoinGecko API

CoinGecko on-chain data is the only data source and the reason the project is possible. In detail:

- `megafilterPools` discovers every new PumpSwap and Meteora DAMM v2 pool shortly after creation.
- `poolsMulti` takes the snapshot at each decision point (reserve, price, volume) and the pool observation at the
  end of each forecast window, which is what lets drained and delisted pools be labelled instead of silently
  dropped.
- `poolTradesRange` provides point-in-time trade history for features (unix-second range, paged) and the activity
  scope check.
- `poolOhlcv` provides price paths for outcome labels, with the last close carried forward after the last trade.
- `tokenInfo` provides developer address, launchpad fields and GT Score at prediction time, used as baseline C.
- `liquidityEvents` provides LP add/remove features.
- We found that CoinGecko's pool index drops drained pools after about 7 days (ADR 001), which is why the data is
  collected forward instead of backfilled. All calls go through one client and a credit gate with per-category
  budgets and a judging reserve.
- Attribution on every data view: "Data provided by CoinGecko" and "On-chain data provided by GeckoTerminal".
  Our numbers are labelled "Rug Actuary estimate".

Credits used so far: TODO (from `/status`).

## How it uses Solana

- Every forecast batch is committed to Solana mainnet in a Memo transaction carrying the Merkle root of the batch
  (`RA1|commit|...`); the evaluation protocol and each model hash are committed too (`RA1|protocol|...`,
  `RA1|model|...`); outcome batches commit their root and Brier score (`RA1|resolve|...`). The window of a forecast
  starts at the block time of its confirmed transaction.
- A public verifier CLI (`pnpm verify batch <id>`) recomputes the root from the public batch file and checks the
  memo and block time. Protocol commit tx: TODO. First commit batch tx: TODO. First resolve batch tx: TODO.
- Built with `@solana/kit`; the server signs only the committer's Memo transactions.
- Action layer (include only if live on recording day): a Blink and an in-app button that build an unsigned Jupiter
  swap capped at the computed maximum size; the user signs in their own wallet. Dialect registry status: TODO.

## Honest status (include if the form allows free text)

M0 is a frozen base-rate predictor with placeholder 72 h and 7-day heads; the 7-day head cannot be validated out of
sample before 15 Dec; sample sizes: TODO; confirmatory test (15 Dec 00:00 UTC, pre-registered): TODO result. If the
model does not beat baseline A we say so.

## Built during the hackathon

All code in the repository was written from 1 Dec 2026.

## Team X handles

TODO (human to provide).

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
