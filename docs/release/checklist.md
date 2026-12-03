# Submission checklist (BUILD_SPEC section 21)

Status as of 3 Dec 2026 (branch `docs/release-refresh`). "Done" requires evidence; "partial" and "missing" list what
to do. Update the evidence column at each milestone and before submitting (15 Dec 14:00 Kyiv; hard deadline 23:59 UTC).

Live snapshot used for the evidence below: `curl -s https://rugactuary.com/api/status` on 3 Dec returned
`mode: live`, `model_hash: null`, 0 commit batches, 0 resolve batches, 8,084 pending and 5,416 skipped decision
points, collector credits recorded on `/status`. So nothing is committed on-chain yet; no result exists.

| # | Item | Status | Evidence / next step |
|---|---|---|---|
| 1 | Public GitHub repo; no secrets in history (gitleaks clean); `.env.example` present | partial | `.env.example` present (names only). `gitleaks git --no-banner` on 3 Dec: 120 commits scanned, no leaks found. Missing: the repo is not public yet (TODO: URL); **publish a clean public repo without internal tooling folders (do not ship the private tooling directory or the internal project-instructions file); run gitleaks on the full history of what is published; add a license** (MIT planned, no license file committed). |
| 2 | `pnpm i && pnpm demo` works on a clean machine in under 5 min (fresh clone) | partial | The fixture pack is committed (`fixtures/web/pack.json`, `fixtures/web/token-pack.json`) and `pnpm demo` runs the web app with `MODE=fixtures`; the hosted copy returns HTTP 200 at https://rug-actuary-web-fixtures.mschumilow.workers.dev. Not yet timed from a fresh clone of the final public repo: do it and record the time. |
| 3 | Live site up on the custom domain, `MODE=live`, `/status` green | partial | https://rugactuary.com is up in live mode (`/api/status` shows `mode: live`; `/actions.json` returns 200). "Green" is not yet true in a meaningful sense: no model hash is active in `/status`, no batch committed. Evidence to collect: `/status` screenshot after the first commit batch. |
| 4 | README sections per section 20 complete; "How CoinGecko API is used" and "How Solana is used" present | partial | README refreshed 3 Dec with quick start (four demo mints), pages, sizing, Blink, protocol P1, verifier commands, endpoints actually used, limitations, attribution. Missing: badges, GIF and screenshots, results table (all TODO until `report.json` exists), verifier sample output, protocol transaction link (`<!-- PROTOCOL_TX -->` marker), license, repo URL. |
| 5 | Attribution on every data view; our numbers labelled as estimates; "Not financial advice" | partial | Attribution and estimate labels are in README, methodology, Blink copy and `components/attribution.tsx`. Not yet verified view by view: take screenshots at 375 and 1440 px of `/`, `/t/:mint`, `/track-record`, `/status` and check the footer and the "Rug Actuary estimate" label on each. |
| 6 | At least 1 resolved 7-day batch shown with on-chain links; verifier passes on all batches | missing | No batch is committed yet. First 7-day windows close around 10 Dec. Evidence: `pnpm verify all --since 2026-12-03 --committer <address>` exit code 0 plus resolve tx links. Verifier code and tests exist (`tools/verifier`: `batch`, `proof`, `outcomes`, `all`). If no 7-day batch has resolved by the submission date, show the 24 h and 72 h resolved batches and say the 7-day head is not yet evaluable. |
| 7 | Blink works on dial.to; Dialect registry status noted | partial | `GET /actions.json` and `/api/actions/size/:mint` are implemented and tested, served at https://rugactuary.com/actions.json (200). **Dialect registry not submitted** (`docs/release/dialect-registry.md`). Missing: a dial.to screenshot for a live in-scope token, and a capped buy built and simulated with a trained model (with the base-rate model the Blink has no buy buttons by design). |
| 8 | Video 3:00 or less, public link, real numbers | missing | Script drafted in `docs/release/video-script.md`, with fallbacks per scene. Record after real numbers exist; test the link while logged out. |
| 9 | Earn form fields: repo, video, name and one-line pitch, CoinGecko role, Solana use, X handles, API feedback | partial | Answers drafted in `docs/release/submission-answers.md`. Missing: X handles, repo and video URLs, final credit figure. |
| 10 | No forbidden claims anywhere (grep README, UI, video script) | partial | Run the command below over `README.md docs apps/web/src` before every push. Re-run on the final text. |
| 11 | Independent cold review against the judging rubric done; blockers fixed | missing | Run a cold review at the next milestones and before submission; record what was fixed. |
| 12 | Credits remaining >= 120k for judging; committer balance >= 0.02 SOL | missing | `/status` shows the credit counters; the hard cap is 400,000 and the daily soft cap 30,000. Only a few hundred credits are recorded so far (collector about 650 per day by the owner's 3 Dec reading; will rise once predictions and resolution run). Check the committer balance on Solscan and save a screenshot. |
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
