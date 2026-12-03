# Demo video script (3:00 maximum)

Draft, refreshed 3 Dec 2026. Every number is a placeholder, filled on recording day from `report.json`, the committed
batches and the live site (note the timestamp). If the model loses to a baseline, say so on screen and in the
voice-over (the 2:20 scene has a branch for it). Do not record a scene whose feature is not live; use the fallback
listed.

Format: 1440p, cursor highlighted, no dead air, burned-in captions for key numbers, public link (YouTube, Loom or X).
Persistent footer on every data screen: "Data provided by CoinGecko - On-chain data provided by GeckoTerminal".
Our numbers carry the label "Rug Actuary estimate".

Record on https://rugactuary.com (live), not on the synthetic demo, unless a scene says otherwise. Never show the
demo fixtures as if they were real forecasts.

## Shot list

| Time | On screen | Voice-over (draft) |
|---|---|---|
| 0:00-0:25 | Solscan tab showing the protocol memo and one `RA1\|commit` memo from 3 Dec or later (TODO: tx links), then `/track-record` with the reliability diagram and the number of resolved batches (TODO: n). | "On December third we committed our evaluation rules to Solana, and then our forecasts, before anyone knew how they would end. Here is what happened to them." |
| 0:25-0:50 | Split screen: a 0-100 risk score with no horizon on one side, a probability with a horizon and a cohort on the other. Then a chart of pools per creation hour dropping at about 7 days (from ADR 001). | "A score is not a probability. It has no horizon, and nobody publishes whether it was right. And pool lists mostly show survivors: after about a week, the drained pools drop out of the index. So we collect forward, from creation, and keep the ones that die." |
| 0:50-1:50 | Home page: the "latest forecasts" board, click a fresh in-scope token (or paste a mint) to open `/t/:mint`. Show: the probability with its horizon and cohort line (TODO: p, horizon, cohort n), expected loss next to the loss in a bad death (90th pct), the slippage curve, the "max I can lose if it dies" input (TODO: T, S\*). Say that with only that input the size equals the max loss, and show the optional "average loss" input making the size shrink (TODO: B, S\*). Open the data x-ray on one number to show source and timestamp, then the receipt linking to the commit transaction. | "For this token the estimate for the next TODO hours is TODO percent, from a cohort of TODO pools. Expected loss is TODO. In a bad death, the ninetieth percentile, you lose TODO. We show both. If the most you can lose is TODO dollars, the size is TODO. The odds don't change that size, they show up in the expected loss. Add an average loss you can live with and the odds do shrink it. Every number opens to its source, and the forecast links to its Solana transaction." |
| 1:50-2:20 | Blink on dial.to for the same mint: the card, the capped buy button, the wallet prompt with the simulation (TODO: only with a trained model active). Mention the checks: allowlist, simulated balance, six-hour staleness. Fallback if no trained model is active: show the Blink card with the probability and the disabled state "sizing available with the first trained model", and say plainly that buys switch on with the first trained model. Do not show the wallet view: it is not built. | "One click builds a swap capped at that size, and you sign it yourself. The server never signs for you and refuses anything above the cap, anything stale, and anything that doesn't pass simulation. Until a trained model is live, there is no cap, so there is no buy." |
| 2:20-2:50 | Table of Brier score for the model, baseline A (base rate), B and C (GT Score), per head, with sample sizes and intervals (TODO: from `report.json`), and the one pre-registered confirmatory test result verbatim (TODO). Terminal: `pnpm verify batch <id>` ending in OK (TODO: real id). | "Here is how it compares with the base rate and with GT Score, with sample sizes. [If it loses: The model does not beat the base rate yet; here is the interval.] The one test we registered in advance said: TODO. Anyone can verify every committed forecast with one command." |
| 2:50-3:00 | Logo, URL, README path, footer attribution. | "Rug Actuary. The probability, the price of being wrong, and the most you should put in." |

## Branches

- 7-day outcomes not yet resolved on recording day: use the 24 h and 72 h resolved batches, name the head on screen,
  and state that the 7-day head has no validation yet.
- Confirmatory test (15 Dec 00:00 UTC) result: show it verbatim ("72 h: beats baseline A", "does not beat baseline
  A", "24 h (fallback): ...", "not evaluable" or "protocol failure") with the interval and n.
- No batches resolved at all on recording day: open with the protocol memo and the commit memos only, and say the
  first outcomes are still pending. Do not show the synthetic demo as results.
- Never make scam-detection, accuracy-proof or priority claims beyond the hedged claims in the submission answers.

## Recording checklist

- Real numbers, read from `report.json` and `/status` at recording time (note the timestamp).
- All tx links open on mainnet.
- Final cut at or under 3:00; public link tested while logged out.
- Captions: probability, n, Brier values, the footer attribution.
- No wallet addresses with real funds, no keys or dev-vars files, no private dashboards on screen.
