# Build-in-public X post drafts

For the human to publish. Tag @coingecko_api and @superteam. Wording rules: plain facts, no claims of accuracy,
no "detects scams", no "first" claims. Every number below comes from ADR 001 or ADR 002 or a committed transaction; re-check before posting.
Fill TODO links before publishing.

## M1 - data probe (2 Dec 2026)

Draft A (single post):

> Day 1 of building Rug Actuary for #LongTail with @coingecko_api and @superteam: before writing a model I probed
> the data. Result: CoinGecko's Solana pool index keeps almost no drained pools after ~7 days (pools per creation
> hour drop from ~100-185 to ~25 at 168-180 h; the missing ones are reserve < $1). So a historical window is
> survivor-only. We switch to collecting forward from pool creation. Data provided by CoinGecko.

Draft B (thread, 3 posts):

1. > Probing @coingecko_api's on-chain data for a Solana token risk tool (#LongTail, @superteam). Question: can we
   > backfill a training set that includes dead pools?
2. > Answer on the PumpSwap pools we checked: no. Past ~7 days of age the drained pools are gone from the list
   > (reserve < $1 class: 69 -> 3 per creation hour at 168 -> 180 h). Reserve reconstruction from trades also missed
   > our target (median error 83%).
3. > So the plan changes: collect forward from creation, snapshot at fixed points, resolve outcomes from each
   > pool's own end state. Slower, but the dataset keeps the pools that died. Notes: TODO (link to ADR 001).

## M2 - forward pipeline and protocol commit (3 Dec 2026)

Draft A (single post):

> Rug Actuary forward pipeline is collecting: new PumpSwap and Meteora DAMM v2 pools are discovered, snapshotted at
> 1/6/24/72 h and scored with features computed only from data up to the prediction time. The evaluation protocol
> is committed on Solana mainnet by its SHA-256 before any scored forecast: TODO (tx link). The rules for what
> counts as a win or a loss are fixed in advance. @coingecko_api @superteam #LongTail

Draft B (thread, 3 posts):

1. > Rug Actuary now runs a forward collector on @coingecko_api data: every new in-scope Solana pool is recorded at
   > creation and snapshotted at fixed decision points. @superteam #LongTail
2. > Before scoring anything we committed the evaluation protocol to Solana as a Memo (sha256 of the document, label
   > definition, features, the single confirmatory test and its decision rule): TODO (tx link). Changing it means a
   > new version and a new commit.
3. > Honest status: the first predictor is a frozen base-rate table, its 72 h and 7-day heads are placeholders, and
   > the 7-day head can't be validated out of sample before 15 Dec. If the model doesn't beat the base rate, we'll
   > say so. Protocol: TODO (repo link).

## M3 - protocol, UI and Blink (3 Dec 2026, today's milestone)

Fill the transaction link after the protocol memo is sent. No performance numbers; none exist yet.

Draft A (single post):

> Rug Actuary, day 3 for #LongTail: the evaluation protocol is now committed on Solana (tx: TODO). It fixes one
> confirmatory test in advance, 15 Dec 00:00 UTC, against a base-rate baseline. The app is live at rugactuary.com
> (token page, track record, status) and a Solana Action builds a capped, unsigned Jupiter buy sized to the most you
> say you can lose. No trained model yet, so no buys yet. Data provided by CoinGecko. @coingecko_api @superteam

Draft B (thread, 3 posts):

1. > Day 3 of Rug Actuary for #LongTail with @coingecko_api and @superteam: the evaluation protocol is committed on
   > Solana before any scored forecast (tx: TODO). One confirmatory test, 15 Dec 00:00 UTC, fixed in advance. If the
   > model doesn't beat the base rate, we'll say so.
2. > The app is live at rugactuary.com: a token page with the death probability for a stated horizon, expected loss
   > next to the loss in a bad death (90th pct), exit slippage, and a data x-ray showing the source of each number.
   > Our numbers are "Rug Actuary estimates". Data provided by CoinGecko.
3. > There is also a Solana Action: it builds an unsigned Jupiter swap capped at the size your max loss allows, with
   > server checks before it returns anything. It stays off until a trained model gives it a cap; today's model is a
   > base-rate table. You can try the synthetic demo offline: `pnpm i && pnpm demo` (repo link: TODO).

