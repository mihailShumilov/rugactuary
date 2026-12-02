# Rug Actuary

Survivorship-free risk pricing for long-tail Solana tokens: the probability a token dies within 7 days, the price
of being wrong, and the most you should put in.

Entry for **Long Tail** (CoinGecko API × Superteam), Trading & Financial Markets track.

> Work in progress — scaffold stage (M0). The full README lands at M6.

## Quick start (offline, no keys)

```bash
pnpm i
pnpm demo        # http://localhost:5173 in MODE=fixtures
```

## Development

```bash
pnpm dev                 # web (Vite + Worker)
pnpm dev:engine          # engine Worker with --test-scheduled
pnpm lint && pnpm typecheck && pnpm test && pnpm test:workers
pnpm e2e                 # Playwright against `pnpm demo`
cd ml && uv run pytest   # offline ML
```

Environment variables are documented in `.env.example`. Local values go in `apps/<app>/.dev.vars` (gitignored).

## Layout

`apps/web` (SPA + Hono Worker) · `apps/engine` (cron, queues, Workflow, CoinGeckoGate DO) · `packages/core` (pure TS) ·
`packages/coingecko` · `packages/solana` · `packages/db` · `packages/config` · `ml/` (Python) · `tools/verifier`.

Spec: [`docs/BUILD_SPEC.md`](docs/BUILD_SPEC.md) · Protocol draft: [`docs/protocol.md`](docs/protocol.md)

Data provided by [CoinGecko](https://www.coingecko.com/en/api). On-chain data provided by GeckoTerminal.
Not financial advice.
