# Long Tail submission form: paste-ready answers (10 Dec 2026)

Numbers are from `/api/status` and `/api/track-record` on 10 Dec 2026 at about 09:00 UTC. Re-check them just before
you submit. Fill in the fields marked TODO yourself.

## Link to Your Submission

https://rugactuary.com

## Tweet Link

TODO: link to the day-10 post (`docs/release/x-posts.md`).

## Public GitHub repository

https://github.com/mihailShumilov/rugactuary

## Demo video (up to 3 minutes)

TODO: a YouTube (unlisted) or Loom link to `rug-actuary-longtail.mp4` (2:55).

## Project name and one-line pitch

Rug Actuary: the odds that a new Solana token is dead at hour 24, what you lose if it is, and a buy capped at the loss
you choose. Every forecast is committed on Solana before its outcome exists.

## What role does CoinGecko API play in your project?

CoinGecko's on-chain API is the only data source. Every model input comes from it.

- **Discovery.** `megafilter` finds new PumpSwap and Meteora DAMM v2 pools minutes after launch.
- **Point-in-time features.** These come from pool snapshots (`pools/multi`), paged trades (`trades` by unix-second
  range), OHLCV, liquidity events and token info. Everything is stored with the forecast, and the data x-ray on each
  token page shows each endpoint and value as of the forecast time.
- **Outcome labels.** These come from the pool's later state, OHLCV and trades, so drained and delisted pools are
  labelled instead of silently dropped.
- **SOL/USD.** The SOL/USD simple price cross-checks the capped buy (within 3%).
- **One gated client.** All calls go through one client and one Durable Object budget gate, with per-job credit
  budgets. About 90,000 credits have been used since 2 Dec, and the spend is public on https://rugactuary.com/status.
- **A finding.** CoinGecko's pool index stops listing drained pools after about 7 days (ADR 001). That is why the
  models train on forward data collected live, not on a backfill that would be survivorship-biased.
- **Attribution.** Every data view says "Data provided by CoinGecko" and "On-chain data provided by GeckoTerminal".

## How does your project use Solana?

- **Forecast record on mainnet.** Every 15 minutes the batch of new forecasts is committed in a Memo transaction
  carrying its Merkle root. Outcomes are committed the same way when they resolve, with the batch Brier score.
- **Pre-registered protocol.** The evaluation protocol and each model hash were committed on-chain before the first
  scored forecast.
- **Counts so far.** 619 commit batches and 216 resolve batches; 8,289 forecasts and 3,713 resolved outcomes.
- **Public verifier.** `pnpm verify all` recomputes every root from the public batch files and checks the memo, the
  committer and the commit time window. A full run on 10 Dec checked 827 of 827 batches with 0 failures; the log is
  in the repo.
- **Capped buy.** A Solana Action (Blink) and an in-app button use `@solana/kit` and Wallet Standard. The server builds
  an unsigned Jupiter swap capped at the computed size, checks every instruction against an allowlist, and simulates
  it. The user signs in their own wallet. No buy is offered at or above 95% death odds.

Protocol transaction: https://solscan.io/tx/3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8

## Team members' X handles

TODO

## Any feedback on building with Coingecko API?

- **Pruned pools.** Megafilter drops drained pools after about 7 days. A documented retention policy, or a way to list
  pruned pools, would help risk and survivorship research.
- **Trade paging is expensive.** `trades` returns 300 rows per page, and a busy pump pool needs 10–30 pages per 72 h.
  A larger page size or a volume filter would save credits.
- **Timestamp formats.** `trades` range parameters accept unix seconds or dates; ISO timestamps with a time part
  return HTTP 400. Documenting this would save time.
- **Trailing candles.** OHLCV with `include_empty_intervals` fills gaps only up to the last trade, with no trailing
  candles.
- **Missing initial adds.** Most PumpSwap pools we sampled have no initial "add" liquidity event.
- **Overall.** The on-chain endpoints were reliable for 8 days of continuous collection, with 7 errors in about 90,000
  calls.

## Anything Else?

**Honest status.** All numbers below are interim and descriptive.

- **The model.** The live model, M1, is LightGBM with isotonic calibration on the 24 h head. The 72 h and 7-day heads
  are base-rate placeholders by pre-registration.
- **Results so far.** On 756 resolved 24 h forecasts:
  - M1 scores a Brier of 0.053.
  - The committed logistic baseline scores 0.048, so M1 does not beat it so far.
  - The base-rate table scores 0.071.
- **Calibration below 98%.** Below 98% the levels have not separated risk. Each token page shows how its level has
  actually done next to the number, and warns when the number has run low.
- **The confirmatory test.** One test, registered on-chain before the first forecast, runs on 15 Dec 00:00 UTC on the
  24 h fallback head. The result will be published verbatim on /track-record and in the README, whatever it is.

**Links.**
- Track record: https://rugactuary.com/track-record
- Method: https://rugactuary.com/method
- Decisions: https://github.com/mihailShumilov/rugactuary/tree/main/docs/decisions
