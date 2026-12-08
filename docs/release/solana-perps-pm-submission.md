# Submission draft: Solana "Perps and Prediction Markets" hackathon

Deadline: Tue 8 Dec 2026, 4:00 pm ET (21:00 UTC, 23:00 Kyiv). Submit by 8 Dec 18:00 UTC at the latest.
Form: https://hackathons.solana.com/hackathons/perps-and-prediction-markets/submit (login; the owner submits).
At least one link is required (GitHub, live demo or video). Judging question: "could this be a real product that
people will actually use?" One main track; the pm-AMM bounty does not fit (we do not use the pm-AMM).

**Submitted 8 Dec 2026 ~12:00 UTC** (bounty track: Helius). Numbers below are from the live APIs on 7 Dec 2026 ~08:00 UTC.

## Name

Rug Actuary

## One-liner

The odds a long-tail Solana token dies, and the most you should put in, written to Solana before the outcome is known.

## Links

- Live demo (mainnet data, Solana mainnet receipts): https://rugactuary.com
- Example token page: https://rugactuary.com/t/CNXk66T6wAr2k2LEHPqyE2R9Nw5NaS58kzFte7Zqzbwp (the token shown in the video)
- Blink preview (our Solana Action rendered first-party): https://rugactuary.com/blink/CNXk66T6wAr2k2LEHPqyE2R9Nw5NaS58kzFte7Zqzbwp
- Track record (every forecast committed, then resolved): https://rugactuary.com/track-record
- First look at any Solana token, even minutes old (live pool facts + coverage checklist): https://rugactuary.com/t/<any mint>
- GitHub: https://github.com/mihailShumilov/rugactuary (MIT)
- Survival-market feed for builders: https://rugactuary.com/builders and `GET https://rugactuary.com/api/markets`
- Pitch video: TODO (upload link; 2:25 narrated walkthrough recorded 8 Dec from the live site, captions in .srt)

## Description (paste)

Most new Solana tokens collapse or go quiet within days. Traders size into them with no number for that risk. Rug Actuary gives
one: for a pool on PumpSwap or Meteora it publishes the probability the token is dead at hour 24, hour 72 and
day 7, the expected loss next to the loss if it dies, and the largest position that keeps the loss if it dies
under a limit you choose. Every forecast is written to Solana in a Merkle-committed memo batch every 15 minutes,
before its outcome exists, and every outcome is resolved and committed the same way, so committed records cannot
be edited after the fact (which decision points get a forecast is set by published scope rules; skips are counted
on /status). Each token page gives the command to check its forecast with our verifier CLI.

What it does today:
- Token page: death probability per horizon, a sizing calculator, entry and exit slippage, a data x-ray of the
  inputs, and the on-chain receipt with its Merkle proof.
- Wallet view: paste an address, get your long-tail holdings ranked by expected dollar loss next to the loss if
  they die.
- A Solana Action (Blink) that builds an unsigned, size-capped swap (Jupiter) with our memo; the server never
  signs and refuses anything above the cap or failing simulation. A first-party Blink preview renders it.
- A public track record with calibration, Brier, log loss and AUC, split by model hash.

Where it stands, honestly: until 7 Dec the live model was a base-rate table (the same probability for every token in a
cell), frozen before the first forecast. On 918 resolved 24-hour forecasts (879 scored, 802 deaths) its Brier score
was 0.081 (95% CI 0.063–0.100), about what a constant at the observed death rate scores (≈0.080), and its AUC
0.55: no skill beyond the base rate. On 7 Dec the
first trained model (M1, gradient-boosted trees) went live for the 24-hour question; it was trained on only about
400 resolved records, so it is coarse (most tokens get ≥98%). Whether it beats the base rate is decided by a test
pre-registered on-chain for 15 Dec; until then every number is descriptive, and if it does not win, the site says so.

Why Solana: the receipts are Solana memos (cheap enough to commit every 15 minutes), the capped buy is a Solana
Action signed in the user's own wallet, and the long tail being priced lives on Solana DEXs.

Theme: a resolution-oracle feed for prediction markets on token survival (we do not run a market). Every forecast is a binary question
("is this token dead at hour 24 / 72 / day 7?") with a committed probability, and every outcome is committed on
Solana in a Merkle batch before it can be edited. `GET /api/markets` lists open and resolved questions with the
commit and resolve transactions and proofs, so a market can settle YES / NO / void against an outcome anyone can
verify (`pnpm verify outcomes <batch>`), and can use our probability as a reference price. The outcome is our
published label (L1), not an on-chain fact about the token; /builders says so. We do not run a market or perps
ourselves. Honest limits a market must price in: "dead" under L1 includes going quiet (about 83% of resolved
24-hour deaths in the latest 200 questions were inactivity, sometimes with the price up), and questions asked in a
pool's first hour sit near 90–99% YES; questions asked at hour 24 or later are far less one-sided
(`?min_offset_h=24`). A settlement script that verifies each outcome on-chain is in `examples/settle-market.ts`.

What was built during the hackathon: everything; the survival-market feed and /builders page were added on
7 Dec for this track. The repository started on 2 Dec 2026; all code, the protocol,
the forward collector, the committer, the resolver, the web app and the Action were written since then.
Open-source components are standard libraries only (Cloudflare Workers, React, @solana/kit, Satori/resvg).
The same project is also entered in the CoinGecko × Superteam "Long Tail" hackathon (deadline 15 Dec), which
supplies the CoinGecko API access it runs on.

Data provided by CoinGecko. On-chain data provided by GeckoTerminal. Rug Actuary estimates; not financial advice.

## Before submitting (owner)

- [ ] Fill a fresh mint into the two example links (home page → any token) and open both.
- [ ] Pitch video (optional but strongly recommended): record the "Solana" variant in docs/release/video-script.md, ≤ 3 min.
- [ ] Re-check the track-record numbers in the description against https://rugactuary.com/track-record.
- [ ] Open https://rugactuary.com/builders and check the resolved list is not empty.
