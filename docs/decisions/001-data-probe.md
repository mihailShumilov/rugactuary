# ADR 001 — Day-1 data go/no-go probe (Milestone M1)

Date: 2026-12-02. Scout: data probe. Network `solana`. All calls via `packages/coingecko` (category `probe`); the key is never printed. Scripts: `tools/probe/scripts/m1-*.ts|py`. Derived data only is committed under `docs/decisions/data/` (no raw API bodies).

## Summary

| # | Item | Verdict |
|---|---|---|
| 1 | DEX ids | **GO**: `pumpswap`, `meteora-damm-v2` |
| 2 | Megafilter backfill reachability | **ADJUST**: enumeration works technically (no page cap reached) but returns survivors only |
| 3 | Survivorship | **NO-GO for backfill**: drained pools disappear from megafilter after ~7 d |
| 4 | trades/range lookback | **GO with changes**: lookback works, fields present, but 10-30+ pages per pool per 72 h; time params must be unix or `YYYY-MM-DD` |
| 5 | OHLCV on dead pools | **ADJUST**: `include_empty_intervals` fills inner gaps only; no trailing candles after the last trade |
| 6 | Reserve reconstruction | **NO-GO** (median abs error 83% vs < 15% target) |
| 7 | liquidityEvents coverage | **ADJUST**: sparse on PumpSwap (no initial `add`), present on DAMM v2 |
| 8 | Credits per backfilled pool | **NO-GO**: about 25-40 credits per pool measured, 5k pools = 125-200k vs 45k |

**Overall: PLAN B** (forward-first). Details and spec edits below.

## 1. DEX ids

Method: read saved `dexesList` (`GET /onchain/networks/solana/dexes`, 40 dexes, one page).

| Our name | id | Display name |
|---|---|---|
| PumpSwap | `pumpswap` | PumpSwap |
| Meteora DAMM v2 | `meteora-damm-v2` | Meteora DAMM V2 |

Context (not in scope): `pump-fun` (bonding curve), `meteora` (DLMM), `meteora-dlmm-pro`, `meteora-dbc`, `raydium`, `raydium-launchlab`, `letsbonk-fun`, `bags-fm`, `moonshot`, `boop-fun`, `moonit`.
Verdict: **GO**. Spec §6.2 `dexesList` row: drop the `[VERIFY]` and put the real ids.

## 2. Megafilter backfill reachability

Method: `megafilterPools {dexes, sort=pool_created_at_desc, pool_created_hour_min=720, pool_created_hour_max=1440, include=base_token,quote_token, page=1..N}`, crawled to the end for both DEXes (script `m1-crawl-window.ts`). Also `sort=reserve_in_usd_asc`, and `reserve_in_usd_max=1`.

| Fact | Result |
|---|---|
| Page size | 20 |
| Page cap | None hit. PumpSwap window 720-1440 h ended naturally at page 150 (page 150 had 4 rows, so the list ended; page 200 returns HTTP 200 with an empty list). Pages 10/50/100/125 return full pages. `page=0` is rejected by our Zod schema (min 1). |
| Window 30-60 d, PumpSwap | 2,984 pools (2,982 unique ids), 2026-10-03 to 2026-11-02, ~100/day (range 43-131) |
| Window 30-60 d, DAMM v2 | 843 pools, ~28/day (range 12-69) |
| Dead pools in the 30-60 d window | Yes, some. PumpSwap: 160 with reserve < $100, min $0.0019; 1,772 of 2,984 (59%) have 0 txs in 24 h. DAMM v2: 482 with reserve < $100, 422 with 0 txs/24 h. |
| `reserve_in_usd_asc` / `reserve_in_usd_max=1` | work and return near-zero reserve pools, in old and in recent windows |
| Pool reserve now, PumpSwap 30-60 d | p10 $1.3k, p50 $1.8k, p90 $4.9k; >= $1k: 2,754; >= $5k: 285; >= $10k: 132 (4.3/day); >= $50k: 21 |
| Pool reserve now, DAMM v2 30-60 d | median $30; >= $1k: 215; >= $10k: 34 |
| Quotes (PumpSwap 30-60 d) | wSOL 2,464 (83%), pump token 174, USDC 34, `3NZ9JM...` 33, tokenized stock `SPCXxc...` 22 |

Reachability is fine mechanically. The problem is what is in the index (item 3). Scope-filter-by-historical-reserve cannot be checked (only the current reserve is available), as expected.
Verdict: **ADJUST** (enumeration works; content is biased).

## 3. Survivorship

