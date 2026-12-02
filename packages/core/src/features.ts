/**
 * Point-in-time features F1 (protocol P1 §4). The single source of truth for feature values. Pure: no I/O.
 *
 * Every input is filtered to t0 here (trades with block_timestamp ≤ t0, liquidity events before t0, snapshots
 * taken at decision points ≤ t0), so passing data from after t0 can never change the vector.
 * Missing values are NaN in memory and `null` in the canonical JSON (JSON has no NaN).
 */
import { sha256Hex } from "./hash";
import { canonicalize } from "./jcs";
import { roundDp } from "./records";
import type { QuoteKind } from "./scope";
import { FEATURE_VERSION } from "./versions";

/** Feature order of F1. Models reference features by these names; never reorder or rename (new version). */
export const F1_FEATURES = [
  "age_h",
  "offset_bucket_1",
  "offset_bucket_6",
  "offset_bucket_24",
  "offset_bucket_72",
  "dex_pumpswap",
  "dex_damm_v2",
  "quote_sol",
  "quote_usdc",
  "quote_stock",
  "gt_category_pumpfun",
  "launchpad_details_present",
  "hour_utc_sin",
  "hour_utc_cos",
  "is_weekend",
  "reserve_t0_log",
  "reserve_growth",
  "lp_removed_usd_frac",
  "lp_events_n",
  "vol_first_1h_log",
  "vol_last_1h_log",
  "vol_last_6h_log",
  "trades_last_1h",
  "trades_last_6h",
  "buy_sell_ratio_6h",
  "net_flow_6h_frac",
  "anomalous_frac",
  "uniq_traders_first_1h",
  "uniq_traders_6h",
  "top5_buyer_share",
  "new_buyer_rate_6h",
  "dev_sold_frac",
  "dev_sell_usd_log",
  "dev_sells_n",
  "dev_first_sell_h",
  "ret_since_open",
  "max_drawdown",
  "vol_realized_1h",
  "minutes_since_last_trade",
] as const;
export type F1Feature = (typeof F1_FEATURES)[number];

/**
 * Literal tokenInfo signals (protocol §4 "Launchpad signals"), read at the pool's first prediction job and stored
 * once. null = tokenInfo unavailable → both features NaN.
 */
export type TokenSignals = { gtCategoryPumpfun: 0 | 1; launchpadDetailsPresent: 0 | 1 };

/** One trade from `trades/range` (all fields as returned, numbers parsed). */
export type Trade = {
  /** API trade id; used only as a deterministic tie-breaker. */
  id: string;
  ts: number;
  blockNumber: number;
  kind: "buy" | "sell";
  trader: string;
  fromToken: string;
  toToken: string;
  priceFromUsd: number | null;
  priceToUsd: number | null;
  /** null counts as 0 USD in volume sums. */
  volumeUsd: number | null;
  anomalous: boolean;
};

/** `other` = a kind the API may add later: counted in lp_events_n, never in removed USD. */
export type LiquidityEvent = { ts: number; kind: "add" | "remove" | "other"; volumeUsd: number | null };

/** A `pools/multi` snapshot taken at a decision point. */
export type DecisionSnapshot = { ts: number; offsetH: number; reserveUsd: number | null };

export type FeatureInput = {
  t0: number;
  offsetH: 1 | 6 | 24 | 72;
  createdAt: number;
  dex: string;
  quote: QuoteKind;
  tokenSignals: TokenSignals | null;
  baseMint: string;
  developer: string | null;
  /** reserve_in_usd of the snapshot that defines t0. */
  reserveT0: number | null;
  trades: readonly Trade[];
  liquidityEvents: readonly LiquidityEvent[];
  /** False when event paging was capped before every event before t0 was read: lp features are NaN. */
  liquidityComplete: boolean;
  snapshots: readonly DecisionSnapshot[];
};

export type FeatureVector = {
  fv: typeof FEATURE_VERSION;
  names: readonly F1Feature[];
  /** Rounded to 6 dp; NaN for missing. These are the values the model uses and that are hashed. */
  values: number[];
  byName: Record<F1Feature, number>;
};

