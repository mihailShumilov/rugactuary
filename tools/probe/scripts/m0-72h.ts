/**
 * M0 72 h head rates (protocol P1 §5 "72 h head"). Not part of the committed track record.
 *
 *   pnpm probe:run tools/probe/scripts/m0-72h.ts [--slice 5] [--cap 2500] [--yes]
 *
 * Sampling (recorded in the output as `sampling` and copied into M0's model card): for every creation hour
 * k = 73 … 155 (pool age ≤ 156 h at estimation) and every DEX (pumpswap, meteora-damm-v2; one DEX per call), ONE
 * megafilter page (page 1, 20 pools, youngest first in the window) with pool_created_hour_min = k,
 * pool_created_hour_max = k + 1, include = base_token,quote_token, and no reserve / volume / tx filter (nothing
 * observed after t0 selects pools). The first `--slice` listed pools per (hour, DEX) are kept. Per pool, rows for
 * offsets o ∈ {1, 6, 24, 72} with age ≥ 72 + o h (so t0 + 72 h ≤ now; offset 72 needs ≥ 144 h); s = t0 =
 * created + o h. Pools are processed in a seeded shuffled order so that a stop at the credit cap does not bias
 * ages; unprocessed pools are counted.
 *
 * Scope per row: quote wSOL/USDC by mint (no rwa_stock pass), majors denylist, §2 item 4 (≥ 20 trades, anomalous
 * included, ts ∈ (t0 − 6 h, t0]) and item 7 (a non-anomalous priced trade ≤ t0). price_ref = USD price (rounded to
 * 6 significant digits; newest by ts, block, id) of the
 * newest such trade (base-mint leg). trades/range pages newest first (per_page 300, from/to unix s inclusive) and
 * stop as soon as every row of the pool is decided: in scope (≥ 20 in the window and price_ref found) or out by
 * activity (a trade at or before t0 − 6 h was reached, or history exhausted, with < 20 in the window). One fetch up
 * to the largest t0 serves all offsets when it exhausts the history (dead pools: 1 page); otherwise each undecided
 * offset gets its own fetch up to its t0. A row still undecided after 10 pages → excluded `trades_cap`; a failed
 * call → excluded `trades_error`; a credit-cap refusal → excluded `budget`. The first (largest-t0) fetch is limited
 * to 2 pages; offsets it leaves open get their own fetch (≤ 10 pages). Excluded rows are kept and counted, never dropped.
 *
 * Label (conditions 1 and 3 only; no reserve filter — declared deviations, §5): ONE OHLCV attempt per pool with a
 * scoped row (hour, aggregate 1, usd, token base, include_empty_intervals, before_timestamp = max e, limit 1000);
 * per row e = floor_hour(t0 + 72 h), candles with c + 1 h ≤ e, gaps carry the last close with volume 0; dead if
 * close(e − 1 h) ≤ 0.10 × price_ref or Σ volume over c ∈ [e − 24 h, e − 1 h] < $100; empty or failed series →
 * unresolvable (counted, excluded from rates).
 *
 * Credits: the estimate is printed first; nothing is spent without --yes; the probe gate refuses beyond --cap
 * credits for this run (a refusal stops the run and keeps the rows so far). Output:
 * docs/decisions/data/m0-72h-labels.json (derived fields only, no raw API bodies).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createProbe, creditsUsed } from "@rug-actuary/probe";
import { isMajor, quoteKindOf } from "../../../packages/core/src/scope";

const args = process.argv.slice(2);
const flag = (name: string, dflt: number) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
const CAP = flag("--cap", 2500);
const SLICE = flag("--slice", 5);
const YES = args.includes("--yes");
const DEXES = ["pumpswap", "meteora-damm-v2"] as const;
const OFFSETS = [1, 6, 24, 72] as const;
const H = 72;
const I_H = 24;
const DUST_USD = 100;
const MIN_TRADES_6H = 20;
const MAX_PAGES_PER_FETCH = 10;
/** Page limit of the first (largest-t0) fetch; offsets it leaves open get their own per-offset fetch. */
const FIRST_FETCH_PAGES = 2;
const HOUR_MIN = H + 1;
const HOUR_MAX = 155; // creation-hour slices [k, k + 1] for k ≤ 155: age ≤ 156 h
const SEED = 72;
const OUT = join(new URL("../../..", import.meta.url).pathname, "docs", "decisions", "data", "m0-72h-labels.json");

