# Submission checklist (BUILD_SPEC section 21)

Status as of 9 Dec 2026, about 22:15 UTC. "Done" requires evidence; "partial" and "missing" list what to do. Update
the evidence column before submitting (15 Dec 14:00 Kyiv; hard deadline 23:59 UTC).

| # | Item | Status | Evidence / next step |
|---|---|---|---|
| 1 | Public GitHub repo; no secrets in history (gitleaks clean); `.env.example` present | done | Public mirror https://github.com/mihailShumilov/rugactuary (MIT `LICENSE`), synced by patch from this repo without the internal tooling folders; gitleaks runs in pre-commit and CI. Re-run `gitleaks git` on the mirror before submitting. |
| 2 | `pnpm i && pnpm demo` works on a clean machine in under 5 min (fresh clone) | partial | Hosted fixtures copy answers 200 (9 Dec). Time a fresh clone of the public mirror and record it. |
| 3 | Live site up on the custom domain, `MODE=live`, `/status` green | done | `/api/status` 9 Dec 22:10 UTC: `mode: live`, M1 hash active, 577 commit and 196 resolve batches. Nightly cron fixed on 9 Dec (ADR 002 operations log); check the 10 Dec 03:25 / 03:40 UTC runs. |
| 4 | README sections complete; "How CoinGecko API is used" and "How Solana is used" present | partial | Refreshed 9 Dec (live numbers, M1 interim results, M2 not built, 24 h fallback). GIF added 10 Dec. Missing: video link, final credit figure. |
| 5 | Attribution on every data view; our numbers labelled as estimates; "Not financial advice" | done | ui-reviewer 9 Dec: every route has one h1, the estimate label and both attributions; axe 0 violations at 375 and 1440 in both themes. |
| 6 | At least 1 resolved 7-day batch shown with on-chain links; verifier passes on all batches | partial | 24 h and 72 h outcomes are committed (first resolve batch 4 Dec). First 7-day windows close from 10 Dec: then run `pnpm verify all --since 2026-12-03 --committer Bbjw92wJBskZK3obt5FyELXvGa9uiWwiSoj8Jfi2ytMN` and save the output. |
| 7 | Blink works; Dialect registry status noted | partial | Our preview `/blink/<mint>` renders the public Action; POST builds an unsigned capped swap after the server checks (a real balance check answers "not enough SOL" for an empty wallet). dial.to paused by its owner; registry not submitted. Video shows the buy up to the wallet prompt (no signature). |
| 8 | Video 3:00 or less, public link, real numbers | partial | Long Tail cut recorded 10 Dec (2:45, live site, live numbers, buy up to the wallet prompt with a demo wallet that never signs). Re-record the track-record scene after the 15 Dec 00:00 UTC test so the video states the result; then upload and link. |
| 9 | Earn form fields | partial | `submission-answers.md` refreshed 9 Dec. Missing: video URL, X handles, final credits, confirmatory result. |
| 10 | No forbidden claims anywhere | partial | Re-run the grep below over the final text. |
| 11 | Independent cold review against the judging rubric done; blockers fixed | partial | Judge pass #2 on 9 Dec (usefulness 4, data 8, execution 7, Solana 8, design 6, trading 3). Fixed: buy refusal copy, "buyable now" list, binding average-loss presets, stale README and answers. One more pass after the video. |
| 12 | Credits remaining >= 120k for judging; committer balance >= 0.02 SOL | partial | 83,172 of the 400,000 hard cap used (9 Dec); about 13–15k a day, so about 170k by 15 Dec. Check the committer balance on Solscan. |
| 13 | Submitted by 15 Dec 14:00 Kyiv; confirmation screenshot saved | missing | Do on the day. |

## Additional release items (from the protocol and ADRs)

