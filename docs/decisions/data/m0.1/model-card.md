# Model card — M0.1 (frozen baseline A)

This file renders the `card` object inside `model.json`; that object is covered by `model_hash`.

- model_hash: `3df0c0342c7e55c71ddf92ad957316278951b4affc08345bbef6b4dd1aa86124`
- kind: rates (base rate per head × DEX × offset bucket; protocol P1 §5–§6), feature version F1, label version L1
- 24 h head: M0 pilot, last wave used 2026-12-03T13:15:14.000Z (9 of 9 captured waves; prediction times 2026-12-02T19:16:10.000Z to 2026-12-03T13:15:13.000Z, so the rows are strongly correlated); labelled at {"m0_rows":{"n":36,"at":"2026-12-03T20:08:32.547Z"},"new_rows":{"n":218,"at":"2026-12-07T05:52:16.801Z"}}
- 72 h head: pilot 72 h labels, labelled at 2026-12-07T05:50:10.523Z
- 168 h head: **placeholder: 72 h table** (not an estimate of the 7-day rate; expected to be too low)
- Cells with n < 30 fall back (head × DEX, then head). Head cells with n < 30: none
- LGD default 0.243698; survivor loss default 0 (copied verbatim from 8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f; protocol §5 "Nothing else changes")

## M0.1 deviation and notes

```json
{
 "due_at": "2026-12-06T16:00:00Z",
 "built_at": "2026-12-07",
 "replaces": "8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f",
 "deviation": "M0.1 deviation (late commit). Protocol §5 pre-specified M0.1 for 2026-12-06 16:00 UTC. It was not built or committed then (operator oversight); M0 (8d82a067…) stayed active until M0.1's RA1|model memo confirmed. M0.1 was built on 2026-12-07 from inputs that depend only on windows closed before the cutoff: the pilot cohort (unchanged), the 24 h and 72 h end-of-window reserve observations written by the engine cron within [e, e+2h] of each row (latest 2026-12-06 13:00 UTC), and OHLCV fetched on 2026-12-07 with before_timestamp = e (one attempt per row; 24 h rows 65–83 h after e, 72 h rows 17–35 h after e, later than an on-time build would have fetched them; later GeckoTerminal revisions of those candles cannot be excluded). M0's 36 24 h labels are used as labelled on 2026-12-03; a relabel of those 36 on 2026-12-07 agreed 36/36 on status and was discarded (its output file was not retained). LGD and survivor loss are M0's, unchanged. Records committed between 2026-12-06 16:00 UTC and the M0.1 memo carry M0's hash, remain attributed to M0 and are not rescored with M0.1; the report states their number. M0.1 is a rates model and is excluded from the confirmatory test (§7), so the delay does not affect it.",
 "label_timing": {
  "h24": {
   "m0_rows": {
    "n": 36,
    "labelled_at": "2026-12-03T20:08:32.547Z"
   },
   "new_rows": {
    "n": 218,
    "labelled_at": "2026-12-07T05:52:16.801Z"
   }
  },
  "h72": {
   "n": 254,
   "labelled_at": "2026-12-07"
  }
 },
 "merge_rule": "24 h labels = M0's 36 rows verbatim + the 218 other pilot rows from the 2026-12-07 run (keyed by pool and offset_h).",
 "notes": [
  "Cells with rate 1.000 (24|meteora-damm-v2, 72|meteora-damm-v2, 72|meteora-damm-v2|6) are applied as 0.999 after clipping. The meteora pilot cohort is a single mechanism: 43 of its 47 inactivity deaths had zero volume while reserves stayed roughly flat.",
  "Small cells fall back to pumpswap (0.913 at 72 h) although they disagree with it: pumpswap|24 (n=20, 13 dead at 72 h) and pumpswap|72 (n=10, 4 dead). Older pools are likely over-predicted.",
  "Known limitation (not changed here, same as M0): LGD is price-based; pumpswap inactivity deaths with drained reserves (median reserve_end/ref 0.0) count as about 0.06 loss although the realisable loss is close to total."
 ]
}
```


## Exclusions

| source:status:reason | rows |
|---|---|
| none (no unresolvable or other excluded rows) | 0 |

## 24 h cells

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
| `24` | 254 | 223 | 226 | used |
| `24\|meteora-damm-v2` | 48 | 39 | 48 | used |
| `24\|meteora-damm-v2\|1` | 10 | 10 | 10 | falls back |
| `24\|meteora-damm-v2\|6` | 38 | 38 | 38 | used |
| `24\|pumpswap` | 206 | 184 | 178 | used |
| `24\|pumpswap\|1` | 113 | 113 | 110 | used |
| `24\|pumpswap\|24` | 20 | 20 | 7 | falls back |
| `24\|pumpswap\|6` | 63 | 63 | 59 | used |
| `24\|pumpswap\|72` | 10 | 10 | 2 | falls back |

## 72 h cells

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
| `72` | 254 | 223 | 236 | used |
| `72\|meteora-damm-v2` | 48 | 39 | 48 | used |
| `72\|meteora-damm-v2\|1` | 10 | 10 | 10 | falls back |
| `72\|meteora-damm-v2\|6` | 38 | 38 | 38 | used |
| `72\|pumpswap` | 206 | 184 | 188 | used |
| `72\|pumpswap\|1` | 113 | 113 | 111 | used |
| `72\|pumpswap\|24` | 20 | 20 | 13 | falls back |
| `72\|pumpswap\|6` | 63 | 63 | 60 | used |
| `72\|pumpswap\|72` | 10 | 10 | 4 | falls back |

## 168 h cells (copy of 72 h)

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
| `168` | 254 | 223 | 236 | used |
| `168\|meteora-damm-v2` | 48 | 39 | 48 | used |
| `168\|meteora-damm-v2\|1` | 10 | 10 | 10 | falls back |
| `168\|meteora-damm-v2\|6` | 38 | 38 | 38 | used |
| `168\|pumpswap` | 206 | 184 | 188 | used |
| `168\|pumpswap\|1` | 113 | 113 | 111 | used |
| `168\|pumpswap\|24` | 20 | 20 | 13 | falls back |
| `168\|pumpswap\|6` | 63 | 63 | 60 | used |
| `168\|pumpswap\|72` | 10 | 10 | 4 | falls back |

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
| `docs/decisions/data/m0.1-pilot-obs-24h.json` | `593ed5cceb79b8c8f487023d07f62f6e80d0ba8e60e86f07ccc910438002502f` |
| `docs/decisions/data/m0.1-pilot-labels-24h.json` | `3178fd92aec33daba8bda9c6c80527e386b677f874227e531acbf5132ebd24f5` |
| `docs/decisions/data/m0-pilot-obs-72h.json` | `07848f97c9a0ad8c8314d5477a62eedadc964b21fc1b286595e087c109bfe634` |
| `docs/decisions/data/m0-pilot-labels-72h.json` | `485ff8bdcd79d194c1e7c3166c934ad47e0b6795b9aed99b42229bf43781480d` |
| `docs/decisions/data/m0-72h-labels.json` | `c027364654c5cbea99d41f1e74901c18eded0efb5504b270c268e33d0f8225b7` |
| `docs/decisions/data/m0/model.json` | `4938c32b7498bb5d0096ec6ff0a8d043aa37098afdf916f5b2869619a1eab0ce` |
| `docs/decisions/data/m0.1-deviation.json` | `bf06a14c15f55bd557212f81cf3d9994081e3e2cc49a3487c52ddf8c68fae317` |