// Credit estimate. Measured 2 Dec 2026: 75–96 % of pools at 4–6 d have zero 24 h volume → 1 trades page.
const hours = HOUR_MAX - HOUR_MIN + 1;
const megafilterCalls = hours * DEXES.length;
const pools = megafilterCalls * Math.min(SLICE, 20);
const ACTIVE_FRAC = 0.25; // assumed share of pools with trades in some window (upper side of the measurement)
const EXTRA_PAGES_ACTIVE = 4; // per active pool: one per-offset fetch, ~1 page each
// Every pool: 1 page; active pools: a 2nd page of the capped first fetch + the per-offset fetches.
const tradesCalls = pools * (1 + ACTIVE_FRAC * (FIRST_FETCH_PAGES - 1 + EXTRA_PAGES_ACTIVE));
const ohlcvCalls = pools * ACTIVE_FRAC; // only pools with a scoped row; one call ≤ 1000 h each
const estimate = Math.round(megafilterCalls + tradesCalls + ohlcvCalls);
console.log(
  JSON.stringify({
    slice: SLICE,
    hours,
    megafilter_calls: megafilterCalls,
    pools_max: pools,
    trades_calls_est: Math.round(tradesCalls),
    ohlcv_calls_est: Math.round(ohlcvCalls),
    expected_credits: estimate,
    assumptions: {
      active_frac: ACTIVE_FRAC,
      first_fetch_pages: FIRST_FETCH_PAGES,
      per_offset_pages_per_active_pool: EXTRA_PAGES_ACTIVE,
    },
    credit_cap: CAP,
  }),
);
if (!YES) {
  console.log("dry run: re-run with --yes to spend credits");
  process.exit(0);
}
// The probe gate refuses beyond PROBE_CREDIT_CAP (all probe sessions): allow exactly CAP more for this run.
process.env.PROBE_CREDIT_CAP = String(creditsUsed() + CAP);
const probe = createProbe();

type Json = Record<string, unknown>;
const num = (v: unknown) => (v === null || v === undefined || v === "" ? Number.NaN : Number(v));
const floorHour = (t: number) => Math.floor(t / 3600) * 3600;
const strip = (id: string) => id.replace(/^solana_/, "");
const isBudget = (e: unknown) => e instanceof Error && e.name === "BudgetExceeded";
const now = Math.floor(Date.now() / 1000);

type Pool = { pool: string; dex: string; base: string; quote: "SOL" | "USDC"; created_at: number; hour: number };
const listed: Pool[] = [];
const notListed: Record<string, number> = {};
let stoppedByCap = false;
outer: for (let k = HOUR_MIN; k <= HOUR_MAX; k++) {
  for (const dex of DEXES) {
    let items: Json[];
    try {
      const { data } = await probe.call("megafilterPools", {
        networks: "solana",
        dexes: dex,
        sort: "pool_created_at_desc",
        pool_created_hour_min: k,
        pool_created_hour_max: k + 1,
        include: "base_token,quote_token",
        page: 1,
      });
      items = ((data as Json).data as Json[] | undefined) ?? [];
    } catch (err) {
      if (isBudget(err)) {
        stoppedByCap = true;
        break outer;
      }
      console.error(`megafilter ${dex} h${k}: ${(err as Error).message}`);
      notListed.megafilter_error = (notListed.megafilter_error ?? 0) + 1;
      continue;
    }
    let taken = 0;
    for (const it of items) {
      if (taken >= SLICE) break;
      const a = it.attributes as Json;
      const rel = it.relationships as Record<string, { data?: { id: string } }>;
      const created = Math.floor(Date.parse(String(a.pool_created_at)) / 1000);
      const base = strip(rel.base_token?.data?.id ?? "");
      const quote = quoteKindOf(strip(rel.quote_token?.data?.id ?? ""), false);
      taken++; // the slice is the first SLICE listed pools; out-of-scope ones are counted, not replaced
      const reason = !Number.isFinite(created)
        ? "bad_created_at"
        : quote !== "SOL" && quote !== "USDC"
          ? "quote"
          : isMajor(base)
            ? "major"
            : now - created > (HOUR_MAX + 1) * 3600
              ? "age"
              : null;
      if (reason) {
        notListed[reason] = (notListed[reason] ?? 0) + 1;
        continue;
      }
      listed.push({ pool: String(a.address), dex, base, quote: quote as "SOL" | "USDC", created_at: created, hour: k });
    }
  }
}
console.log(`pools: ${listed.length}`);