## Later milestones (placeholders, fill from real results)

- First batch committed and verified: "Batch TODO is on mainnet (tx TODO). Anyone can recompute its root with
  `pnpm verify batch TODO`." Attach verifier output (TODO).
- First resolved batch: "First TODO-hour outcomes are in: Brier TODO vs base rate TODO on n = TODO resolved rows.
  Small sample, interval TODO." Only post numbers from `report.json`; if below the minimum sample, say
  "insufficient sample".
- Confirmatory test (15 Dec 00:00 UTC): post the verdict verbatim ("beats baseline A", "does not beat baseline A"
  or "not evaluable"), with delta-Brier interval and n.
- Submission: repo link, video link, one-line pitch, attribution (Data provided by CoinGecko).

## M4 - live record and wallet view (4 Dec 2026)

Numbers are from the public API on 4 Dec 2026, about 08:30 UTC. No performance numbers exist; do not add any. Add the
repo link when public.

Draft A (single post):

> Rug Actuary day 4 for #LongTail: 42 forecast batches (240 forecasts) are now committed on Solana mainnet before any
> outcome exists, and anyone can recompute them with `pnpm verify batch <id>`. The model today is a frozen base rate,
> so there are no accuracy numbers yet. First outcomes resolve from Dec 10; if the trained model doesn't beat the base
> rate, we'll say so. rugactuary.com. Data provided by CoinGecko. @coingecko_api @superteam

Draft B (thread, 3 posts):

1. > Day 4 of Rug Actuary for #LongTail with @coingecko_api and @superteam. A death probability for a stated horizon,
   > committed on Solana before the outcome. 42 batches / 240 forecasts so far, 0 resolved. That is a count, not a
   > result. rugactuary.com/track-record
2. > New: paste a wallet at rugactuary.com/wallet and see its holdings ranked by expected loss. Honest caveat: today's
   > model is a base-rate table and its loss figures are too low for pools that die quietly, so the page flags them.
   > Our numbers are "Rug Actuary estimates". Data provided by CoinGecko.
3. > Next: first 7-day outcomes on Dec 10, a trained model around Dec 9-10, and one pre-registered test on Dec 15 against
   > the base rate. Result gets posted either way. Protocol (committed on-chain): TODO (tx link).

## M5 - repo public, first trained model, survival-market feed (7 Dec 2026)

Tag @coingecko_api @superteam. Numbers from https://rugactuary.com/track-record on the day; check before posting.

Single post:

> Rug Actuary, day 6 for #LongTail: the repo is public (github.com/mihailShumilov/rugactuary, MIT) and the first
> trained model went live, its hash committed on Solana before a single outcome was known
> (solscan.io/tx/2MeZFYXRFSDsRLdjPKAtrZkgcdsyvCr9e4Ufg4PUG2zMUmn4pG9c3h8UPP8Cg2i5wQCDo8igMCJHH5e9d5qartKA).
> Honest: it learned from ~400 resolved pools, so it is coarse. The pre-registered test on 15 Dec decides if it beats
> the base rate. @coingecko_api @superteam

Thread:

1. > Every forecast Rug Actuary makes is a yes/no question: is this token dead at hour 24? Each one is committed on
   > Solana before the answer exists, and each answer is committed too. That makes it a resolution feed:
   > rugactuary.com/builders, GET /api/markets, no key.
2. > A prediction market on token survival can settle YES / NO / void against an outcome anyone can verify with one
   > command, and use our probability as a reference price. It is our label, verifiable rather than trustless; the
   > page says so.
3. > Also new: paste any Solana token, even minutes old, and get a "first look": live pool facts from
   > @coingecko_api / GeckoTerminal, a coverage checklist and when its first committed forecast can happen. Not a
   > forecast, and labelled as one isn't.
4. > Model status: base-rate tables until this morning (as good as the best constant guess). Now a first trained
   > model. Whether it beats the base rate is decided on 15 Dec by a test registered in advance; posted either way.

## M6 - Solana PM submission, settlement feed, videos (9 Dec 2026)

Tag @coingecko_api @superteam and Superteam Ukraine (check the handle in X before posting; assumed @SuperteamUA).
Numbers from /api/track-record on 9 Dec 2026 ~20:00 UTC; re-check before posting.

Single post:

> Rug Actuary, day 8 for #LongTail: 7,600+ forecasts committed on Solana before their outcomes, 3,200+ outcomes
> resolved on-chain. Also entered the @solana Perps & Prediction Markets hackathon as a settlement feed.
> @coingecko_api @superteam @SuperteamUA 🇺🇦

Thread:

1. > Day 8 of Rug Actuary for #LongTail with @coingecko_api, @superteam and @SuperteamUA 🇺🇦. Count so far: 7,600+
   > forecasts in 570 Merkle batches on Solana, each written before its outcome existed; 3,200+ outcomes resolved and
   > committed too. Counts, not a result.
2. > Each forecast is a yes/no question ("dead at hour 24?"), so the outcomes are a resolution feed. Entered in the
   > @solana Perps & Prediction Markets hackathon: open API, plus a script that checks each outcome against its memo,
   > then prints YES / NO / void. rugactuary.com/builders
3. > Honest: the outcome is our published label, verifiable but not trustless. Most 24 h "deaths" are pools going
   > quiet, and questions asked in a pool's first hour are near-certain YES. /builders says both.
4. > Next: 15 Dec 00:00 UTC, the one test we registered on-chain before the first forecast decides whether the
   > trained model beats the base rate. Posted either way. Data provided by CoinGecko.

## Day 10 - level record, full on-chain verification (10 Dec 2026)

Numbers from `/api/status`, `/api/track-record` and token pages on 10 Dec 2026 ~09:00 UTC. Attach the video or
`docs/img/demo.gif`.

Single post:

> Rug Actuary, day 10 for #LongTail: next to every death probability, the page now shows how that level has actually
> done. Our 20% level: 45% of resolved tokens died, so it says "likely too low" and warns on size. Interim, honest.
> rugactuary.com @coingecko_api @superteam

Thread:

1. > Day 10 of Rug Actuary for #LongTail with @coingecko_api and @superteam: the odds a new Solana token is dead at
   > hour 24, what you lose if it is, and a buy capped at the loss you choose. rugactuary.com
2. > New: each number sits next to its own track record. 83% level: 41% died. 20% level: 45% died. So below 98% our
   > model doesn't separate risk yet, and the page says so instead of hiding it.
3. > Verified: 827 of 827 Merkle batches on Solana re-checked against the public files with our open verifier, 0
   > failures. 8,289 forecasts committed before their outcomes; 3,713 resolved.
4. > The buy is a Solana Action: an unsigned Jupiter swap capped at your max loss, checked and simulated. Your wallet
   > signs, never us. No buy at 95%+ death odds.
5. > Test registered on-chain before the first forecast runs 15 Dec 00:00 UTC. Posted either way. ~90k
   > @coingecko_api credits, 7 errors. Data provided by CoinGecko.

## Day 11 - token tickers, connected-wallet check, capped-buy fix (11 Dec 2026)

Numbers from `/api/status` on 11 Dec 2026 ~20:30 UTC; re-check before posting. Attach a screenshot of the home boards
with tickers.

Single post:

> Rug Actuary, day 11 for #LongTail: every board and token page shows ticker + name ($ZETA ZetaChain), at zero extra
> @coingecko_api credits, and /wallet checks your connected wallet. 10,400+ forecasts committed on Solana before their
> outcomes. rugactuary.com @superteam

Thread:

1. > Day 11 of Rug Actuary for #LongTail with @coingecko_api and @superteam: the odds a new Solana token is dead at
   > hour 24, what you lose if it is, and a buy capped at that loss. rugactuary.com
2. > New: boards and token pages show the ticker and name, e.g. $ZETA ZetaChain. They come from the GeckoTerminal
   > response we already fetch, so 0 extra credits. The page warns: the deployer picks the name, trust the address.
3. > New: /wallet can check your connected wallet in one click. Connecting shares only your public address, nothing is
   > signed, and the address stays in the URL fragment, so it never reaches our server.
4. > Fixed: capped buys refused valid SOL prices, because Jupiter's price feed only moves every ~25 min. The check now
   > allows that and still requires CoinGecko's SOL price to agree within 3%.
5. > Count: 10,400+ forecasts in 761 Merkle batches on Solana, each written before its outcome; 5,300+ outcomes
   > resolved and committed. Pre-registered test: 15 Dec 00:00 UTC. Posted either way. Data provided by CoinGecko.