(a) Method: pools per 1-hour creation window at increasing age, all pages, `pool_created_hour_min=a, max=a+1` (script `m1-decay-curve.ts`). "lt1" = reserve < $1.

PumpSwap:

| age h | pools | reserve>=$1k | >=$10k | <$1 |
|---|---|---|---|---|
| 2 | 136 | 35 | 12 | 77 |
| 12 | 121 | 12 | 5 | 93 |
| 24 | 159 | 21 | 5 | 107 |
| 48 | 155 | 26 | 6 | 106 |
| 96 | 127 | 25 | 4 | 85 |
| 168 | 104 | 20 | 1 | 69 |
| **180** | **26** | 17 | 0 | 3 |
| 192 | 29 | 14 | 0 | 1 |
| 216 | 26 | 17 | 1 | 1 |
| 240 | 9 | 5 | 0 | 0 |
| 288 | 17 | 17 | 0 | 0 |
| 336 | 8 | 7 | 1 | 0 |
| 720 | 11 | 10 | 0 | 0 |
| 1080 | 3 | 3 | 0 | 0 |

DAMM v2: 109-185 pools/hour for ages 2-168 h, then 0-3/hour at 336+ h (336: 0, 720: 3, 1080: 0).

Reading: there is a cliff at **about 7 days (168 -> 180 h)**: pools per creation-hour fall from ~100-185 to ~25 and then ~10. What disappears is almost exactly the "reserve < $1" class (69 -> 3). Pools that still hold liquidity (>= $1k) stay (20 -> 17 -> 14 -> 17). So after ~7 days the megafilter index keeps only pools with non-trivial remaining liquidity, i.e. it drops the drained/rugged ones. Rates: PumpSwap ~3,200 created/day in the last 6 h (804 in 6 h) vs ~100/day in the 30-60 d window (3%); DAMM v2 751 in 6 h (~3,000/day) vs 28/day (1%).
Caveat: the megafilter is not guaranteed to be a complete list even for fresh pools; the 3 Dec forward comparison is still needed to measure the loss exactly. But the old-window set is clearly a survivor set, and L1 death includes "liquidity collapse", which is the class that vanishes.

(b) Baseline snapshot saved: `docs/decisions/data/001-recent-window-pools.json` (captured 2026-12-02T15:43Z; PumpSwap 497, DAMM v2 461 pools created 09:40-13:40Z; columns pool, created_at, reserve at capture, quote prefix). Re-query with a wide `pool_created_hour_min/max`, filter by `created_at` locally, diff ids. Expected: vanishing starts at 7 days (about 9 Dec). Also run `poolsMulti`/`pool` on missing ids to see whether pruned pools are still fetchable by address (needed to know if labels can be resolved for them; NOT yet tested, nothing pruned is known to us today).
Verdict: **NO-GO for backfill**; adopt Plan B.

## 4. trades/range lookback

Method: 10 PumpSwap pools created 2026-10-16..21 (~42-47 d old), varied activity; `poolTradesRange {address, from=unix(created_at), to=from+72h, include_anomalous=true, per_page=300, cursor...}` (script `m1-trades-lookback.ts`).

| Fact | Result |
|---|---|
| Lookback beyond 30 d from now | Works. `from` 45 d ago returns trades; first trade at created+0 s on fully paged pools. |
| Window limit | `to - from` = 30 d OK; 31 d and 40 d -> HTTP 400. `from > to` -> 400. |
| **Time format** | `from`/`to` as ISO with time (`2026-10-18T18:34:13Z`, also `.000Z`, `YYYY-MM-DD HH:MM:SS`) -> **HTTP 400**. Unix seconds work. `YYYY-MM-DD` works. **Use unix seconds.** |
| Order and paging | newest first; `meta.next_cursor` (no `links`, no total); paging walks backward in time. 300/page. |
| Fields (15) | `block_number, block_timestamp, tx_hash, tx_from_address, kind (buy/sell), from_token_address, to_token_address, from_token_amount, to_token_amount, price_from_in_usd, price_to_in_usd, price_from_in_currency_token, price_to_in_currency_token, volume_in_usd, is_anomalous`. `tx_from_address` and `volume_in_usd` present on 100% of 3,600+ rows sampled per pool. `is_anomalous` present; true share 0-62% depending on the pool (e.g. 2,172 of 3,600 on one pool). |
| Pages for [created, +72 h] | EcJbnq: 6 pages (1,752 trades); 2p3NgP: **32 pages** (9,376 trades); the other 8 pools exceeded my 12-page cap (>= 3,600 trades each). Pools that look dead today (0 tx/24 h) had thousands of trades in their first 72 h. |