// Seeded Fisher–Yates (mulberry32) so a cap stop does not bias the age mix.
let seed = SEED;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const order = [...listed];
for (let i = order.length - 1; i > 0; i--) {
  const j = Math.floor(rand() * (i + 1));
  [order[i], order[j]] = [order[j] as Pool, order[i] as Pool];
}

type Trade = { id: string; ts: number; block: number; anomalous: boolean; price: number | null };
/** Newest first: ts, then block number, then trade id (protocol §4 tie order, reversed). */
const newestFirst = (a: Trade, b: Trade) => b.ts - a.ts || b.block - a.block || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
type Decision =
  | { kind: "in"; trades_6h: number; price_ref: number }
  | { kind: "out"; reason: "activity" | "no_price"; trades_6h: number }
  | { kind: "open" };

/** Decide one row from trades seen so far (newest first, contiguous from `to` down to `oldest`). */
function decide(trades: readonly Trade[], t0: number, exhausted: boolean, oldest: number): Decision {
  const upTo = trades.filter((t) => t.ts <= t0);
  const n6 = upTo.filter((t) => t.ts > t0 - 6 * 3600).length;
  const priced = upTo.filter((t) => !t.anomalous && t.price !== null).sort(newestFirst)[0];
  // price_ref rounded to 6 significant digits before the L1 comparison (protocol §2 rounding rule).
  if (n6 >= MIN_TRADES_6H && priced && priced.price !== null)
    return { kind: "in", trades_6h: n6, price_ref: Number(priced.price.toPrecision(6)) };
  const windowDone = exhausted || oldest <= t0 - 6 * 3600;
  if (windowDone && n6 < MIN_TRADES_6H) return { kind: "out", reason: "activity", trades_6h: n6 };
  if (exhausted) return { kind: "out", reason: "no_price", trades_6h: n6 };
  return { kind: "open" };
}

/** Pages trades/range [from, to] newest first until `done` says every target row is decided. */
async function fetchUntil(
  p: Pool,
  to: number,
  maxPages: number,
  done: (ts: Trade[], exhausted: boolean, oldest: number) => boolean,
) {
  const out = new Map<string, Trade>();
  let cursor: string | undefined;
  let oldest = Number.POSITIVE_INFINITY;
  for (let page = 0; page < maxPages; page++) {
    const { data } = await probe.call("poolTradesRange", {
      address: p.pool,
      from: p.created_at - 60,
      to,
      include_anomalous: true,
      per_page: 300,
      ...(cursor ? { cursor } : {}),
    });
    const body = data as { data: Json[]; meta?: { next_cursor?: string | null } };
    for (const t of body.data) {
      const a = t.attributes as Json;
      const ts = Math.floor(Date.parse(String(a.block_timestamp)) / 1000);
      if (!(ts <= to)) continue;
      oldest = Math.min(oldest, ts);
      const pr =
        a.to_token_address === p.base
          ? num(a.price_to_in_usd)
          : a.from_token_address === p.base
            ? num(a.price_from_in_usd)
            : Number.NaN;
      out.set(String(t.id), {
        id: String(t.id),
        ts,
        block: num(a.block_number),
        anomalous: a.is_anomalous === true,
        price: Number.isFinite(pr) && pr > 0 ? pr : null,
      });
    }
    cursor = body.meta?.next_cursor ?? undefined;
    const exhausted = !cursor || body.data.length === 0;
    const trades = [...out.values()];
    if (exhausted || done(trades, false, oldest)) return { trades, exhausted, oldest, capped: false };
  }
  return { trades: [...out.values()], exhausted: false, oldest, capped: true };
}