| Item | Status | Evidence / next step |
|---|---|---|
| Protocol P1 committed on mainnet (`RA1\|protocol\|...`) with the M0 model hash | done | Sent 3 Dec 2026 20:21 UTC, [`3SQB1FSC…`](https://solscan.io/tx/3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8) (slot 477103145, 3 Dec 2026 20:21 UTC; memo `RA1|protocol|7b0d0bd9…|8d82a067…`, M0 model hash `8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f`). Transaction filled in `README.md`, `docs/methodology.md` at the `<!-- PROTOCOL_TX -->` markers and in the post. `docs/protocol.md` must not be edited after the hash is taken (`sha256sum docs/protocol.md`). |
| M0 model hash frozen (base rates, about 20:05 UTC on 3 Dec) and published | missing | Needs the model.json in public storage and the memo above. No predictions are built under a hash until a confirmed memo names it (ADR 009); `/status` shows `model_hash: null` today. |
| M0.1 decision (6 Dec 16:00 UTC rule) | missing | Record the outcome and, if built, its `RA1\|model` memo (committed only while M0 is still active). |
| First trained model (targeted about 5 to 10 Dec) | missing | Must be committed in an `RA1\|model` memo before its validation fold is scored; model card rendered from `docs/model-card-template.md`. |
| Confirmatory test run once at 15 Dec 00:00 UTC; result stated verbatim | missing | Output from the metrics job and `report.json` hash; stated in README, UI and video whatever the result (72 h primary, 24 h fallback, or not evaluable). |
| `report.json` generated per head and per model hash | missing | The only source for README results, model cards and video numbers. |
| Model card rendered for each committed hash | missing | Use `docs/model-card-template.md`. |
| Backfill is descriptive only | done | ADR 007; training, export and the model loader refuse backfill rows (tests). Not run against the live API. |
| CoinGecko direct-call guard green in CI | done | `pnpm check:cg-direct` is a step in `.github/workflows/ci.yml`. |
| gitleaks in CI and pre-commit | done | `.github/workflows/ci.yml` job `gitleaks`; `lefthook.yml` pre-commit hook. |
| Methodology page source | done (text); no web route | `docs/methodology.md`. The web app has no `/method` route; link to the file in the README instead, or add the route. |
| Wallet view (rank holdings by expected loss) | missing | Not implemented (`/api/wallet/:address` answers "not implemented"). Do not show it in the video; use the fallback in the script. |
| Per-token OG image (`/og/t/:mint.png`) | missing | Not shipped; the Blink uses a static icon. |
| Cloudflare Web Analytics beacon CSP noise | missing | See the note below. |

## Commands used for evidence

```bash
gitleaks git --no-banner                                   # secrets in history
pnpm lint && pnpm typecheck && pnpm test                   # code health
pnpm check:cg-direct                                       # no CoinGecko calls outside the client
grep -rniE --exclude=checklist.md "detects? (scams?|rugs?)|proven accurate|first (to|ml|on-chain|survival)" \
  README.md docs/methodology.md docs/model-card-template.md docs/release apps/web/src  # forbidden claims
pnpm verify all --since 2026-12-03 --committer <address>   # verifier over all batches
curl -s https://rugactuary.com/api/status                  # live status and credits
curl -sI https://rugactuary.com/actions.json               # Actions headers
```

The forbidden-claims grep matches the "Not" examples in `docs/protocol.md` and `docs/BUILD_SPEC.md` on purpose;
those files are not in the list above. Also grep the public repo for the names of the internal tooling folders and files before publishing, and confirm
they are absent.

## Known console noise: Cloudflare Web Analytics beacon

The live console can show a CSP violation for `static.cloudflareinsights.com/beacon.min.js`. Nothing in this repo
adds that script (no beacon tag in `apps/web/index.html`, none in the Worker, `observability` in `wrangler.jsonc`
only turns on Workers logs). It is injected by the Cloudflare zone setting "Web Analytics" (automatic setup), and our
strict CSP (`script-src 'self'`) correctly blocks it. Fix at submission by switching that setting off in the
dashboard (Analytics and Logs, Web Analytics, the site, Disable) or by using manual setup. Do not add the host to
`script-src` or `connect-src`.
