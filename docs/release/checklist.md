# Submission checklist (BUILD_SPEC section 21)

Status as of 3 Dec 2026 on branch `docs/release-draft`. "Done" requires evidence; "missing" lists what to do. Update
the evidence column at each milestone and before submitting (15 Dec 14:00 Kyiv; hard deadline 23:59 UTC).

| # | Item | Status | Evidence / next step |
|---|---|---|---|
| 1 | Public GitHub repo; no secrets in history (gitleaks clean); `.env.example` present | partial | `.env.example` present (names only). `gitleaks git` on 3 Dec: 72 commits scanned, no leaks found. Missing: repo is not public yet (TODO: URL); re-run gitleaks on the final history. |
| 2 | `pnpm i && pnpm demo` works on a clean machine in under 5 min (fresh clone) | missing | Script exists (`pnpm demo`, ADR 000 item 5) but `fixtures/coingecko` is not committed, and the web app has only the index route. Test from a fresh clone; record the time. |
| 3 | Live site up (custom domain or workers.dev), `MODE=live`, `/status` green | missing | No deployed URL known. Evidence to collect: URL, `curl <url>/status` output, screenshot. |
| 4 | README sections per section 20 complete; "How CoinGecko API is used" and "How Solana is used" present | partial | Draft README has both sections. TODO: badges, GIF, results table, verifier sample output, screenshots, protocol tx link, license. |
| 5 | Attribution on every data view; our numbers labelled as estimates; "Not financial advice" | missing | Present in README and `docs/methodology.md`. UI not built beyond index; check each view with the ui-reviewer agent and screenshots at 375 and 1440 px. |
| 6 | At least 1 resolved 7-day batch shown with on-chain links; verifier passes on all batches | missing | First 7-day windows close around 10 Dec (collection started 3 Dec). Evidence: `pnpm verify all --since 2026-12-03 --committer <address>` exit code 0 plus resolve tx links. Verifier code and tests exist (`tools/verifier`). |
| 7 | Blink works on dial.to; Dialect registry status noted | missing | `/actions` not implemented in the repo yet (cut-list item 5 allows dropping the in-app buy, not the Blink). Evidence: dial.to link and screenshot; registry status text. |
| 8 | Video 3:00 or less, public link, real numbers | missing | Script drafted in `docs/release/video-script.md`. Record after real numbers exist; test link while logged out. |
| 9 | Earn form fields: repo, video, name and one-line pitch, CoinGecko role, Solana use, X handles, API feedback | partial | Answers drafted in `docs/release/submission-answers.md`. Missing: X handles, repo/video URLs. |
| 10 | No forbidden claims anywhere (grep README, UI, video script) | partial | Run on 3 Dec over `README.md docs/methodology.md docs/model-card-template.md docs/release` (see command below): no matches. Re-run including `apps/web/src` once the UI exists. |
| 11 | Judge agent final pass done; blockers fixed | missing | Run the judge agent cold (milestones M4, M6 and before submission). |
| 12 | Credits remaining >= 120k for judging; committer balance >= 0.02 SOL | missing | Evidence: `/status` credit counters and a Solscan balance screenshot. Collector credit estimate (~7.1k/day, ADR 002) is above the 6.5k/day plan; check `/status` on 4 Dec. |
| 13 | Submitted by 15 Dec 14:00 Kyiv; confirmation screenshot saved | missing | Do on the day. |

## Additional release items (from the protocol and ADRs)

| Item | Status | Evidence / next step |
|---|---|---|
| Protocol P1 committed on mainnet (`RA1\|protocol\|...`) with model hash | missing | TODO tx link; protocol sha256 = `sha256sum docs/protocol.md` at commit time (do not edit the file afterwards). |
| M0 model hash committed (`RA1\|model\|...`) before any validation scoring | missing | TODO tx link. |
| M0.1 decision (6 Dec 16:00 UTC rule) | missing | Record the outcome and, if built, its model memo. |
| Confirmatory test run once at 15 Dec 00:00 UTC; result stated verbatim | missing | Output from the metrics job and `report.json` hash; stated in README, UI and video whatever the result. |
| `report.json` generated and committed per head and per model hash | missing | Needed as the only source for README results, model cards and video numbers. |
| Model card rendered for each committed hash | missing | Use `docs/model-card-template.md`. |
| CoinGecko direct-call guard green in CI | done | `pnpm check:cg-direct` is a step in `.github/workflows/ci.yml`. |
| Methodology page source | done (draft) | `docs/methodology.md`; becomes `/method` in the web app. |

## Commands used for evidence

```bash
gitleaks git --no-banner                                   # secrets in history
pnpm lint && pnpm typecheck && pnpm test                   # code health
pnpm check:cg-direct                                       # no CoinGecko calls outside the client
grep -rniE "detects? (scams?|rugs?)|proven accurate|first (to|ml|on-chain|survival)" \
  README.md docs/methodology.md docs/release apps/web/src  # forbidden claims (BUILD_SPEC and CLAUDE.md quote them on purpose; exclude them)
pnpm verify all --since 2026-12-03 --committer <address>   # verifier over all batches
curl -s <live-url>/status                                  # live status and credits
```

## Known console noise: Cloudflare Web Analytics beacon

The live console can show a CSP violation for `static.cloudflareinsights.com/beacon.min.js`. Nothing in this repo
adds that script (no beacon tag in `apps/web/index.html`, none in the Worker, `observability` in `wrangler.jsonc`
only turns on Workers logs). It is injected by the Cloudflare zone setting "Web Analytics" (automatic setup), and our
strict CSP (`script-src 'self'`) correctly blocks it. Fix at submission by switching that setting off in the
dashboard (Analytics and Logs, Web Analytics, the site, Disable) or by using manual setup. Do not add the host to
`script-src`/`connect-src`.
