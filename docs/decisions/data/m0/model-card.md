# Model card — M0 (frozen baseline A)

This file renders the `card` object inside `model.json`; that object is covered by `model_hash`.

- model_hash: `8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f`
- kind: rates (base rate per head × DEX × offset bucket; protocol P1 §5–§6), feature version F1, label version L1
- 24 h head: M0 pilot, last wave used 2026-12-02T19:16:17.118Z (1 of 9 captured waves; prediction times 2026-12-02T19:16:10.000Z to 2026-12-02T19:16:15.000Z, so the rows are strongly correlated); labelled at 2026-12-03T20:08:32.547Z
- 72 h head: **placeholder: 24 h table** (not an estimate of the 72 h rate; expected to be too low)
- 168 h head: **placeholder: 24 h table** (not an estimate of the 7-day rate; expected to be too low)
- Cells with n < 30 fall back (head × DEX, then head). Head cells with n < 30: none
- LGD default 0.243698 (32 dead pilot rows); survivor loss default 0 (4 alive rows)

## Exclusions

| source:status:reason | rows |
|---|---|


## 24 h cells

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
| `24` | 36 | 36 | 32 | used |
| `24\|meteora-damm-v2` | 5 | 5 | 5 | falls back |
| `24\|meteora-damm-v2\|1` | 1 | 1 | 1 | falls back |
| `24\|meteora-damm-v2\|6` | 4 | 4 | 4 | falls back |
| `24\|pumpswap` | 31 | 31 | 27 | used |
| `24\|pumpswap\|1` | 19 | 19 | 18 | falls back |
| `24\|pumpswap\|6` | 8 | 8 | 8 | falls back |
| `24\|pumpswap\|72` | 4 | 4 | 1 | falls back |

## 72 h cells (copy of 24 h)

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
| `72` | 36 | 36 | 32 | used |
| `72\|meteora-damm-v2` | 5 | 5 | 5 | falls back |
| `72\|meteora-damm-v2\|1` | 1 | 1 | 1 | falls back |
| `72\|meteora-damm-v2\|6` | 4 | 4 | 4 | falls back |
| `72\|pumpswap` | 31 | 31 | 27 | used |
| `72\|pumpswap\|1` | 19 | 19 | 18 | falls back |
| `72\|pumpswap\|6` | 8 | 8 | 8 | falls back |
| `72\|pumpswap\|72` | 4 | 4 | 1 | falls back |

## 168 h cells (copy of 24 h)

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
| `168` | 36 | 36 | 32 | used |
| `168\|meteora-damm-v2` | 5 | 5 | 5 | falls back |
| `168\|meteora-damm-v2\|1` | 1 | 1 | 1 | falls back |
| `168\|meteora-damm-v2\|6` | 4 | 4 | 4 | falls back |
| `168\|pumpswap` | 31 | 31 | 27 | used |
| `168\|pumpswap\|1` | 19 | 19 | 18 | falls back |
| `168\|pumpswap\|6` | 8 | 8 | 8 | falls back |
| `168\|pumpswap\|72` | 4 | 4 | 1 | falls back |

## Descriptive only: megafilter 72 h estimate (not used for any rate)

Estimated at 2026-12-02T21:10:36.000Z. Not used for any rate (protocol §5): the population has no reserve filter
and is dominated by pools far below the $25,000 scope. `trades_6h` is a lower bound (early-stop paging).
Deviations: no reserve scope filter (reserve at t0 not observable); label conditions 1 (price) and 3 (inactivity) only; one OHLCV attempt at estimation time; quotes wSOL/USDC only (no rwa_stock pass); rows whose trades could not be fetched are excluded and counted.

```json
{
 "scheme": "per creation hour k in [73, 155] and DEX: megafilter page 1 (20 pools, youngest first), first `slice` pools kept; offsets with age >= 72 + o h; seeded shuffle",
 "hours": [
  73,
  155
 ],
 "dexes": [
  "pumpswap",
  "meteora-damm-v2"
 ],
 "slice": 5,
 "offsets": [
  1,
  6,
  24,
  72
 ],
 "seed": 72,
 "min_trades_6h": 20,
 "max_pages_per_fetch": 10,
 "first_fetch_pages": 2
}
```

| cell | rows | pools | deaths |
|---|---|---|---|
| `72` | 1503 | 772 | 1475 |
| `72\|meteora-damm-v2` | 702 | 367 | 700 |
| `72\|meteora-damm-v2\|1` | 364 | 364 | 363 |
| `72\|meteora-damm-v2\|6` | 338 | 338 | 337 |
| `72\|pumpswap` | 801 | 405 | 775 |
| `72\|pumpswap\|1` | 405 | 405 | 396 |
| `72\|pumpswap\|24` | 16 | 16 | 7 |
| `72\|pumpswap\|6` | 380 | 380 | 372 |

| source:status:reason | rows |
|---|---|
| 72h_megafilter:excluded:activity | 781 |
| 72h_megafilter:pool:quote | 11 |

## Provenance

Scripts: `tools/probe/scripts/m0-pilot.ts`, `tools/probe/scripts/m0-72h.ts`, `tools/probe/scripts/m0-export.ts`.

| data file | sha256 |
|---|---|
| `docs/decisions/data/m0-pilot-cohort.json` | `fa38eccf289d733a9fbfb48d4b607f6878c7ac9d26c7d41c1201c5d63bb3a1fe` |
| `docs/decisions/data/m0-pilot-obs-24h.json` | `77a9307fe2ebbfea4250d0c8a4e0865a8c9d0406c07dcf2f83c33176d23bee5a` |
| `docs/decisions/data/m0-pilot-labels-24h.json` | `6e27aa23501288dcaa065ea7eb9d298a132bc9c1b4944b6e02b352a73c9978a4` |
| `docs/decisions/data/m0-72h-labels.json` | `c027364654c5cbea99d41f1e74901c18eded0efb5504b270c268e33d0f8225b7` |
