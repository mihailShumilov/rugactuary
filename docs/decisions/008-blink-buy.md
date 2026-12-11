# ADR 008 — Blink, capped in-app buy and the RPC proxy

Date: 2026-12-03. Status: accepted (implementation). Basis: BUILD_SPEC §10, §12, §13, ADR 004 (rule S1), ADR 005, ADR 006 (token screen), the
internal Solana Actions notes. Versions verified on 3 Dec 2026: `@solana/kit` 8.6.0, `@solana/kit-plugin-wallet` 0.23.0,
`@solana/kit-plugin-rpc` 0.23.0, `@solana/react` 8.6.0, `@solana-program/memo` 0.16.0,
`@solana-program/compute-budget` 0.20.0; Solana Actions spec 2.4 (`solana-developers/solana-actions`,
`packages/actions-spec`); Jupiter Swap API v2 `/swap/v2/build` and Price API v3 (developers.jup.ag). Program ids
and instruction layouts were checked against the generated clients in `solana-program/{system,token,token-2022,
address-lookup-table}` and the Jupiter CPI crate (`jup-ag/jupiter-cpi`). Production domain: https://rugactuary.com
(`PUBLIC_BASE_URL`; `www` is served too). Security review fixes (B1, M1–M3, m1–m9) are folded in below.

## Decisions