Spec assumption "trades/range 1-3 pages" is wrong by about 10x for pump-style pools. Credits were 1 per page (HTTP 200).
Verdict: **GO** on data availability (fields and lookback), **ADJUST** on cost (see 8) and on the time format.

## 5. poolOhlcv for dead pools

Method: 3 dead PumpSwap pools; `poolOhlcv {timeframe=hour, aggregate=1, before_timestamp=created+10d, limit=1000, currency=usd, include_empty_intervals=false|true}` (script `m1-ohlcv-dead.ts`).

| Pool | trades side | without empty | with empty | missing hours inside (without) |
|---|---|---|---|---|
| 28vtpT (drained, $0.002) | last candle created+80 h | 63 candles | 82 | 19 |
| BggssD (drained) | last candle created+77 h | 2 | 78 | 76 |
| J7Ff5B (0 tx now) | last candle created+175 h | 7 | 176 | 169 |

- Gaps: yes, large without the flag. `include_empty_intervals=true` fills every hour between the first and last candle (zero-volume candles, 0 gaps remaining).
- It does **not** extend past the last trade: with `before_timestamp = created+10d` the series ends at the last traded hour (77-175 h), not at 240 h. The resolver must forward-fill from the last close to the window end itself (and treat "no candle at the end" as inactivity, not as missing data).
- One call covers `[created, created+10d]` (<= 240 candles). First candle is the hour bucket containing creation (up to -0.5 h from `created_at`).
- Response: `data.attributes.ohlcv_list` of `[ts,o,h,l,c,v]`, `meta.base/quote`.
Verdict: **ADJUST** (flag works for inner gaps; add tail forward-fill).

## 6. Reserve reconstruction (§7.4)

Why the spec method is not feasible: it needs k from the first `add` event (or a PumpSwap graduation constant). Item 7 shows PumpSwap has no initial `add` event in 9 of 10 old pools and 0 of 5 new ones.
Alternative tried (honest simplest version that fits the budget): infer the pool state from trade flows alone. Net quote flow F_i and base flow B_i since creation give y_i = y0 + F_i, x_i = x0 - B_i, with y_i = p_i x_i. Least squares over trades gives (y0, x0), then `reserve = 2 * y_now * quote_usd`. Compared against `poolsMulti.reserve_in_usd` for 25 live PumpSwap/SOL pools (2-6 h old, 34-1,210 trades each, full history from `from=created-60 s`; scripts `m1-fetch-trades.ts`, `m1-reserve-recon-offline.py`; per-pool results in `docs/decisions/data/001-reserve-recon.json`). An earlier variant (sqrt(price) fit through the origin, `m1-reserve-recon.ts`) gave median abs error 100%.

| Estimator B | Result |
|---|---|
| Pools | 25 |
| Median abs error | **82.5%** (target < 15%) |
| Within 15% / 5% | 4 / 3 |
| Pools with observed >= $10k (n=9) | 3 within 3%, 6 off by 49-120% |
| Pools with observed < $10k (n=16) | rec/obs ratio mostly 1.3-2.5 (median ~1.8) |

Interpretation (partly unresolved): for the small pools the reconstruction is about 2x the observed value, as if CoinGecko's `reserve_in_usd` counted only one side for these pools (or LP actions that never show in trades and in the sparse liquidity events moved the pool). Several pools also show price jumps of 10x with a tiny trade volume (LP add/remove, not swaps), which no trade-flow model can see. I could not separate these causes within budget. Whichever is true, the reconstruction does not reach the target.
DAMM v2: not reconstructed. Its liquidity events are present (item 7) but it has dynamic fees and range logic and 690 of 751 DAMM v2 pools created in the last 6 h have reserve < $100, so there are few live pools to validate against; treat as no-go as well.
Verdict: **NO-GO**. Under Plan B reserves are observed forward (`poolsMulti`), so reconstruction is not needed. Drop §7.4 or mark it "not used in v1".

## 7. liquidityEvents coverage

Method: `liquidityEvents {address, per_page=50}` for 26 pools (script `m1-liqevents.ts`). Fields: `block_number, tx_hash, tx_from_address, block_timestamp, kind, base_token_address/amount, quote_token_address/amount, base/quote_token_price_in_usd, volume_in_usd`.