const rows: Json[] = [];
let processed = 0;
for (const p of order) {
  if (stoppedByCap) break;
  const points = OFFSETS.filter((o) => now - p.created_at >= (H + o) * 3600).map((o) => ({
    offset_h: o,
    t0: p.created_at + o * 3600,
  }));
  if (points.length === 0) continue;
  const decided = new Map<number, Decision>();
  const failed = new Map<number, "trades_cap" | "trades_error" | "budget">();
  try {
    // 1. One short fetch (≤ FIRST_FETCH_PAGES) up to the largest t0; if it exhausts the history, every offset is
    //    decided from it. Offsets it leaves open get their own fetch below.
    const maxT0 = Math.max(...points.map((x) => x.t0));
    const first = await fetchUntil(p, maxT0, FIRST_FETCH_PAGES, (ts, ex, oldest) =>
      points.every((x) => decide(ts, x.t0, ex, oldest).kind !== "open"),
    );
    for (const x of points) {
      const d = decide(first.trades, x.t0, first.exhausted, first.oldest);
      if (d.kind !== "open") decided.set(x.offset_h, d);
    }
    // 2. Each still-open offset gets its own fetch up to its t0 (cheaper than paging back from the largest t0).
    for (const x of points) {
      if (decided.has(x.offset_h) || failed.has(x.offset_h)) continue;
      const r = await fetchUntil(p, x.t0, MAX_PAGES_PER_FETCH, (ts, ex, oldest) => decide(ts, x.t0, ex, oldest).kind !== "open");
      const d = decide(r.trades, x.t0, r.exhausted, r.oldest);
      if (d.kind !== "open") decided.set(x.offset_h, d);
      else failed.set(x.offset_h, "trades_cap");
    }
  } catch (err) {
    const budget = isBudget(err);
    if (budget) stoppedByCap = true;
    else console.error(`trades ${p.pool}: ${(err as Error).message}`);
    for (const x of points)
      if (!decided.has(x.offset_h) && !failed.has(x.offset_h)) failed.set(x.offset_h, budget ? "budget" : "trades_error");
  }
  const scoped: Array<{ offset_h: number; t0: number; e: number; price_ref: number; trades_6h: number }> = [];
  for (const x of points) {
    const d = decided.get(x.offset_h);
    const f = failed.get(x.offset_h);
    if (f || !d || d.kind === "open") {
      rows.push({ ...p, ...x, status: "excluded", reason: f ?? "trades_error" });
    } else if (d.kind === "out") {
      rows.push({ ...p, ...x, trades_6h: d.trades_6h, status: "excluded", reason: d.reason });
    } else {
      scoped.push({ ...x, e: floorHour(x.t0 + H * 3600), price_ref: d.price_ref, trades_6h: d.trades_6h });
    }
  }
  processed++;
  if (scoped.length === 0) continue;

  // 3. One OHLCV attempt per pool for all its scoped rows.
  const maxE = Math.max(...scoped.map((r) => r.e));
  let candles: number[][] | null = null;
  let ohlcvError = false;
  if (!stoppedByCap) {
    try {
      const { data } = await probe.call("poolOhlcv", {
        address: p.pool,
        timeframe: "hour",
        aggregate: 1,
        currency: "usd",
        token: "base",
        include_empty_intervals: true,
        before_timestamp: maxE,
        limit: 1000,
      });
      const attrs = ((data as Json).data as Json | undefined)?.attributes as Json | undefined;
      candles = ((attrs?.ohlcv_list as unknown[][] | undefined) ?? []).map((c) => c.map(Number));
    } catch (err) {
      if (isBudget(err)) stoppedByCap = true;
      else console.error(`ohlcv ${p.pool}: ${(err as Error).message}`);
      ohlcvError = true;
    }
  } else ohlcvError = true;
  for (const r of scoped) {
    const used = (candles ?? []).filter((c) => (c[0] ?? 0) + 3600 <= r.e).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
    if (used.length === 0) {
      rows.push({ ...p, ...r, status: "unresolvable", reason: ohlcvError ? "ohlcv_error" : "ohlcv_empty" });
      continue;
    }
    const byTs = new Map(used.map((c) => [c[0] ?? 0, c]));
    let last = used[0] as number[];
    const series: number[][] = [];
    for (let t = used[0]?.[0] ?? 0; t <= r.e - 3600; t += 3600) {
      const c = byTs.get(t);
      if (c) last = c;
      series.push(c ?? [t, last[4] ?? 0, last[4] ?? 0, last[4] ?? 0, last[4] ?? 0, 0]);
    }
    const priceEnd = series.at(-1)?.[4] ?? Number.NaN;
    const tail = series.filter((c) => (c[0] ?? 0) >= r.e - I_H * 3600).reduce((s, c) => s + (c[5] ?? 0), 0);
    const reason = priceEnd <= 0.1 * r.price_ref ? "price" : tail < DUST_USD ? "inactive" : null;
    rows.push({
      ...p,
      ...r,
      status: reason ? "dead" : "alive",
      reason,
      end_price_ratio: priceEnd / r.price_ref,
      tail_volume_usd: tail,
    });
  }
}
if (stoppedByCap) console.error("credit cap reached: stopped (rows so far are kept, unprocessed pools counted)");