**No S\*, no buy.** Sizing comes only from `sizeFromPrediction` (ADR 005). When it returns null (M0 rates models
have no LGD_p90), when the token is out of scope, when there is no current estimate, or when p ≥ 0.95, the Blink is
`disabled: true` with an `error` that says why ("sizing available with the first trained model. without a size cap
no buy is offered."), and POST returns 422. **Staleness:** an estimate older than 6 h (`asOf − t0 >
MAX_ESTIMATE_AGE_S`, a constant in `packages/core/src/sizing.ts`) is refused the same way (`stale_estimate`: "the
latest Rug Actuary estimate is N h old (limit 6 h): the pool has moved since, so no capped buy."). This replaced the
earlier `asOf − t0 ≤ h` rule (revision 3 Dec, cold rubric review): S* is computed from reserve_t0 and p at t0, and a
long-tail pool can lose most of its reserve within hours, so a 72 h-old reserve must not size a buy now. The token
page applies the same rule: its sizing carries `stale` and `age_s`, shows the numbers for reference with a "stale"
notice, and offers no buy. In fixtures `asOf` is the frozen pack's `now`. Consequence: a token gets a buy only within
6 h of its latest committed forecast. Without S\* there is no cap, and the server never builds an uncapped
buy. With the M0 model in production, the live Blink therefore shows P(dead at hour N) for the loss head but no buy
buttons, and the token page shows a disabled "ape (capped), unavailable". This is intended, not a bug.

**Two limits (ADR 005 rev. 2).** S\* is the largest size whose loss if it dies stays within T ("max I can lose if it
dies") and, when set, whose expected loss stays within B ("average loss I'm ok with"). The Blink's `budget` query
param keeps its name and means T, so old links still work; an optional `avg_loss` param is B (empty = not set). Blink
buttons read "$50 max loss if it dies · ape $X (capped)". S\* ≤ T always (ADR 005 rev. 2), and the Tail figure is
labelled "in a bad death (90th pct)" in the Blink description, the confirm message and the buy panel. `POST /api/buy/build` takes `max_loss_usd` and optional
`avg_loss_usd` (strict schema: the old `budget_usd` is refused, not silently reinterpreted).

**Live drift check** (model review, 3 Dec). S\* is sized on reserve_t0 and price_t0; the 6 h staleness rule bounds
their age but a long-tail pool can collapse within minutes. After Jupiter's route is validated and before any further
RPC work, the server reads the token's mint decimals (one `getMultipleAccounts`; owner must be Token or Token-2022)
and computes the live price the route implies: (lamports in × SOL/USD) / (tokens out). That price includes the
route's slippage and fees, so it reads slightly high, which only makes the check more lenient. When it is ≤ 0.5 ×
price_t0 (`MARKET_DRIFT_MIN_RATIO`, `marketDrift` in core) the build is refused with 422 `market_moved` ("the live
price is N% of the price at the Rug Actuary estimate's t0, so the max size, sized on the t0 numbers, no longer
applies. no capped buy."). An unreadable mint fails closed (422 `market_unverified`). `marketDrift` also refuses a
live reserve < 0.5 × reserve_t0, but the web Worker has no live reserve source (no CoinGecko key, golden rule 1;
Jupiter's route carries no reserve), so only the price check runs in production. The quote carries `priceT0Usd` from
the committed record.

**One S\* everywhere.** The quote behind the Blink and `/api/buy/build` is `buyQuoteFor` in `worker/token.ts`: the
same context (`resolveContext`) and the same `sizeFromPrediction` inputs as the token page's sizing (`sizingOf`,
both through `sizingInputsOf`): p is the committed `p_death` of the model's loss head (ADR 004 rule S1, 72 h for
the current models), LGD / LGD_p90 / survivor loss come from `predictHead`, and the market is reserve_t0 plus the
pool fee. So for given limits (T, B) the page's S\*, the Blink button's S\* and the buy cap are the same number
(route tests `one S* for page, Blink and buy cap`, with and without B). The Blink copy names the loss head's horizon ("P(dead at hour 72)"),
not a fixed "day 7". When the page cannot size (no feature vector, non-scope DEX, missing loss-head record) the buy
is refused with the page's reason.

**Amount.** The Blink buys exactly S\*(T, B) for the chosen max loss T ($10 / $25 / $50 / custom 1–1,000) and
optional B.
`POST /api/buy/build` accepts an optional `amount_usd`; above S\* it is refused (`above_cap`), never clamped
silently. Lamports = floor(amount / SOL price) in integer micro-USD, so the lamports are worth at most S\*; the
Worker re-checks this before calling Jupiter, and `validateSwapBuild` requires Jupiter's `inAmount` to equal those
lamports (ExactIn).

**SOL price: Jupiter Price v3, checked against CoinGecko.** §10.1 names `simplePriceSol`, but the web Worker has
no CoinGecko key (§5.1 lists it for the engine only) and golden rule 1 forbids a second CoinGecko path. The web
Worker prices with Jupiter (cached 30 s) and refuses to build (503 `price_check`) unless all hold (review M3):
the price is inside 20–2000 USD; Jupiter's `blockId` ("the Solana block at which the price was computed"; the docs
do not say slot or block height, so either is accepted via one `getEpochInfo`) is at most 1,500 behind the tip; and
the price is within 3% of the latest CoinGecko SOL/USD in D1 `sol_price_snapshots`, no older than 1 h. The engine
did not fetch SOL/USD before; its collect cron now calls `simplePriceSol` through the gate once per tick (1 credit
per 15 min, about 2.9k credits a month, category "collector") and stores it (`apps/engine/src/collector/sol-price.ts`,
migration `0008_buy_guards`). No stored price, no buy.

Amendment (11 Dec 2026): prod buys failed `price_check` because Jupiter advances the SOL `blockId` only every
~25 min (measured lag 3,650–3,850 slots before each update), so the 1,500 bound refused valid prices. The bound is
now 6,000 (≈ 40 min), and the CoinGecko reference must be at most 35 min old (was 1 h; the engine writes one every
~15 min), so both feeds cannot be an hour stale together. Band, 3% cross-check, max-price conversion and the S* assert
are unchanged.

**Transaction.** v0 (Jupiter `/build` default, lookup tables read on-chain, see below), not v1: dial.to
and most wallets sign v0 today. Instructions: our CU limit (simulated units × 1.2, max 1.4M), Jupiter's CU price
clamped to 1,000,000 µlamports/CU, setup, swap, cleanup, other, then the Memo
`RA1|buy|<mint>|p=<p 4dp>|cap=<S* 2dp>|b=<batch or none>`. Fee payer = the user; the wire transaction is unsigned
(one empty signature slot). Jupiter is asked for `maxBytes=1050` to leave room for the CU limit and the Memo. The
transaction is simulated (`sigVerify: false`, `replaceRecentBlockhash: true`) before it is returned; a failing
simulation returns 422 with a plain reason and no transaction.

**Jupiter output is untrusted** (`swap-tx.ts`, `swap-allowlist.ts`, `buy-tx.ts`; review B1, M2). In order, before
anything is returned:
1. Amounts: input mint wSOL, output mint the token, ExactIn, `inAmount` = capped lamports, slippage ≤ 300 bps,
   `outAmount` > 0, `otherAmountThreshold` ≤ `outAmount` and `otherAmountThreshold × 10000 ≥ outAmount × (10000 −
   300)`; no tip instruction; no signer but the taker; `computeBudgetInstructions` only ComputeBudget.
2. Program / instruction allowlist (fail closed): `swapInstruction` must be the Jupiter aggregator
   `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4` (the only router `/build` returns raw instructions for). Setup,
   cleanup and other instructions may only be: System `TransferSol` taker → the taker's wSOL ATA, at most the capped
   lamports in total; Associated Token `CreateIdempotent` with payer = owner = taker, mint ∈ {wSOL, token}, token
   program ∈ {Token, Token-2022} and the derived ATA address; Token / Token-2022 `SyncNative` on the taker's wSOL ATA;
   `CloseAccount` of the taker's wSOL ATA with destination = owner = taker. Approve, SetAuthority, Transfer and any
   other program are refused. The wrapped-SOL sum covers setup, cleanup and other instructions (review n3).
3. Lookup tables are read on-chain through Helius (`getMultipleAccounts`, jsonParsed): owned by
   `AddressLookupTab1e1111111111111111111111111`, not deactivated, and Jupiter's list must be a prefix of the
   on-chain list (tables only grow). The transaction is compiled with the on-chain lists, never Jupiter's map.
4. Swap accounts (review B1-r): the taker signs the swap instruction, so it is the transfer authority of every
   token account the taker owns. All writable non-signer accounts of `swapInstruction` are read (`getMultipleAccounts`,
   base64); any account owned by Token or Token-2022 whose owner field (bytes 32..64) is the taker must be the
   taker's wSOL ATA or the output ATA (Token or Token-2022), else the build is refused before simulation. This stops
   a route from moving another holding (e.g. USDC). Accounts that do not exist yet are created in setup and hold
   nothing of the taker's.
5. Balance delta: the taker's system account, the taker's wSOL ATA and the output-token ATAs (Token and Token-2022)
   are read before (`getMultipleAccounts`, base64), and the simulation returns their post state (`accounts: {
   addresses, encoding: "base64" }`). The system account and the wSOL ATA count as one SOL pot, so spending
   pre-existing wSOL beyond the cap is caught even when `CloseAccount` refunds the rest to the system account. The
   build is refused unless (system + wSOL lamports before) − (after) ≤ capped lamports + rent of a newly created
   output ATA + 5,000 (base fee) + 1,400,000 (priority fee at our 1,000,000 µlamports/CU cap and the max CU limit),
   and tokens received ≥ `otherAmountThreshold`. The rent term (review n5) comes from the simulated size of the new
   output ATA: `(len + 128) × 3,480 × 2` lamports, the rent-exempt minimum at the current fixed rent rate, so a
   Token-2022 ATA with extensions (170+ bytes) is covered, not only 165 bytes. The wSOL ATA's rent is inside the pot,
   so it needs no allowance.
Jupiter's HTTP error text is never shown; it maps to a fixed set of messages (review m7).

**Blink details.** Headers on every Actions response (errors included, including the global `/api` 429): CORS `*`,
methods `GET,POST,OPTIONS` (no PUT; nothing here uses it),
`X-Action-Version: 2.4`, `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`. `actions.json` maps `/t/*` to
`/api/actions/size/*` and `/api/actions/**` to itself; with `PUBLIC_BASE_URL=https://rugactuary.com` every href and
the icon are absolute on that domain (e.g. `https://rugactuary.com/api/actions/size/<mint>?budget=25`). The icon is
a static `/blink-icon.png` until `/og/t/:mint.png` ships. Only the `budget` query key is read; others are ignored.
The POST body is capped at 4 KB (streamed byte count). Copy keeps the honesty rules: "Rug Actuary estimate, not financial advice", "7-day head not yet validated out
of sample" when the loss head is 168 h, EL always next to "if it dies", attribution to CoinGecko / GeckoTerminal, buttons say "(capped)".
In dev, Vite's CORS middleware is off (`server.cors: false`) so the Worker answers preflights exactly as in
production (Vite's default CORS answers OPTIONS itself and only for localhost origins).

**Fixtures.** `MODE=fixtures` reads the synthetic token pack (`fixtures/web/token-pack.json`) through the same
`buyQuoteFor` path, labelled "fixtures" in the title and "Synthetic fixture data" in the description, so the Blink
GET and the page's panel render offline; POST returns 422 "fixtures: no transaction …". The RPC proxy returns 503
in fixtures mode.

**`/api/rpc`** (review M1). Only what the browser flow calls: `simulateTransaction`, `sendTransaction`,
`getSignatureStatuses`. The server's own build-time reads (lookup tables, balances, chain tip) go to Helius
directly and are not proxied. Per-method params: transactions are base64, ≤ 1,232 bytes decoded, v0, and must carry
a parseable `RA1|buy|…` Memo; config keys are allowlisted (`encoding` must be base64, `skipPreflight` cannot be
true, simulation cannot request accounts); `getSignatureStatuses` takes at most 4 signatures. Requests must come
from the app: `Sec-Fetch-Site: same-origin` or the `X-RA-Client: web` header the app's RPC client sends (a custom
header forces a CORS preflight that this route never answers), plus the Origin check. Single requests only; body ≤
64 KB counted while streaming; upstream failures replaced by a generic JSON-RPC error, so the Helius URL and key
never reach a response or a log.

**SOL price for the conversion** (review n1). After the Jupiter / CoinGecko check passes, the capped USD amount is
converted to lamports at the higher of the two prices, so the lamports are worth at most the cap at either price.

**Rate limits and kill switch.** Workers Rate Limiting bindings, per IP and per Cloudflare location: `BUY_LIMITER`
10/min for the Blink POST and `/api/buy/build` (Jupiter's free key is about 1 RPS; `/build` results are cached 15 s
per mint/amount/taker), `RPC_LIMITER` 60/min. They fail closed: a limiter error, or a missing binding outside
fixtures, refuses the request (review m3). On top, a global per-UTC-day counter in D1 (`web_daily_usage`, one UPSERT
per request; D1 is the only store the web Worker already binds, so no Durable Object or KV was added) stops RPC
relays at 20,000/day and builds at 2,000/day (503 until the next UTC day). D1 missing or failing also refuses.
Successful builds are checked before any upstream call but counted only after a build has passed simulation
(review n2), so failing requests do not burn the day's success budget. Every attempt that gets past the quote,
fixtures and success-cap checks is counted as `build_attempt` *before* the Jupiter call (follow-up p1), capped at
10,000/day (503 `daily_cap`), so a flood of builds that fail simulation is still bounded globally, on top of the
per-minute limiter.

A per-client sub-cap of 50 successful builds per UTC day (429 `daily_cap_client`) uses the key
`build_ip:<first 16 hex of HMAC-SHA256(IP_HASH_SECRET, "day|ip")>` (follow-up p2). The key makes the stored value
irreversible: an unkeyed hash of an IPv4 address can be brute-forced over the 2^32 address space. No raw IP is
stored or logged, the value changes daily, and rows older than 7 days are deleted. `IP_HASH_SECRET` is a Worker
secret of at least 32 characters, set by a human: `openssl rand -hex 32 | npx wrangler secret put IP_HASH_SECRET
--name rug-actuary-web`. If it is missing or too short, the per-client sub-cap is switched off (a structured
`buy.ip_subcap_disabled` warning is logged, without the IP) and only the global caps (`build_attempt`, `build`,
the per-minute limiter) apply. Builds are never refused for lack of the secret, and an unkeyed hash is never
stored as a fallback. Rotating the secret resets every client's count for the day, which is acceptable.

To stop everything at once, lower `DAILY_CAPS` in `worker/guards.ts` or set today's row high with
`wrangler d1 execute`.


**Wallet.** `@solana/kit-plugin-wallet` (`walletWithoutSigner`, Wallet Standard discovery) + its React hooks and
`useAction` from `@solana/react`; no wallet-adapter. The panel builds on the server, decodes and checks the tx
(v0, fee payer = connected account, unsigned), simulates again through `/api/rpc`, shows the summary (S\*, amount,
EL, Tail, P, slippage bound, fee payer, memo, simulated CU) and only then offers "ape $X (capped)". It prefers
sign-only wallets (then sends through `/api/rpc` and polls `getSignatureStatuses`) and falls back to
sign-and-send wallets. `<CappedBuy mint=… />` lazy-loads the wallet stack (about 27 KB gz); the initial bundle is
unchanged. On `/t/:mint` it is mounted inside the sizing calculator, controlled by the page's budget, and only when
S\* > 0; the panel flags it if the server's cap differs from the S\* the page shows.

**CSP.** The panel talks only to `/api/buy/build` and `/api/rpc` (same origin), uses no inline styles or scripts and
shows wallet icons as `data:` URIs, so it runs under `connect-src 'self'` and the rest of `public/_headers`
(e2e `wallet-csp.spec.ts` with a mocked Wallet Standard wallet). The Actions endpoints are JSON and carry their own
CORS headers; the CSP applies only to HTML.

### Accepted residual risks (security re-review 3 Dec)

- **Daily caps are check-then-count, not atomic.** Concurrent requests can overshoot a daily cap by roughly the number
  in flight. The per-IP per-minute limiter (fails closed) bounds this; the caps are a kill switch, not an exact quota.
- **Only the token-account owner field is checked on swap accounts.** A writable token account where the taker is
  only delegate or close authority (tokens someone else delegated to the user's wallet) is not refused. This affects
  only third-party funds delegated to the user, and the wallet's own preview still shows the transaction.

## Consequences

- Live buys appear only once a trained model with LGD_p90 is active and the quote source provides it.
- A new model version with a different loss head changes the Blink's horizon wording automatically.
- Numbered 008: 006 is the token screen ADR on main.
