# Dialect Actions registry: application draft

Status: **not submitted yet.** The owner submits at https://dial.to/register after the checks below pass. Until the
registry approves the domain, links do not unfurl on X. dial.to is paused by its owner (see below), so the Blink is
demonstrated on our first-party preview page `https://rugactuary.com/blink/<mint>` (`/blink` takes a mint). It is a
plain Actions client: it fetches `GET /api/actions/size/<mint>`, parses it with the Actions spec schema, draws the
icon, title, description, buttons and inputs, and on a button posts `{ account }` to the returned href; the wallet
signs. It shows the raw `solana-action:` URL, which any Blink client accepts. Say plainly in the README, the video
and the submission that this is our own rendering, not a third-party client.

## Pre-submit checks (owner)

- [x] Production domain live (`https://rugactuary.com`, `PUBLIC_BASE_URL=https://rugactuary.com`).
- [x] `curl -sI https://rugactuary.com/actions.json` returns the rules with `Access-Control-Allow-Origin: *`,
      `X-Action-Version: 2.4` and `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`.
- [ ] `https://rugactuary.com/blink/<mint>` renders for a live in-scope token (and, once dial.to is back,
      `https://dial.to/?action=solana-action:https://rugactuary.com/api/actions/size/<mint>`): title, icon,
      description with P(dead at hour N), the max size, the expected loss and "in a bad death (90th pct) you lose".
- [ ] Buy buttons: only once a trained model with a loss tail table is active. With the base-rate model (M0) the
      action shows the probability, `disabled: true` and "sizing available with the first trained model"; no buy is
      offered without a size cap. Decide whether to submit now (informational Blink) or after the first trained
      model makes buys available.
- [ ] With a trained model: a buy builds and simulates from `/blink/<mint>` (wallet prompt) with a small amount
      ($1 to $10) from a test wallet (mainnet, the owner's own funds; the server never signs).
- [x] Icon: per-token square share card `/og/t/:mint.square.png` (1080×1080, shipped 4 Dec); the wide card
      `/og/t/:mint.png` is the page's `og:image`. Checked 4 Dec: the action GET returns it with the Actions headers.
- [ ] dial.to render: **blocked.** On 4 Dec (08:10 and 08:23 UTC) dial.to answered Vercel `503 DEPLOYMENT_PAUSED`
      ("This deployment is paused by the owner"), not a transient error. The README, video script and submission must
      not promise a dial.to demo until it is back. Owner decision: the demo uses the first-party preview
      `/blink/<mint>` (shipped; e2e in `apps/web/e2e/blink-page.spec.ts` and `blink-csp.spec.ts`, fixtures mode).

## Form answers

**Action / project name:** Rug Actuary

**Website:** https://rugactuary.com

**Action URL(s):**
- `https://rugactuary.com/actions.json`
- `https://rugactuary.com/api/actions/size/{mint}` (one action per token; `/t/{mint}` pages map to it)

**Category:** DeFi / trading tools

**Short description (160 characters or fewer):**
Prices the risk of long-tail Solana tokens and caps your buy at the size your max loss allows, with the loss in a bad death shown.

**Long description:**
Rug Actuary estimates the probability that a long-tail Solana pool is in a soft-dead state (price or liquidity
collapse, or inactivity) at the end of a stated horizon. This is a Rug Actuary estimate, not financial advice. For a
"max I can lose if it dies" you choose ($10, $25, $50 or a custom amount from $1 to $1,000), the action shows the
largest position that keeps the loss within that limit, with the expected loss and the loss in a bad death (90th
percentile) side by side. With the max loss alone, the probability does not change the size; it shows in the
expected loss. The buy button builds an unsigned Jupiter swap from SOL, capped at that size, with an SPL Memo that
records the estimate and the cap. The server never signs a user transaction and never builds a buy above the cap;
when no cap can be computed (out of scope, no estimate fresher than 6 hours, a base-rate model without a loss
table, or a very high death probability) the action is disabled and says why. Forecasts are committed on Solana
before their outcomes are known, so the track record is verifiable. Data provided by CoinGecko; on-chain data
provided by GeckoTerminal.

**What does the transaction do?**
One v0 transaction, fee payer = the user: compute budget, Jupiter route instructions (wSOL to the token, ExactIn,
slippage bound 3%), and an SPL Memo `RA1|buy|<mint>|p=<p>|cap=<max size USD>|b=<latest commit batch>`. Before it is
returned the server checks an instruction allowlist, reads the lookup tables on-chain, checks the simulated balance
delta against the cap, the slippage floor, the SOL price against CoinGecko, the age of the estimate and the live
price drift, then simulates it.

**Does the action custody funds or sign on behalf of users?** No.

**Open source / verification:** repository link (public at submission), forecast verifier CLI (`pnpm verify`).

**Contact:** project X account (owner fills in).

## Notes for reviewers

- Headers: `X-Action-Version: 2.4`, `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, Actions CORS on
  every response including errors.
- Errors use `ActionError` (`{ "message": ... }`) with 4xx or 5xx.
- Rate limits: 10 transaction builds per minute per IP, plus daily global and per-client caps (ADR 008).
- Query parameters: `budget` is the max loss T (name kept for old links), optional `avg_loss` is B.
