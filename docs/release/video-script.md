# Demo video script (3:00 maximum)

Refreshed 4 Dec 2026. Written against screens that exist today on https://rugactuary.com: `/`, `/t/<mint>`, `/wallet`,
`/track-record`, `/status`, `/cohorts`, `/method`. Every `TODO(date)` marker is filled on recording day from
`report.json`, the committed batches and the live site (note the timestamp on screen). Record after 13 Dec so the
first outcomes exist; if they do not, use the branches below. If the model loses to a baseline, say so in the
voice-over and on screen.

Format: 1440p, cursor highlighted, no dead air, burned-in captions for key numbers, public link (YouTube, Loom or X).
Persistent footer on every data screen: "Data provided by CoinGecko - On-chain data provided by GeckoTerminal".
Our numbers carry the label "Rug Actuary estimate". Never show the synthetic fixtures demo as real forecasts.

Honesty limits for the voice-over: no "detects scams", no "proven accurate", no "first" claims except the hedged ones
in `docs/release/submission-answers.md`. State plainly what the live model is on recording day.

## Shot list

| Time | On screen | Voice-over (draft) |
|---|---|---|
| 0:00-0:20 | Solscan: the protocol memo (3 Dec 2026, tx `3SQB1FSC...`) and one `RA1\|commit` memo. Cut to `/track-record` header showing totals (4 Dec figures: 42 commit batches, 240 records; TODO(13 Dec): current totals and resolved count). | "On December third we committed our evaluation rules to Solana. Since then every forecast is committed before its outcome is known. Here is what happened to them." |
| 0:20-0:45 | Short graphic: a 0-100 score with no horizon next to a probability with a horizon and a cohort. Then the pools-per-creation-hour chart that drops at about 7 days (ADR 001). Open `/method` briefly. | "A score has no horizon, and nobody publishes whether it was right. Pool lists show survivors: after about a week the drained pools drop out of the index. So we collect forward from creation and keep the ones that die." |
| 0:45-1:35 | `/` latest-forecasts board, pick a fresh token, open `/t/<mint>`. Show probability with horizon and cohort line (TODO(13 Dec): p, horizon, cohort n from the trained model), expected loss next to the loss in a bad death (90th pct) (TODO: only once a trained model with a loss table is live; M0 shows no tail and its loss figures are flagged as too low), slippage curve, "max I can lose if it dies" input (TODO: T, S*). Say that with that input alone the size equals the max loss, then set the optional average-loss input and show the size shrink (TODO: B, S*). Open the data x-ray on one number, then the receipt linking to the commit transaction. | "For this token the estimate for the next TODO hours is TODO percent, from a cohort of TODO pools. Expected loss is TODO. In a bad death, the ninetieth percentile, you lose TODO. We show both. Odds alone don't change the size; add an average loss you can live with and they do. Every number opens to its source, and the forecast links to its Solana transaction." |
| 1:35-1:55 | `/wallet`: paste a public demo address with no real funds (TODO: pick address), holdings ranked by expected loss. Click one row through to its token page. | "Paste a wallet and see which holdings carry the most expected loss." Add on recording day if M0 is still active: "These use the base-rate model, whose loss figures are known to be too low." |
| 1:55-2:15 | Capped buy. Preferred: first-party Blink preview `/blink/<mint>` (TODO: confirm it is live) and the wallet prompt with simulation (only if a trained model is active). Do not show dial.to: it is paused by its owner. Fallback with no trained model: show the disabled state "Sizing available with the first trained model" and say buys switch on with it. | "One click builds a swap capped at that size and you sign it yourself. The server never signs for you and refuses anything above the cap, stale, or failing simulation. With no trained model there is no cap, so there is no buy." |
| 2:15-2:50 | Table from `report.json`: Brier for the model, baseline A (base rate), B and C (GT Score), per head, with n and intervals (TODO(10-13 Dec)). The confirmatory test (15 Dec 00:00 UTC) result verbatim if already run (TODO). Terminal: `pnpm verify batch <id>` ending OK (TODO: real id; a 3 Dec sample is in the README). | "Here is how it compares with the base rate and with GT Score, with sample sizes. [If it loses: It does not beat the base rate yet; here is the interval.] The one test we registered in advance said: TODO. Anyone can verify every committed forecast with one command." |
| 2:50-3:00 | Logo, https://rugactuary.com, README path, footer attribution. | "Rug Actuary. The probability, the price of being wrong, and the most you should put in." |

## Variant for the Solana "Perps and Prediction Markets" submission (record by 8 Dec, ≤ 3 min)

Same footage, re-ordered around settlement. Numbers from https://rugactuary.com/track-record on the day.

| Time | Screen | Voice-over |
|---|---|---|
| 0:00-0:20 | `/` board, then Solscan: one `RA1\|commit` memo and one `RA1\|resolve` memo. | "Most new Solana tokens die within a day or two. Rug Actuary publishes the probability that a token is dead at hour 24, 72 or day 7, and commits every forecast to Solana before the outcome exists." |
| 0:20-1:05 | `/t/<mint>`: probability per horizon, max-size calculator (or the "sizing comes with the trained model" state), receipt card with the commit tx and Merkle proof. | "Each forecast is a yes/no question with a committed price. The receipt links to the Solana transaction and the proof of this exact record." |
| 1:05-1:50 | `/builders`: toggle open / resolved, one resolved row with its outcome, resolve tx and records link; the settlement rule; copy `pnpm verify outcomes <id>`; terminal shows it ending OK. | "That makes the outcomes a resolution feed for prediction markets on token survival: YES if it died, NO if it lived, void if it could not be resolved. Every outcome sits in a Merkle batch committed on Solana, and one command checks it. It is our published label, verifiable rather than trustless, and the page says so." |
| 1:50-2:20 | `/api/markets` JSON in the browser; `/blink/<mint>` card. | "The feed is an open API, no key. And the same forecast drives a Solana Action that builds a size-capped swap you sign in your own wallet." |
| 2:20-2:50 | `/track-record` 24 h cell: n, deaths, Brier, AUC. | "Honest status: until December seventh the live model was a base-rate table; on about a thousand resolved 24-hour questions it was as good as the best constant guess and barely ranked tokens. On the seventh the first trained model went live, committed on-chain before its outcomes. A test registered in advance decides on the fifteenth whether it beats the base rate, and we will publish the answer either way." |
| 2:50-3:00 | Logo, rugactuary.com, github.com/mihailShumilov/rugactuary, attribution. | "Rug Actuary: the odds a token dies, settled on Solana." |

## Branches

- No outcomes resolved on recording day (as on 4 Dec: 0 resolved, `no_data` on every head): open with the protocol and
  commit memos, say the first outcomes are pending, replace the 2:15 scene with the track-record counts and the
  verifier run. Do not show the fixtures demo as results.
- Only 24 h and 72 h resolved, 7-day not: name the head on screen and say the 7-day head has no validation yet.
- Trained model not active: no sizing, no buy, no tail loss; say so at 0:45 and 1:55 instead of showing numbers.
- Confirmatory test result: read it verbatim ("beats baseline A", "does not beat baseline A", "24 h (fallback): ...",
  "not evaluable", "protocol failure") with interval and n.

## Recording checklist

- Numbers read from `report.json` and `/api/status` at recording time, with the timestamp visible.
- All tx links open on mainnet; the final cut is 3:00 or less; the public link is tested logged out.
- Captions: probability, n, Brier values, footer attribution.
- No wallet with real funds, no keys or dev-vars files, no private dashboards on screen.