| Group | Pools | With events | Notes |
|---|---|---|---|
| PumpSwap, 42-47 d old | 10 | 1 (2 events: 1 add at +45 min, 1 remove) | usually empty |
| PumpSwap, new, reserve > $5k | 5 | 3 | `remove` only (1-6 min after creation), no `add` |
| PumpSwap, new, small | 3 | 0 | |
| DAMM v2, new, big | 4 | 4 | `remove` only, 1-2 events, +2..+10 min |
| DAMM v2, 30 d old, > $1k | 4 | 2 | 11 events (6 remove, 5 add) and 2 adds |

So PumpSwap: empty or minor, and the initial deposit is not an event (confirms the expectation in §6.7). DAMM v2: events exist for about 2/3 of the pools. One page of 50 was enough everywhere (max 11 events).
Verdict: **ADJUST**. Keep `lp_removed_usd_frac` / `lp_events_n` as features (useful for DAMM v2 and as a sparse signal on PumpSwap) but do not rely on them for reserves. Cost: 1 credit per pool.

Other fact: `tokenInfo.launchpad_details` has `graduation_percentage`, `completed`, `completed_at`, `migrated_destination_pool_address` (pump.fun graduation time = PumpSwap pool creation). `developer_address`, `developer_holding_percentage`, `gt_score` present. 1 credit per call.

## 8. Credits per backfilled pool

Per §6.6 C, measured pieces:

| Call | Credits per pool |
|---|---|
| `tokenInfo` | 1 |
| `poolTradesRange` [created, +72 h] | 6, 32, and >= 12 on 8 of 10 sampled (cap hit) -> **~15-30 mean** |
| `poolOhlcv` (1 call) | 1 |
| `liquidityEvents` | 1 |
| `poolsMulti` (50 per call) | 0.02 |
| Total | **~25-40** (spec: ~8) |

Projection: 5,000 pools x 25-40 = 125k-200k credits vs the 45k backfill budget. The 45k buys only ~1,100-1,800 pools. Plus the survivorship issue makes even those pools biased. Verdict: **NO-GO**.

Forward cost (same measures, incremental trade fetch from the previous decision point; cached trades reused across 1h/6h/24h/72h):
- Pools passing activity filter and reserve thresholds, 2-6 h-old windows (tx24 >= 20 as proxy for 6 h trades; wSOL/USDC quote; 4 h window):

| reserve >= | PumpSwap | DAMM v2 | per day (x6) |
|---|---|---|---|
| $2k | 44 | 25 | 414 |
| $5k | 32 | 25 | 342 |
| $10k | 26 | 25 | 306 |
| $25k | 16 | 20 | 216 |
| $50k | 13 | 0 | 78 |

- Trades per in-scope pool: the 9 pools >= $10k had 55-1,018 trades in their first 3-6 h; extrapolating to 72 h gives ~3k-9k, so ~10-30 pages. At 216 pools/day x ~14 pages = ~3k credits/day for trades, about 40k over 13 days, i.e. all of the forward budget. At $10k (306/day) it is ~4.3k/day = ~56k.

## Overall: PLAN B

Reasons: (1) the 30-60 d megafilter window is survivor-only (cliff at 7 d, 97% fewer pools than created); (2) the cost per backfilled pool is 3-5x the spec; (3) reserve cannot be reconstructed, which the historical scope filter and the L1 liquidity condition need. Forward collection starts 3 Dec; first 7-day labels resolve around 10-11 Dec; earlier heads (24 h/72 h) resolve from 4-6 Dec.

Concrete scope thresholds (§7.1 ⟨M1⟩ values; to put in `docs/protocol.md`):
- DEX in {`pumpswap`, `meteora-damm-v2`}.
- Quote in {wSOL, USDC, tokenized stock via `quote_token_preset=rwa_stock`}.
- Activity: >= 20 trades in the 6 h before t0 (keep).
- Reserve at t0 **>= $25,000** (observed `reserve_in_usd`), about 216 pools/day. At $10k it is ~306/day and over budget.
- Pool age at t0 in [1 h, 7 d] (keep), because megafilter/pools survive at least 7 d.
- Heads: 24 h and 72 h and 7 d as the spec's Plan B; 1 h/6 h decision points optional (cheap: fewer trades).
- Budget move: backfill 45k -> forward collector (40k -> ~85k) and keep the judging reserve.

## Decision (2 Dec 2026, by the human)

