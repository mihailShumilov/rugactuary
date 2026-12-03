# Dialect Actions registry — application draft

Status: draft, not submitted. The human submits at https://dial.to/register after the production domain is live
and the checks below pass.

## Pre-submit checks (human)

- [x] Production domain live (rugactuary.com, `PUBLIC_BASE_URL=https://rugactuary.com`); check that `https://rugactuary.com/actions.json` returns the rules with
      `Access-Control-Allow-Origin: *`.
- [ ] `https://dial.to/?action=solana-action:https://rugactuary.com/api/actions/size/<mint>` renders for a live in-scope
      token: title, icon, description with P, max size, expected loss and "if it dies".
- [ ] A buy button builds and simulates in the dial.to wallet prompt with a small budget ($1–$10) from a test
      wallet (mainnet, the user's own funds; the server never signs).
- [ ] With the M0 model the action shows `disabled` + "sizing available with the first trained model". Decide
      whether to submit now (informational blink) or after the first trained model makes buys available.
- [ ] Icon: replace `/blink-icon.png` with `/og/t/:mint.png` if the OG route has shipped.

## Form answers

**Action / project name:** Rug Actuary

**Website:** https://rugactuary.com

**Action URL(s):**
- `https://rugactuary.com/actions.json`
- `https://rugactuary.com/api/actions/size/{mint}` (one action per token; `/t/{mint}` pages map to it)

**Category:** DeFi / trading tools

**Short description (≤ 160 chars):**
Prices the risk of long-tail Solana tokens and caps your buy: max size for your risk budget, expected loss and
the loss if it dies.

**Long description:**
Rug Actuary estimates the probability that a long-tail Solana token is dead within the model's loss horizon (72 hours today; a Rug Actuary estimate,
not financial advice) and turns it into a position cap: for a risk budget you choose ($10, $25, $50 or custom),
it shows the largest position whose expected loss fits that budget, plus the loss if the token dies. The buy
button builds an unsigned Jupiter swap from SOL that is capped at that size and carries an on-chain memo with the
estimate and the cap. The server never signs a user transaction and never builds a buy above the cap; when no cap
can be computed (out-of-scope token, no current estimate, or a very high death probability) the action is
disabled and says why. Every forecast is committed on Solana before its outcome is known, so the track record is
verifiable. Data provided by CoinGecko; on-chain data provided by GeckoTerminal.

**What does the transaction do?**
One v0 transaction, fee payer = the user: compute budget, Jupiter route instructions (wSOL → token, slippage bound
3%), and an SPL Memo `RA1|buy|<mint>|p=<p>|cap=<max size USD>|b=<latest commit batch>`. Simulated server-side
before it is returned.

**Does the action custody funds or sign on behalf of users?** No.

**Open source / verification:** repository link (public at submission), commit-and-verify CLI (`pnpm verify`).

**Contact:** project X account (human fills in).

## Notes for reviewers

- Headers: `X-Action-Version: 2.4`, `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, Actions CORS on
  every response including errors.
- Errors use `ActionError` (`{ "message": … }`) with 4xx/5xx.
- Rate limits: 10 transaction builds per minute per IP.
