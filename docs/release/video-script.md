# Demo video script (3:00 maximum)

Draft. Every number is a placeholder, filled on recording day from `report.json`, the committed batches and the live
site. If the model loses to a baseline, say so on screen and in the voice-over (the 2:20 scene has a branch for it).
Do not record a scene whose feature is not live; use the fallback listed.

Format: 1440p, cursor highlighted, no dead air, burned-in captions for key numbers, public link (YouTube, Loom or X).
Persistent footer on every data screen: "Data provided by CoinGecko - On-chain data provided by GeckoTerminal".
Our numbers carry the label "Rug Actuary estimate".

## Shot list

| Time | On screen | Voice-over (draft) |
|---|---|---|
| 0:00-0:25 | Solscan tab showing the first protocol memo and one `RA1\|commit` memo from 3 Dec (TODO: tx links), then `/track-record` with the reliability diagram and the count of resolved batches (TODO: n). | "On December third we wrote these forecasts to Solana, before anyone knew how they would end. Here is what happened to them." |
| 0:25-0:50 | Split screen: a 0-100 risk score with no horizon on one side, a probability with a horizon and a cohort on the other. Then a chart of pools per creation hour dropping at 7 days (from ADR 001). | "A score is not a probability. It has no horizon, and nobody publishes whether it was right. And pool lists mostly show survivors: after about a week, the drained pools drop out of the index. So we collect forward, from creation, and keep the ones that die." |
| 0:50-1:50 | Paste a fresh in-scope token mint, open `/t/:mint`. Show: the 7-day probability with its cohort line (TODO: p, cohort n), expected loss next to loss-if-dead, the slippage curve, the budget slider (TODO: budget, max size). Open the Data X-ray on one number to show source and timestamp. | "For this token the 7-day estimate is TODO percent, from a cohort of TODO pools. Expected loss is TODO, and if it dies the loss is TODO, shown together. With a TODO dollar risk budget, the most you should put in is TODO, exit slippage included. Every number opens to its source." |
| 1:50-2:20 | Blink on dial.to (or in X): sign a swap capped at the maximum size. Then the wallet view ranking holdings by expected loss. Fallback if the Blink or wallet view is not live: show the max-size answer and say it is the next step, do not mock it. | "One click builds a swap capped at that size, and you sign it yourself. Connect a wallet to see which holdings carry the most expected loss this week." |
| 2:20-2:50 | Table of Brier score for the model, baseline A (base rate), B and C (GT Score), per head, with sample sizes and intervals (TODO: from report.json). Terminal: `pnpm verify batch <id>` ending in OK (TODO: real id). | "Here is how it compares with the base rate and with GT Score, with sample sizes. [If it loses: The model does not beat the base rate yet; here is the interval.] Anyone can verify every committed forecast with one command." |
| 2:50-3:00 | Logo, URL, README path, footer attribution. | "Rug Actuary. The probability, the price of being wrong, and the most you should put in." |

## Branches

- 7-day outcomes not yet resolved on recording day: use the 24 h and 72 h resolved batches, name the head on screen,
  and state that the 7-day head has no validation yet.
- Confirmatory test (15 Dec 00:00 UTC) result: show it verbatim - "beats baseline A", "does not beat baseline A" or
  "not evaluable" - with the interval and n.
- Never make scam-detection, accuracy-proof or priority claims beyond the hedged claims in the submission
  answers.

## Recording checklist

- Real numbers, read from `report.json` and `/status` at recording time (note the timestamp).
- All tx links open on mainnet.
- Final cut at or under 3:00; public link tested while logged out.
- Captions: probability, n, Brier values, the footer attribution.
