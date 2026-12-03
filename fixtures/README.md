# Fixture pack

A small, sanitized set of recorded API responses that lets `pnpm demo` run the whole web app offline,
in `MODE=fixtures`, with no keys.

## Contents

```
fixtures/
├─ manifest.json            # pack version, recorded_at, list of entries
├─ coingecko/
│  └─ <endpoint>/<cacheKey>.json   # one recorded response per request (body only)
├─ predictions/             # stored risk reports / predictions used by the demo screens
└─ batches/                 # example public batch JSONL + memo + tx metadata
```

Each `manifest.json` entry records: `endpoint` (fn name), `path`, `params` (no key), `cacheKey`
(same `sha256(method + path + sorted params)` as `packages/coingecko`), `fetched_at`, `status`.

## Web pack (`web/pack.json`)

Synthetic, deterministic data for the web API routes in `MODE=fixtures` (batches, public batch JSONL and
`.tx.json` manifests, skipped records, decision-point counts, a metrics snapshot and two `rates` models).
Batch files are built with `core` `buildBatch`, so proofs recompute offline. Nothing in it is a real forecast
and its transactions are not on-chain; the UI says so. Regenerate with `pnpm fixtures:web`; a unit test fails
when the committed pack differs from the generator (`apps/web/worker/data/fixture-gen.ts`).

## Rules

- No secrets: requests are recorded without the `x-cg-pro-api-key` header, and the recorder fails if
  any value that looks like a key or an RPC URL with `api-key=` ends up in a file.
- No PII: wallet addresses only from public pools used in the demo.
- Small: target < 2 MB total. Only the tokens shown in the demo and README.
- ToS: fixtures exist to make the repo runnable for judges; they are not a data dump.

## Recording

```bash
pnpm fixtures:record            # uses packages/coingecko (category "probe"), needs COINGECKO_API_KEY in your shell
pnpm fixtures:record --dry-run  # prints the plan and credit estimate, no calls
```

The recorder reads its target list from `fixtures/scripts/targets.json`.