const H = 3600;
const log1p10 = (x: number) => (Number.isFinite(x) && x >= 0 ? Math.log10(1 + x) : Number.NaN);
const vol = (t: { volumeUsd: number | null }) => t.volumeUsd ?? 0;
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const div = (a: number, b: number) => (b > 0 && Number.isFinite(a) ? a / b : Number.NaN);

/** USD price of the base token in a trade, or null. The base token is the leg whose address is the base mint. */
export function tradeBasePriceUsd(t: Trade, baseMint: string): number | null {
  const p = t.toToken === baseMint ? t.priceToUsd : t.fromToken === baseMint ? t.priceFromUsd : null;
  return p !== null && Number.isFinite(p) && p > 0 ? p : null;
}

const byTime = (a: Trade, b: Trade) =>
  a.ts - b.ts || a.blockNumber - b.blockNumber || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Trades with block_timestamp ≤ t0, deduplicated by id, in deterministic chronological order. Callers pass the
 * most recently fetched copies first: the first occurrence of an id wins (protocol §4 computational details).
 */
export function tradesUpTo(trades: readonly Trade[], t0: number): Trade[] {
  const seen = new Set<string>();
  const out: Trade[] = [];
  for (const t of trades) {
    if (t.ts > t0 || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out.sort(byTime);
}

type Priced = { ts: number; price: number };

function pricedTrades(sorted: readonly Trade[], baseMint: string): Priced[] {
  const out: Priced[] = [];
  for (const t of sorted) {
    if (t.anomalous) continue;
    const price = tradeBasePriceUsd(t, baseMint);
    if (price !== null) out.push({ ts: t.ts, price });
  }
  return out;
}

/** price_t0 (protocol §3): USD price of the last trade with block_timestamp ≤ t0 and is_anomalous = false. */
export function priceT0(trades: readonly Trade[], baseMint: string, t0: number): number | null {
  const priced = pricedTrades(tradesUpTo(trades, t0), baseMint);
  return priced.at(-1)?.price ?? null;
}

/** Trades (anomalous included) with block_timestamp in (t0 − 6 h, t0] (scope item 4). */
export function tradesLast6h(trades: readonly Trade[], t0: number): number {
  return tradesUpTo(trades, t0).filter((t) => t.ts > t0 - 6 * H).length;
}

/**
 * Stdev (n − 1) of log returns between consecutive 1-minute last prices over (t0 − 1 h, t0]. Minute k covers
 * (t0 − 3600 + 60k, t0 − 3600 + 60(k + 1)]; a minute without trades carries the previous price forward (the
 * last price at or before t0 − 3600 seeds minute 0). NaN if fewer than 5 priced non-anomalous trades fall in
 * the hour, or fewer than 2 returns exist.
 */
export function realizedVol1h(priced: readonly Priced[], t0: number): number {
  const start = t0 - H;
  const inHour = priced.filter((p) => p.ts > start && p.ts <= t0);
  if (inHour.length < 5) return Number.NaN;
  let carry: number | null = null;
  for (const p of priced) if (p.ts <= start) carry = p.price;
  const minuteLast: Array<number | null> = Array.from({ length: 60 }, () => null);
  for (const p of inHour) {
    const k = Math.min(59, Math.ceil((p.ts - start) / 60) - 1);
    minuteLast[k] = p.price; // inHour is chronological: the last write is the minute's last price
  }
  const series: Array<number | null> = [];
  for (const m of minuteLast) {
    if (m !== null) carry = m;
    series.push(carry);
  }
  const rets: number[] = [];
  for (let k = 1; k < series.length; k++) {
    const a = series[k - 1];
    const b = series[k];
    if (a !== null && a !== undefined && b !== null && b !== undefined) rets.push(Math.log(b / a));
  }
  if (rets.length < 2) return Number.NaN;
  const mean = sum(rets) / rets.length;
  return Math.sqrt(sum(rets.map((r) => (r - mean) ** 2)) / (rets.length - 1));
}

function computeRaw(x: FeatureInput): Record<F1Feature, number> {
  const { t0, createdAt, baseMint } = x;
  const trades = tradesUpTo(x.trades, t0);
  const priced = pricedTrades(trades, baseMint);
  const firstEnd = Math.min(createdAt + H, t0);
  const first1h = trades.filter((t) => t.ts >= createdAt && t.ts <= firstEnd);
  const last1h = trades.filter((t) => t.ts > t0 - H);
  const last6h = trades.filter((t) => t.ts > t0 - 6 * H);
  const buys6 = sum(last6h.filter((t) => t.kind === "buy").map(vol));
  const sells6 = sum(last6h.filter((t) => t.kind === "sell").map(vol));
  const reserveT0 = x.reserveT0 !== null && Number.isFinite(x.reserveT0) ? x.reserveT0 : Number.NaN;

  // Liquidity: events strictly before t0, snapshots taken at decision points ≤ t0.
  const events = x.liquidityEvents.filter((e) => e.ts < t0);
  const snaps = x.snapshots.filter((s) => s.ts <= t0);
  const snap1h = snaps.find((s) => s.offsetH === 1 && s.reserveUsd !== null && s.reserveUsd > 0);
  const reserveGrowth = x.offsetH === 1 ? 1 : snap1h?.reserveUsd ? div(reserveT0, snap1h.reserveUsd) : Number.NaN;
  const snapReserves = snaps.flatMap((s) =>
    s.reserveUsd !== null && Number.isFinite(s.reserveUsd) ? [s.reserveUsd] : [],
  );
  if (Number.isFinite(reserveT0)) snapReserves.push(reserveT0);
  const maxReserve = snapReserves.length ? Math.max(...snapReserves) : Number.NaN;
  const removedUsd = sum(events.filter((e) => e.kind === "remove").map(vol));

  // Participants.
  const buyUsdBy = new Map<string, number>();
  const firstBuy = new Map<string, number>();
  for (const t of trades) {
    if (t.kind !== "buy") continue;
    buyUsdBy.set(t.trader, (buyUsdBy.get(t.trader) ?? 0) + vol(t));
    if (!firstBuy.has(t.trader)) firstBuy.set(t.trader, t.ts);
  }
  const buyTotals = [...buyUsdBy.values()].sort((a, b) => b - a);
  const newBuyers6h = [...firstBuy.values()].filter((ts) => ts > t0 - 6 * H).length;

  // Developer.
  const dev = x.developer;
  const devTrades = dev === null ? [] : trades.filter((t) => t.trader === dev);
  const devBuys = devTrades.filter((t) => t.kind === "buy");
  const devSells = devTrades.filter((t) => t.kind === "sell");
  const devBuyUsd = sum(devBuys.map(vol));
  const devSellUsd = sum(devSells.map(vol));
  const firstDevSell = devSells[0];

  // Price path (non-anomalous trades only).
  const pT0 = priced.at(-1)?.price ?? Number.NaN;
  const pOpen = priced[0]?.price ?? Number.NaN;
  let runMax = 0;
  let maxDd = priced.length ? 0 : Number.NaN;
  for (const p of priced) {
    runMax = Math.max(runMax, p.price);
    maxDd = Math.max(maxDd, 1 - p.price / runMax);
  }
  const lastTrade = trades.at(-1);

  const hour = (((t0 % 86_400) + 86_400) % 86_400) / H;
  const weekday = new Date(t0 * 1000).getUTCDay();
  const sig = x.tokenSignals;
  const oneHot = (b: boolean) => (b ? 1 : 0);

  return {
    age_h: (t0 - createdAt) / H,
    offset_bucket_1: oneHot(x.offsetH === 1),
    offset_bucket_6: oneHot(x.offsetH === 6),
    offset_bucket_24: oneHot(x.offsetH === 24),
    offset_bucket_72: oneHot(x.offsetH === 72),
    dex_pumpswap: oneHot(x.dex === "pumpswap"),
    dex_damm_v2: oneHot(x.dex === "meteora-damm-v2"),
    quote_sol: oneHot(x.quote === "SOL"),
    quote_usdc: oneHot(x.quote === "USDC"),
    quote_stock: oneHot(x.quote === "RWA_STOCK"),
    gt_category_pumpfun: sig ? sig.gtCategoryPumpfun : Number.NaN,
    launchpad_details_present: sig ? sig.launchpadDetailsPresent : Number.NaN,
    hour_utc_sin: Math.sin((2 * Math.PI * hour) / 24),
    hour_utc_cos: Math.cos((2 * Math.PI * hour) / 24),
    is_weekend: oneHot(weekday === 0 || weekday === 6),
    reserve_t0_log: log1p10(reserveT0),
    reserve_growth: reserveGrowth,
    lp_removed_usd_frac: x.liquidityComplete ? div(removedUsd, maxReserve) : Number.NaN,
    lp_events_n: x.liquidityComplete ? events.length : Number.NaN,
    vol_first_1h_log: log1p10(sum(first1h.map(vol))),
    vol_last_1h_log: log1p10(sum(last1h.map(vol))),
    vol_last_6h_log: log1p10(sum(last6h.map(vol))),
    trades_last_1h: last1h.length,
    trades_last_6h: last6h.length,
    buy_sell_ratio_6h: (buys6 + 100) / (sells6 + 100),
    net_flow_6h_frac: div(buys6 - sells6, reserveT0),
    anomalous_frac: trades.length ? trades.filter((t) => t.anomalous).length / trades.length : Number.NaN,
    uniq_traders_first_1h: new Set(first1h.map((t) => t.trader)).size,
    uniq_traders_6h: new Set(last6h.map((t) => t.trader)).size,
    top5_buyer_share: div(sum(buyTotals.slice(0, 5)), sum(buyTotals)),
    new_buyer_rate_6h: newBuyers6h / 6,
    dev_sold_frac: dev === null || devBuys.length === 0 ? Number.NaN : div(devSellUsd, devBuyUsd),
    dev_sell_usd_log: dev === null ? Number.NaN : log1p10(devSellUsd),
    dev_sells_n: dev === null ? Number.NaN : devSells.length,
    dev_first_sell_h:
      dev === null ? Number.NaN : firstDevSell ? Math.min(72, Math.max(0, (firstDevSell.ts - createdAt) / H)) : -1,
    ret_since_open: div(pT0, pOpen) - 1,
    max_drawdown: maxDd,
    vol_realized_1h: realizedVol1h(priced, t0),
    minutes_since_last_trade: lastTrade ? (t0 - lastTrade.ts) / 60 : Number.NaN,
  };
}

/** Round to 6 dp; anything non-finite becomes NaN (missing). */
const clean = (v: number) => (Number.isFinite(v) ? roundDp(v) : Number.NaN);

export function computeFeatures(x: FeatureInput): FeatureVector {
  const raw = computeRaw(x);
  const byName = Object.fromEntries(F1_FEATURES.map((n) => [n, clean(raw[n])])) as Record<F1Feature, number>;
  return { fv: FEATURE_VERSION, names: F1_FEATURES, values: F1_FEATURES.map((n) => byName[n]), byName };
}

/** RFC 8785 canonical JSON of the vector: `{ name: value | null }` (NaN → null). */
export function featuresCanonicalJson(v: FeatureVector): string {
  const obj: Record<string, number | null> = {};
  v.names.forEach((n, i) => {
    const x = v.values[i];
    obj[n] = x === undefined || Number.isNaN(x) ? null : x;
  });
  return canonicalize(obj);
}

/** features_sha256: sha256 (hex) of the canonical JSON bytes. */
export async function featuresSha256(v: FeatureVector): Promise<string> {
  return sha256Hex(featuresCanonicalJson(v));
}

/** tokenInfo → literal signals: `gt_category_ids` contains "pump-fun"; `launchpad_details` is non-null. */
export function tokenSignalsOf(
  gtCategoryIds: readonly string[] | null | undefined,
  launchpadDetails: unknown,
): TokenSignals {
  return {
    gtCategoryPumpfun: (gtCategoryIds ?? []).includes("pump-fun") ? 1 : 0,
    launchpadDetailsPresent: launchpadDetails !== null && launchpadDetails !== undefined ? 1 : 0,
  };
}
