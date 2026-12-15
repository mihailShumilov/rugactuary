# Long Tail submission form: paste-ready answers (12 Dec 2026)

Numbers are from `/api/status` and `/api/track-record` on 12 Dec 2026 at about 08:00 UTC. Re-check them just before
you submit.

## Link to Your Submission

https://rugactuary.com

## Tweet Link

https://x.com/mschumilow/status/2130951375471137220

## Public GitHub repository

https://github.com/mihailShumilov/rugactuary

## Demo video (up to 3 minutes)

https://youtu.be/HxR8NcT6V_o (1:46 pitch)

## Project name and one-line pitch

Rug Actuary: the odds that a new Solana token is dead at hour 24, what you lose if it is, and a buy capped at the loss
you choose. Every forecast is committed on Solana before its outcome exists.

## What role does CoinGecko API play in your project?

CoinGecko's on-chain API is the only data source for the model. Every model input and every outcome label comes from it.

- **Discovery.** `megafilter` finds new PumpSwap and Meteora DAMM v2 pools minutes after launch.
- **Point-in-time features.** These come from pool snapshots (`pools/multi`), paged trades (`trades` by unix-second
  range), OHLCV, liquidity events and token info. Everything is stored with the forecast, and the data x-ray on each
  token page shows each endpoint and value as of the forecast time.
- **Outcome labels.** These come from the pool's later state, OHLCV and trades, so drained and delisted pools are
  labelled instead of silently dropped.
- **SOL/USD.** The SOL/USD simple price cross-checks the capped buy (within 3%).
- **One gated client.** All calls go through one client and one Durable Object budget gate, with per-job credit
  budgets. About 121,000 credits have been used since 2 Dec, and the spend is public on https://rugactuary.com/status.
- **A finding.** CoinGecko's pool index stops listing drained pools after about 7 days (ADR 001). That is why the
  models train on forward data collected live, not on a backfill that would be survivorship-biased.
- **Attribution.** Every data view says "Data provided by CoinGecko" and "On-chain data provided by GeckoTerminal".

## How does your project use Solana?

- **Forecast record on mainnet.** Every 15 minutes the batch of new forecasts is committed in a Memo transaction
  carrying its Merkle root. Outcomes are committed the same way when they resolve, with the batch Brier score.
- **Pre-registered protocol.** The evaluation protocol was committed on-chain before the first scored forecast, and each
  model's hash before any forecast made with that model.
- **Counts so far.** 807 commit batches and 345 resolve batches; 11,052 forecasts and 5,985 resolved outcomes.
- **Public verifier.** `pnpm verify all` recomputes every root from the public batch files and checks the memo, the
  committer and the commit time window. A full run on 10 Dec checked 827 of 827 batches with 0 failures; the log is
  in the repo.
- **Capped buy.** A Solana Action (Blink) and an in-app button use `@solana/kit` and Wallet Standard. The server builds
  an unsigned Jupiter swap capped at the computed size, checks every instruction against an allowlist, and simulates
  it. The user signs in their own wallet. No buy is offered at or above 95% death odds.

Protocol transaction: https://solscan.io/tx/3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8

## Team members' X handles

@mschumilow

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
- **Overall.** The on-chain endpoints were reliable for 9 days of continuous collection, with 49 errors in about
  121,000 calls.

## Anything Else?

**Honest status.** All numbers below are interim and descriptive.

- **The model.** The live model, M1, is LightGBM with isotonic calibration on the 24 h head. The 72 h and 7-day heads
  are base-rate placeholders, not trained models.
- **Results so far.** On 1,707 scored 24 h forecasts:
  - M1 scores a Brier of 0.060 (lower is better).
  - The committed logistic baseline scores 0.062. The difference is within noise, so M1 is not shown to beat it.
  - The base-rate table scores 0.082.
- **Calibration below 98%.** Below 98% the levels barely separate risk: 36% died at the 20% level and 45% at the
  83% level. Each token page shows how its level has
  actually done next to the number, and warns when the number has run low.
- **A replacement that did not ship.** We built M3 on 12 Dec to fix those levels. It missed a release gate we had fixed
  two days earlier (4 calibrated levels, 5 needed), so M1 stays live. The failed model is published in the repo.
- **The confirmatory test (ran 15 Dec 2026).** One test, registered on-chain before the first forecast. Verdict: the
  model beats the base-rate baseline on the 24 h head (the registered fallback; the 72 h head had no trained model).
  2,467 resolved forecasts from 1,935 pools: Brier 0.057 against 0.079, difference -0.022 (95% interval -0.028 to
  -0.015). The result's hash is committed on Solana: https://solscan.io/tx/3JQ317CRZfLyVF27nnez31dj8SoB6sKTnsKuLQDJwAMzrnFUXYWk92Wz2zVzv7phjL2yhih8X8moVqExLgu5D4bC. It is not shown to beat the plain logistic baseline,
  and about 92% of these pools die, so this is a narrow claim.

**Links.**
- Track record: https://rugactuary.com/track-record
- Method: https://rugactuary.com/method
- Decisions: https://github.com/mihailShumilov/rugactuary/tree/main/docs/decisions
