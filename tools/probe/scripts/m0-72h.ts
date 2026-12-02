/**
 * M0 72 h head rates (protocol P1 §5 "72 h head"). Not part of the committed track record.
 *
 *   pnpm probe:run tools/probe/scripts/m0-72h.ts [--cap 2500] [--pools 300] [--yes]
 *
 * Population: pools listed by megafilter (pumpswap, meteora-damm-v2; sort pool_created_at_desc) with age at the
 * estimation time in [73 h, 144 h] (pool age ≤ 6 d), so that for every used decision point t0 + 72 h ≤ now.
 * Rows: (pool, offset ∈ {1, 6, 24, 72}) with t0 = created + offset and t0 + 72 h ≤ now; s = t0.
 * Declared deviations (protocol §5): no reserve scope filter (reserve at t0 is not observable); the label uses
 * conditions 1 (price) and 3 (inactivity) only. Never used: the current reserve or any field observed after t0
 * (megafilter is queried without any reserve / volume / tx filter).
 * Scope applied: quote wSOL/USDC by mint (no rwa_stock pass), majors denylist, §2 item 4 (≥ 20 trades, anomalous
 * included, in (t0 − 6 h, t0] from trades/range) and item 7 (price_ref exists).
 * price_ref = USD price of the last non-anomalous trade at or before t0 (base-mint leg, protocol §4 details).
 * Label: OHLCV hour, aggregate 1, currency usd, token base, include_empty_intervals; candles with c + 1 h ≤ e,
 * e = floor_hour(t0 + 72 h); missing candles after the last returned one carry the last close with volume 0;
 * dead if close(e − 1 h) ≤ 0.10 × price_ref or Σ volume over c ∈ [e − 24 h, e − 1 h] < $100; an empty or failed
 * series → unresolvable (excluded from rates). One OHLCV call per pool covers all its rows (filtered per e).
 *
 * Credits: printed before anything is spent; nothing runs without --yes. Hard cap --cap (default 2500) is enforced
 * by the probe gate. Output: docs/decisions/data/m0-72h-labels.json (derived fields only, no raw API bodies).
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
const POOL_CAP = flag("--pools", 300);
const YES = args.includes("--yes");
const DEXES = ["pumpswap", "meteora-damm-v2"] as const;
const OFFSETS = [1, 6, 24, 72] as const;
const H = 72;
const I_H = 24;
const DUST_USD = 100;
const MIN_TRADES_6H = 20;
const MAX_TRADE_PAGES_PER_ROW = 10;
const OUT = join(new URL("../../..", import.meta.url).pathname, "docs", "decisions", "data", "m0-72h-labels.json");

const megafilterPages = DEXES.length * Math.ceil(POOL_CAP / DEXES.length / 20 + 1);
const expected = megafilterPages + POOL_CAP * (OFFSETS.length * 1.3 + 1);
console.log(
  JSON.stringify({ pool_cap: POOL_CAP, credit_cap: CAP, expected_credits: Math.round(expected), max_credits: CAP }),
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
const now = Math.floor(Date.now() / 1000);

type Pool = { pool: string; dex: string; base: string; quote: "SOL" | "USDC"; created_at: number };
const pools: Pool[] = [];
for (const dex of DEXES) {
  const perDex = Math.floor(POOL_CAP / DEXES.length);
  let taken = 0;
  for (let page = 1; taken < perDex; page++) {
    const { data } = await probe.call("megafilterPools", {
      networks: "solana",
      dexes: dex,
      sort: "pool_created_at_desc",
      pool_created_hour_min: H + 1,
      pool_created_hour_max: 144,
      include: "base_token,quote_token",
      page,
    });
    const items = ((data as Json).data as Json[] | undefined) ?? [];
    for (const it of items) {
      const a = it.attributes as Json;
      const rel = it.relationships as Record<string, { data: { id: string } }>;
      const created = Math.floor(Date.parse(String(a.pool_created_at)) / 1000);
      const base = strip(rel.base_token?.data.id ?? "");
      const quote = quoteKindOf(strip(rel.quote_token?.data.id ?? ""), false);
      if (!Number.isFinite(created) || (quote !== "SOL" && quote !== "USDC") || isMajor(base)) continue;
      if (now - created > 144 * 3600) continue; // age ≤ 6 d at estimation
      pools.push({ pool: String(a.address), dex, base, quote, created_at: created });
      if (++taken >= perDex) break;
    }
    if (items.length < 20) break;
  }
}
console.log(`pools: ${pools.length}`);

type Trade = { ts: number; anomalous: boolean; price: number | null };
async function tradesUpTo(p: Pool, t0: number): Promise<Trade[] | null> {
  const from = Math.max(p.created_at - 60, t0 - 6 * 3600);
  const out: Trade[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TRADE_PAGES_PER_ROW; page++) {
    const { data } = await probe.call("poolTradesRange", {
      address: p.pool,
      from,
      to: t0,
      include_anomalous: true,
      per_page: 300,
      ...(cursor ? { cursor } : {}),
    });
    const body = data as { data: Json[]; meta?: { next_cursor?: string | null } };
    for (const t of body.data) {
      const a = t.attributes as Json;
      const ts = Math.floor(Date.parse(String(a.block_timestamp)) / 1000);
      if (!(ts <= t0)) continue;
      const pr =
        a.to_token_address === p.base
          ? num(a.price_to_in_usd)
          : a.from_token_address === p.base
            ? num(a.price_from_in_usd)
            : Number.NaN;
      out.push({ ts, anomalous: a.is_anomalous === true, price: Number.isFinite(pr) && pr > 0 ? pr : null });
    }
    cursor = body.meta?.next_cursor ?? undefined;
    if (!cursor || body.data.length === 0) return out;
  }
  return null; // more pages than the per-row cap: excluded (recorded)
}

const rows: Json[] = [];
for (const p of pools) {
  const points = OFFSETS.map((o) => ({ offset_h: o, t0: p.created_at + o * 3600 })).filter(
    (x) => x.t0 + H * 3600 <= now,
  );
  const scoped: Array<{ offset_h: number; t0: number; e: number; price_ref: number; trades_6h: number }> = [];
  for (const pt of points) {
    let trades: Trade[] | null;
    try {
      trades = await tradesUpTo(p, pt.t0);
    } catch (err) {
      console.error(`trades ${p.pool}: ${(err as Error).message}`);
      if (probe.spent() >= CAP) break;
      continue;
    }
    if (!trades) {
      rows.push({ ...p, ...pt, status: "excluded", reason: "trades_cap" });
      continue;
    }
    const n6 = trades.filter((t) => t.ts > pt.t0 - 6 * 3600).length;
    const priced = trades.filter((t) => !t.anomalous && t.price !== null).sort((a, b) => a.ts - b.ts);
    const priceRef = priced.at(-1)?.price ?? null;
    if (n6 < MIN_TRADES_6H) rows.push({ ...p, ...pt, trades_6h: n6, status: "excluded", reason: "activity" });
    else if (priceRef === null) rows.push({ ...p, ...pt, trades_6h: n6, status: "excluded", reason: "no_price" });
    else scoped.push({ ...pt, e: floorHour(pt.t0 + H * 3600), price_ref: priceRef, trades_6h: n6 });
  }
  if (scoped.length === 0) continue;
  const maxE = Math.max(...scoped.map((r) => r.e));
  let candles: number[][] | null = null;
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
    candles = ((attrs?.ohlcv_list as number[][] | undefined) ?? []).map((c) => c.map(Number));
  } catch (err) {
    console.error(`ohlcv ${p.pool}: ${(err as Error).message}`);
  }
  for (const r of scoped) {
    const used = (candles ?? []).filter((c) => (c[0] ?? 0) + 3600 <= r.e).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
    if (used.length === 0) {
      rows.push({ ...p, ...r, status: "unresolvable", reason: "ohlcv" });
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
  if (probe.spent() >= CAP) {
    console.error("credit cap reached: stopping (rows so far are kept)");
    break;
  }
}

const rates: Record<string, { n: number; dead: number; pools: number; rate: number }> = {};
const poolsPer: Record<string, Set<string>> = {};
for (const r of rows) {
  if (r.status !== "dead" && r.status !== "alive") continue;
  for (const key of [`${H}|${r.dex}|${r.offset_h}`, `${H}|${r.dex}`, `${H}`]) {
    const c = rates[key] ?? { n: 0, dead: 0, pools: 0, rate: 0 };
    c.n++;
    if (r.status === "dead") c.dead++;
    poolsPer[key] = (poolsPer[key] ?? new Set()).add(String(r.pool));
    c.pools = poolsPer[key]?.size ?? 0;
    c.rate = c.dead / c.n;
    rates[key] = c;
  }
}
writeFileSync(
  OUT,
  `${JSON.stringify(
    {
      estimated_at: new Date(now * 1000).toISOString(),
      h: H,
      inactivity_h: I_H,
      dust_usd: DUST_USD,
      filters: { dexes: DEXES, offsets: OFFSETS, age_h: [H + 1, 144], pool_cap: POOL_CAP, min_trades_6h: MIN_TRADES_6H },
      credits: probe.spent(),
      rates,
      rows,
    },
    null,
    1,
  )}\n`,
);
console.log(JSON.stringify(rates, null, 1));
console.log(`wrote ${OUT}; credits this run: ${probe.spent()}`);