const excluded: Record<string, number> = {};
for (const r of rows) {
  if (r.status === "dead" || r.status === "alive") continue;
  const key = `${r.status}:${r.reason}`;
  excluded[key] = (excluded[key] ?? 0) + 1;
}
for (const [k, n] of Object.entries(notListed)) excluded[`pool:${k}`] = n;
writeFileSync(
  OUT,
  `${JSON.stringify(
    {
      estimated_at: new Date(now * 1000).toISOString(),
      h: H,
      inactivity_h: I_H,
      dust_usd: DUST_USD,
      sampling: {
        scheme: "per creation hour k in [73, 155] and DEX: megafilter page 1 (20 pools, youngest first), first `slice` pools kept; offsets with age >= 72 + o h; seeded shuffle",
        hours: [HOUR_MIN, HOUR_MAX],
        dexes: DEXES,
        slice: SLICE,
        offsets: OFFSETS,
        seed: SEED,
        min_trades_6h: MIN_TRADES_6H,
        max_pages_per_fetch: MAX_PAGES_PER_FETCH,
        first_fetch_pages: FIRST_FETCH_PAGES,
      },
      deviations: [
        "no reserve scope filter (reserve at t0 not observable)",
        "label conditions 1 (price) and 3 (inactivity) only",
        "one OHLCV attempt at estimation time",
        "quotes wSOL/USDC only (no rwa_stock pass)",
        "rows whose trades could not be fetched are excluded and counted",
      ],
      credits: probe.spent(),
      stopped_by_cap: stoppedByCap,
      pools_listed: listed.length,
      pools_processed: processed,
      pools_unprocessed: listed.length - processed,
      excluded,
      rows,
    },
    null,
    1,
  )}\n`,
);
console.log(JSON.stringify({ rows: rows.length, excluded, credits: probe.spent(), stopped_by_cap: stoppedByCap }));
console.log(`wrote ${OUT}`);
