# ADR 006 — Blink, capped in-app buy and the RPC proxy

Date: 2026-12-03. Status: accepted (implementation). Basis: BUILD_SPEC §10, §12, §13, ADR 005, the
`solana-actions` skill. Versions verified on 3 Dec 2026: `@solana/kit` 8.6.0, `@solana/kit-plugin-wallet` 0.23.0,
`@solana/kit-plugin-rpc` 0.23.0, `@solana/react` 8.6.0, `@solana-program/memo` 0.16.0,
`@solana-program/compute-budget` 0.20.0; Solana Actions spec 2.4 (`solana-developers/solana-actions`,
`packages/actions-spec`); Jupiter Swap API v2 `/swap/v2/build` and Price API v3 (developers.jup.ag).

## Decisions

**No S\*, no buy.** Sizing comes only from `sizeFromPrediction` (ADR 005). When it returns null (M0 rates models
have no LGD_p90), when the token is out of scope, when there is no current estimate, or when p ≥ 0.95, the Blink is
`disabled: true` with an `error` that says why ("Sizing available with the first trained model. Without a size cap
no buy is offered."), and POST returns 422. Without S\* there is no cap, and the server never builds an uncapped
buy. With the M0 model in production, the live Blink therefore shows P(dead at day 7) but no buy buttons. This is
intended, not a bug.

**Amount.** The Blink buys exactly S\*(B) for the chosen risk budget B ($10 / $25 / $50 / custom 1–1,000).
`POST /api/buy/build` accepts an optional `amount_usd`; above S\* it is refused (`above_cap`), never clamped
silently. Lamports = floor(amount / SOL price) in integer micro-USD, so the lamports are worth at most S\*; the
Worker re-checks this before calling Jupiter, and `validateSwapBuild` requires Jupiter's `inAmount` to equal those
lamports (ExactIn).

**SOL price from Jupiter Price v3, not CoinGecko `simplePriceSol`.** §10.1 names `simplePriceSol`, but the web
Worker has no CoinGecko key (§5.1 lists it for the engine only) and golden rule 1 forbids a second CoinGecko path.
Jupiter's price is the same venue that executes the swap, uses the key the web Worker already holds, and is cached
30 s. If the web Worker later gets a gated CoinGecko client (M4), switching is one function in `buy-service.ts`.

**Transaction.** v0 (Jupiter `/build` default, lookup tables from `addressesByLookupTableAddress`), not v1: dial.to
and most wallets sign v0 today. Instructions: our CU limit (simulated units × 1.2, max 1.4M), Jupiter's CU price
clamped to 1,000,000 µlamports/CU, setup, swap, cleanup, other, then the Memo
`RA1|buy|<mint>|p=<p 4dp>|cap=<S* 2dp>|b=<batch or none>`. Fee payer = the user; the wire transaction is unsigned
(one empty signature slot). Jupiter is asked for `maxBytes=1050` to leave room for the CU limit and the Memo. The
transaction is simulated (`sigVerify: false`, `replaceRecentBlockhash: true`) before it is returned; a failing
simulation returns 422 with a plain reason and no transaction.

**Jupiter output is untrusted.** Rejected: input mint not wSOL, output mint not the token, swap mode not ExactIn,
`inAmount` ≠ capped lamports, slippage above 300 bps, min out above quoted out, any tip instruction, any signer other
than the taker, any non-ComputeBudget instruction in `computeBudgetInstructions`. No program allowlist: Jupiter does
not document a fixed set of program ids, and the wallet's own simulation shows the balance changes.

**Blink details.** Headers on every Actions response (errors included): CORS `*`, methods `GET,POST,PUT,OPTIONS`,
`X-Action-Version: 2.4`, `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`. `actions.json` maps `/t/*` to
`/api/actions/size/*` and `/api/actions/**` to itself. The icon is a static `/blink-icon.png` until `/og/t/:mint.png`
ships. Copy keeps the honesty rules: "Rug Actuary estimate, not financial advice", "7-day head not yet validated out
of sample", EL always next to "if it dies", attribution to CoinGecko / GeckoTerminal, buttons say "(capped)".
In dev, Vite's CORS middleware is off (`server.cors: false`) so the Worker answers preflights exactly as in
production (Vite's default CORS answers OPTIONS itself and only for localhost origins).

**Live quote source (interim).** Until the token risk report (M4) exists, the live Blink reads the latest committed
head-168 prediction of the token's tracked pool from D1 (≤ 24 h old), with S\* unavailable because predictions do
not store LGD_p90. Any source implementing `BuyQuoteSource` (e.g. the M4 report) replaces it.

**Fixtures.** `MODE=fixtures` returns deterministic synthetic quotes (labelled "fixtures" in the title and
"Synthetic fixture data" in the description) so the Blink GET renders offline; POST returns 422
"fixtures: no transaction …". The RPC proxy returns 503 in fixtures mode.

**`/api/rpc`.** Single JSON-RPC requests only; methods `getLatestBlockhash`, `sendTransaction`,
`simulateTransaction`, `getSignatureStatuses`, `getBalance`, `getAccountInfo`, `getMultipleAccounts`; body ≤ 64 KB;
cross-origin browser requests refused (Origin must be the site); per-IP limit `RPC_LIMITER` 60/min; upstream
failures replaced by a generic JSON-RPC error, so the Helius URL and key never reach a response or a log.

**Rate limits.** Workers Rate Limiting bindings, per IP and per Cloudflare location: `BUY_LIMITER` 10/min for the
Blink POST and `/api/buy/build` (Jupiter's free key is about 1 RPS; `/build` results are cached 15 s per
mint/amount/taker), `RPC_LIMITER` 60/min. A limiter error fails open and is logged.

**Wallet.** `@solana/kit-plugin-wallet` (`walletWithoutSigner`, Wallet Standard discovery) + its React hooks and
`useAction` from `@solana/react`; no wallet-adapter. The panel builds on the server, decodes and checks the tx
(v0, fee payer = connected account, unsigned), simulates again through `/api/rpc`, shows the summary (S\*, amount,
EL, Tail, P, slippage bound, fee payer, memo, simulated CU) and only then offers "ape $X (capped)". It prefers
sign-only wallets (then sends through `/api/rpc` and polls `getSignatureStatuses`) and falls back to
sign-and-send wallets. `<CappedBuy mint=… />` lazy-loads the wallet stack (about 27 KB gz); the initial bundle is
unchanged.

## Consequences

- Live buys appear only once a trained model with LGD_p90 is active and the quote source provides it.
- Merging with `feat/web-api`: that branch replaces `/api/*` 501 stubs and adds `API_LIMITER`; keep its
  `ratelimits` entry next to `BUY_LIMITER` and `RPC_LIMITER`, and drop its `/api/buy/build`, `/api/rpc` and
  `/api/actions/size/:mint` stubs in favour of the three `app.route(...)` lines.