## Day 12 - M3 failed its release gate (12 Dec 2026)

Numbers from ADR 011 (outcome) and `/api/status` on 12 Dec 2026; re-check before posting. Attach a screenshot of the
"so far at this level" panel on a token page.

Single post:

> Rug Actuary, day 12 for #LongTail: we trained a new model today and did not ship it. The release gate, fixed two days
> earlier, asks for 5 calibrated levels below 98%. It got 4. The old model stays live, flaws listed.
> rugactuary.com @coingecko_api @superteam

Thread:

1. > Day 12 of Rug Actuary for #LongTail with @coingecko_api and @superteam: we trained a new model today and did not
   > ship it. It missed a release gate we had fixed two days earlier. rugactuary.com
2. > Why we wanted it: below 98%, the live model's levels barely separate risk. At its 20% level 36% of tokens died. At
   > its 83% level 45% died. Each token page shows that record next to the number.
3. > The gate: at least 5 calibrated levels below 98%. The new model has 4. One build, one try, no moving the bar
   > afterwards. The failed model and the reason are in the public repo.
4. > Live model so far, 1,707 scored 24 h forecasts (Brier, lower is better): model 0.060, plain logistic 0.062, base
   > rate 0.082. The gap to logistic is within noise. Interim numbers, no win claimed.
5. > Next: one test, registered on Solana before the first forecast, runs once at 15 Dec 00:00 UTC. We post the result
   > either way. 11,000+ forecasts committed before their outcomes. Data provided by CoinGecko.

## Day 15 - confirmatory test result (15 Dec 2026)

Published 16 Dec 2026 (updated wording: "ran on 15 Dec", nightly retrain line): https://x.com/mschumilow/status/2133166294300266831

Numbers from `/api/track-record` `confirmatory.result` (computed 15 Dec 03:25 UTC) and the `RA1|confirmatory` memo
(slot 481660105). Attach a screenshot of the confirmatory section of `/track-record`.

Single post:

> Rug Actuary for #LongTail: the one test we registered on Solana before our first forecast ran today. Verdict: the model beats the base rate on 24 h death odds. ΔBrier −0.022 (95% CI −0.028 to −0.015), 2,467 forecasts. rugactuary.com/track-record @coingecko_api @superteam

Thread:

1. > Rug Actuary for #LongTail with @coingecko_api and @superteam: the one test we registered on Solana before our first forecast ran today. Verdict, verbatim: the model beats baseline A (the base rate). rugactuary.com/track-record
2. > The setup: protocol hashed on-chain 3 Dec. Every forecast committed on-chain before its outcome. On 15 Dec, compare the model's Brier score with the frozen base-rate table on the same forecasts. A win only if the whole 95% interval is below zero.
3. > Result on 2,467 resolved 24 h forecasts from 1,935 pools: model 0.057, base rate 0.079 (lower is better). Difference −0.022, 95% CI −0.028 to −0.015. The 72 h head had no trained model, so the registered 24 h fallback ran.
4. > What it does not show: the model is not shown to beat a plain logistic baseline. About 92% of these pools die, and the data is one week of one market. It prices risk; it does not detect scams.
5. > Check it: the result's hash is in a Solana memo, so anyone can recompute it from /api/track-record. 14,800+ forecasts committed before their outcomes. Data provided by CoinGecko.
   > https://solscan.io/tx/3JQ317CRZfLyVF27nnez31dj8SoB6sKTnsKuLQDJwAMzrnFUXYWk92Wz2zVzv7phjL2yhih8X8moVqExLgu5D4bC

## Hackathon result - 4th place (22 Dec 2026)

Published:

- X: https://x.com/mschumilow/status/2135462051820839256
- LinkedIn: https://www.linkedin.com/feed/update/urn:li:activity:7541227980891512833/

Submission: https://superteam.fun/earn/feed/submission/f73fd920-b844-4a16-89d9-7ccd4d94b672. The 838 submissions figure is
from the track's listing page on 22 Dec 2026.

X draft (the published wording may differ):

> 4th place for Rug Actuary in the Trading track of #LongTail, on a page showing 838 submissions 🎉
>
> It estimates the odds that a new Solana token is dead in 24 h. Every scored forecast goes on-chain before the outcome.
>
> Thanks @coingecko_api @superteam
>
> rugactuary.com