- **Plan B** accepted: forward data only, heads 24 h / 72 h / 7 d; the backfill budget (45k) moves to the forward collector (85k total).
- Scope reserve threshold: **≥ $25,000** at t0; activity ≥ 20 trades in 6 h; age 1 h – 7 d.
- Edits 1–12 below are applied to BUILD_SPEC.md and the internal CoinGecko client notes; protocol.md P1 draft updated.
- Follow-ups: re-query the baseline snapshot on 3 Dec and on 9–10 Dec; check that pruned pools stay fetchable via `poolsMulti`/OHLCV.

## Proposed BUILD_SPEC edits (old -> new)

1. §6.2 `dexesList` row, Purpose: "day-1: exact DEX ids (`pumpswap`? `pump-swap`? `meteora-damm-v2`?) **[VERIFY]**" -> "exact DEX ids, verified in ADR 001: `pumpswap`, `meteora-damm-v2`".
2. §6.2 `poolTradesRange` row: "`?from&to&include_anomalous=true&per_page&cursor` | point-in-time features (≤30-day window, cursor pages, 300/page)" -> "`?from&to&include_anomalous=true&per_page=300&cursor` | `from`/`to` MUST be unix seconds (or `YYYY-MM-DD`); ISO timestamps with a time part return HTTP 400. Window ≤ 30 d (31 d -> 400). Newest first; `meta.next_cursor`. Expect 10-30+ pages per 72 h on pump-style pools; fetch incrementally between decision points."
3. §6.2 `poolOhlcv` row: add "`include_empty_intervals=true` fills gaps only between the first and last traded hour; there are no candles after the last trade, so the resolver forward-fills the last close to window end."
4. §6.3 table: "Backfill (~5k pools × ~8 calls) | 45k" -> "Backfill: not used in v1 (ADR 001, Plan B) | 0"; "Forward collector (13 days) | 40k | ~3k/day" -> "Forward collector (13 days) | 85k | ~6.5k/day; trades/range is 10-30 pages per pool-72h".
5. §6.6 C (Backfill): prefix "**Status: suspended (ADR 001). Megafilter drops drained pools after ~7 d, so backfilled windows are survivor-only; cost per pool is ~25-40 credits.**" and replace the `[VERIFY: ...]` text with "Verified: no page cap (page 150 end for 30 days of PumpSwap), dead pools are listed only while < ~7 d old."
6. §6.6 A.3c: "`poolTradesRange(created_at, t0)` paged" -> "`poolTradesRange(last_fetched_ts, t0)` paged; store trades in R2/D1 and reuse them for later decision points of the same pool".
7. §6.7 intro of Plan B: replace "(if dead pools can't be enumerated historically)" with "**ACTIVE since ADR 001 (2 Dec 2026)**".
8. §7.1: "reserve at t0 ≥ $10,000 (observed for forward, reconstructed for backfill; tunable after M1)" -> "reserve at t0 ≥ $25,000 (observed `reserve_in_usd`; ADR 001)"; "pool age at t0 ∈ [1 h, 7 d]" unchanged.
9. §7.4: replace body with "Not used in v1. ADR 001 measured median abs error 83% for the trade-flow reconstruction and PumpSwap has no initial `add` liquidity event. Reserves are observed forward only. `reserve_reconstructed` is always false."; also update §7.2 `reserve_s` wording ("observed").
10. §7.3 `reserve_growth`: "reserve_t0 / reserve at creation" -> "reserve_t0 / first observed reserve (forward: `reserve` at the 1 h snapshot)". Reserve at creation is not observable for older pools.
11. §7.2/§6.6 B: resolver text "plus reserve reconstruction (§7.4) or the observed reserve (`poolsMulti`) at maturity" -> "observed reserve (`poolsMulti`) at maturity (check on 10 Dec whether `poolsMulti` still returns pools that megafilter has dropped; if not, label by OHLCV + trades only)".
12. Internal CoinGecko client notes: `trades/range: from/to required` -> "from/to required, unix seconds".

## Not determined / follow-ups

- Exact size of the loss for fresh pools in megafilter: needs the 3 Dec re-query of the baseline snapshot (and again at +8 d).
- Whether pruned pools remain fetchable by `poolsMulti`/`pool` and by OHLCV (matters for resolving labels of pools that rug in the 7-day window).
- Cause of the ~2x reserve mismatch on small pools (one-side reserve convention vs hidden LP actions).
- Typical (median) pages per in-scope pool for 72 h: only 10 pools measured (6, 32, 8 x >12); measure on forward pools.
- Effect of `trade_volume_in_usd_greater_than` on pages and features (not tested).
- DAMM v2 reserve reconstruction not validated.

## Probe credits used

717 of 2,000 (`pnpm -s probe ledger` -> `{"probe_credits_used":717}`).
