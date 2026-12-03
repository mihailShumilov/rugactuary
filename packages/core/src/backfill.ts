/**
 * Backfill helpers (BUILD_SPEC §6.6 C, ADR 007). Pure: no I/O.
 *
 * Backfill rows are descriptive / training data only. They are never prediction records and never enter the
 * committed forward track record (protocol P1 §8). The rules here reconstruct the state of a past pool at a
 * decision point t0 from data with timestamp ≤ t0 only (trades with block_timestamp ≤ t0, hourly candles closed
 * at or before t0, liquidity events before t0). Labels use the L1 code (labels.ts `decideOutcome`) on OHLCV after
 * t0; the reserve at the window end is not observable for past windows, so a row that is not dead by price or
 * inactivity is "alive, reserve unobserved" in the L1-PI view and `unresolvable: reserve` under strict L1
 * (both are stored; ADR 007).
 */
import {
  computeFeatures,
  type FeatureInput,
  type FeatureVector,
  type LiquidityEvent,
  priceT0,
  type Trade,
  tradesUpTo,
} from "./features";
import {
  type Candle,
  decideOutcome,
  HOUR_S,
  type LabelOutcome,
  prepareSeries,
  RECHECK_TO_S,
  WINDOW_SETTLE_S,
  windowEnd,
} from "./labels";
import type { HeadH } from "./records";
import { checkScope, type QuoteKind, type ScopeReason } from "./scope";
import type { DecisionOffsetH } from "./versions";

/** Label view of backfill rows: L1 conditions 1 (price) and 3 (inactivity) only; reserve never observed. */
export const BACKFILL_LABEL_VARIANT = "L1-PI" as const;
/** Megafilter lists drained pools only while they are younger than about 7 days (ADR 001 §3). */
export const BACKFILL_MAX_LISTED_AGE_H = 156;

/**
 * Backfill decision time: the first full hour at or after created + offset. Hour alignment makes every hourly
 * candle used before t0 closed at or before t0 (no partial candle reaching past t0). The forward collector's t0 is
 * up to 30 min after due; the backfill t0 is 0–60 min after due (ADR 007).
 */
export function backfillT0(createdAt: number, offsetH: DecisionOffsetH): number {
  return Math.ceil((createdAt + offsetH * HOUR_S) / HOUR_S) * HOUR_S;
}

/** Hourly candles that closed at or before t0 (c + 1 h ≤ t0). */
export function candlesClosedBy(candles: readonly Candle[], t0: number): Candle[] {
  return candles.filter((c) => c.t + HOUR_S <= t0);
}

/**
 * OHLCV pre-screen (cost only): USD volume of the candles inside (t0 − 6 h, t0], from candles closed by t0.
 * With an hour-aligned t0 these are exactly the six candles c ∈ [t0 − 6 h, t0 − 1 h].
 */
export function candleVolume6h(candles: readonly Candle[], t0: number): number {
  return candlesClosedBy(candles, t0)
    .filter((c) => c.t >= t0 - 6 * HOUR_S)
    .reduce((a, c) => a + c.v, 0);
}

/** Point-in-time trade state at t0 (all inputs filtered to block_timestamp ≤ t0). */
export type PointInTimeState = {
  t0: number;
  /** Trades (anomalous included) in (t0 − 6 h, t0] (scope item 4). */
  trades6h: number;
  /** USD volume of all trades in (t0 − 6 h, t0]: exactly the F1 `vol_last_6h` sum, the measure the reserve proxy is
   * checked against on forward rows (calibrateReserveProxy agreement). */
  vol6hUsd: number;
  /** protocol §3 price_t0, null when no non-anomalous priced trade at or before t0. */
  priceT0: number | null;
  /** block_timestamp of the last trade at or before t0, null if none. */
  lastTradeTs: number | null;
};

export function pointInTimeState(trades: readonly Trade[], baseMint: string, t0: number): PointInTimeState {
  const upTo = tradesUpTo(trades, t0);
  const last6h = upTo.filter((t) => t.ts > t0 - 6 * HOUR_S);
  const vol6hUsd = last6h.reduce((a, t) => a + (t.volumeUsd ?? 0), 0);
  return {
    t0,
    trades6h: last6h.length,
    vol6hUsd,
    priceT0: priceT0(upTo, baseMint, t0),
    lastTradeTs: upTo.at(-1)?.ts ?? null,
  };
}

export type BackfillScopeReason = Exclude<ScopeReason, "reserve"> | "reserve_proxy";
export type BackfillScopeResult = { inScope: true; reason: null } | { inScope: false; reason: BackfillScopeReason };

/**
 * Scope at t0 for a past pool (protocol P1 §2 items 1–7 in order), with item 5 (observed reserve ≥ $25,000)
 * replaced by the declared proxy `vol6hUsd ≥ minVol6hUsd` (null = no proxy; item 5 is then not applied). The
 * reserve at a past t0 is not observable (ADR 001 §6), so a backfill row is never "in scope" in the P1 sense.
 */
export function backfillScope(x: {
  dex: string;
  quote: QuoteKind;
  baseMint: string;
  createdAt: number;
  state: PointInTimeState;
  minVol6hUsd: number | null;
}): BackfillScopeResult {
  const r = checkScope({
    dex: x.dex,
    quote: x.quote,
    baseMint: x.baseMint,
    createdAt: x.createdAt,
    t0: x.state.t0,
    trades6h: x.state.trades6h,
    reserveT0: Number.POSITIVE_INFINITY, // item 5 is replaced by the proxy below, at the same position
    priceT0: x.state.priceT0,
  });
  if (!r.inScope && (r.reason === "dex" || r.reason === "quote" || r.reason === "age" || r.reason === "activity"))
    return { inScope: false, reason: r.reason };
  if (x.minVol6hUsd !== null && !(x.state.vol6hUsd >= x.minVol6hUsd))
    return { inScope: false, reason: "reserve_proxy" };
  if (!r.inScope) return { inScope: false, reason: r.reason as Exclude<ScopeReason, "reserve"> };
  return { inScope: true, reason: null };
}

/**
 * F1 vector for a backfill row. Differences from forward rows, all declared in ADR 007: no `pools/multi` snapshot
 * exists for a past t0, so `reserveT0` is null and there are no decision snapshots (reserve_t0_log,
 * lp_removed_usd_frac and net_flow_6h_frac are NaN; reserve_growth is NaN except its definitional 1 at the 1 h
 * point); tokenInfo category/launchpad signals are current-state fields and are not used (NaN). The developer
 * address (the token deployer, immutable) is used.
 */
export function backfillFeatures(x: {
  t0: number;
  offsetH: DecisionOffsetH;
  createdAt: number;
  dex: string;
  quote: QuoteKind;
  baseMint: string;
  developer: string | null;
  trades: readonly Trade[];
  liquidityEvents: readonly LiquidityEvent[];
  liquidityComplete: boolean;
}): FeatureVector {
  const input: FeatureInput = {
    t0: x.t0,
    offsetH: x.offsetH,
    createdAt: x.createdAt,
    dex: x.dex,
    quote: x.quote,
    tokenSignals: null,
    baseMint: x.baseMint,
    developer: x.developer,
    reserveT0: null,
    trades: x.trades,
    liquidityEvents: x.liquidityEvents,
    liquidityComplete: x.liquidityComplete,
    snapshots: [],
  };
  return computeFeatures(input);
}

export type BackfillLabel =
  | { kind: "pending" }
  | {
      kind: "final";
      /** L1-PI view: dead by price / inactivity, otherwise alive (reserve unobserved), or unresolvable: ohlcv. */
      status: "dead" | "alive" | "unresolvable";
      /** What strict L1 would say without a reserve observation. */
      strictL1: "dead" | "unresolvable:reserve" | "unresolvable:ohlcv";
      outcome: LabelOutcome;
      e: number;
    };

/**
 * Label one backfill row with the L1 code. `s = t0` (there is no commit); e = floor_to_hour(t0 + H). `candles` is
 * the raw hourly series (any range); `fetchedAt` is when it was fetched: a row is labelled only when
 * fetchedAt ≥ e + 1 h (protocol §3: no attempt before e + 1 h), else it stays pending. `candles = null` means the
 * OHLCV attempt failed (HTTP error or schema): strict and L1-PI agree on `unresolvable: ohlcv`.
 */
export function labelBackfillRow(x: {
  h: HeadH;
  t0: number;
  priceRef: number;
  candles: readonly Candle[] | null;
  fetchedAt: number;
}): BackfillLabel {
  const e = windowEnd(x.t0, x.h);
  if (x.fetchedAt < e + HOUR_S) return { kind: "pending" };
  const series = x.candles === null ? null : prepareSeries(x.candles, e);
  const decision = decideOutcome({
    h: x.h,
    s: x.t0,
    priceRef: x.priceRef,
    reserveRef: 0, // unused: there is no end observation, so step 5 is never reached
    ohlcv: series === null ? { kind: "failed" } : { kind: "valid", series },
    end: null,
    recheck: null,
    // No observation will ever arrive for a past window: evaluate after every window has closed.
    now: e + RECHECK_TO_S + WINDOW_SETTLE_S,
  });
  if (decision.kind !== "final") throw new Error("backfill label must be final");
  const o = decision.outcome;
  if (o.status === "dead") return { kind: "final", status: "dead", strictL1: "dead", outcome: o, e };
  if (o.reason === "ohlcv")
    return { kind: "final", status: "unresolvable", strictL1: "unresolvable:ohlcv", outcome: o, e };
  return { kind: "final", status: "alive", strictL1: "unresolvable:reserve", outcome: o, e };
}

/** One forward decision-point snapshot for the proxy calibration (all fields observed at that t0). */
export type ProxySnapshot = {
  offsetH: number;
  reserveUsd: number | null;
  /** GeckoTerminal h6 volume in the pools/multi snapshot. */
  volH6: number | null;
  /** GeckoTerminal h6 transaction count in the snapshot. */
  txH6: number | null;
  /** Trade-sum 6 h volume (F1 vol_last_6h) of the same point; only in-scope forward points have features. */
  tradeVol6h: number | null;
};

export type ProxyOptions = {
  minReserveUsd: number;
  /** Scope item 4: passing snapshots must also have at least this many 6 h transactions. */
  minTrades6h: number;
  quantile: number;
  minN: number;
  /** Gate: share of passing snapshots with reserve >= minReserveUsd. */
  minPrecision: number;
  /** Gate: trade-sum / vol_h6 median must lie in [1 / maxRatio, maxRatio] on >= minAgreementN joined points. */
  maxRatio: number;
  minAgreementN: number;
};

export type OffsetProxy = {
  offsetH: number;
  ok: boolean;
  /** Why the offset has no usable proxy: too few reserve-qualified snapshots, low precision, or disagreement. */
  failure: "n" | "precision" | "agreement_n" | "agreement" | null;
  minVol6hUsd: number | null;
  nAbove: number;
  nBelow: number;
  recall: number | null;
  /** Among snapshots with vol_h6 >= threshold and tx_h6 >= minTrades6h: share with reserve >= minReserveUsd. */
  precision: number | null;
  nPass: number;
  agreement: { n: number; medianRatio: number | null; within2x: number | null };
};

const finite = (x: number | null): x is number => x !== null && Number.isFinite(x);

function median(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

/**
 * Data-driven reserve proxy (ADR 007), calibrated per decision offset on forward `pools/multi` snapshots, where
 * reserve, GeckoTerminal's h6 volume and h6 tx count are observed at the same t0. Threshold = lower empirical
 * `quantile` of the trade-sum 6 h volume among joined points (snapshot + F1 vector) with reserve >= `minReserveUsd`.
 * An offset is usable only if (a) at least minN such joined points exist, (b) precision >= minPrecision, and (c) on points with both measures the
 * trade-sum 6 h volume (what a backfill row can compute) agrees with vol_h6 (median ratio within maxRatio).
 */
export function calibrateReserveProxy(
  snaps: readonly ProxySnapshot[],
  offsets: readonly number[],
  o: ProxyOptions,
): OffsetProxy[] {
  return offsets.map((offsetH) => {
    const at = snaps.filter((s) => s.offsetH === offsetH && finite(s.reserveUsd) && finite(s.volH6));
    const above = at.filter((s) => (s.reserveUsd as number) >= o.minReserveUsd);
    const below = at.filter((s) => (s.reserveUsd as number) < o.minReserveUsd);
    const ratios = at
      .filter((s) => finite(s.tradeVol6h) && (s.volH6 as number) > 0)
      .map((s) => (s.tradeVol6h as number) / (s.volH6 as number));
    const agreement = {
      n: ratios.length,
      medianRatio: median(ratios),
      within2x: ratios.length ? ratios.filter((r) => r >= 0.5 && r <= 2).length / ratios.length : null,
    };
    // The threshold is calibrated on the measure a backfill row computes: the trade-sum 6 h volume (F1
    // vol_last_6h) of joined forward points with reserve >= minReserveUsd.
    const joined = above.filter((s) => finite(s.tradeVol6h));
    const base = { offsetH, nAbove: joined.length, nBelow: below.length, agreement };
    if (joined.length < o.minN)
      return { ...base, ok: false, failure: "n", minVol6hUsd: null, recall: null, precision: null, nPass: 0 };
    const vols = joined.map((s) => s.tradeVol6h as number).sort((a, b) => a - b);
    // Lower empirical quantile (type 1): an observed value, so the rule is reproducible from the data.
    const thr = vols[Math.max(0, Math.ceil(o.quantile * vols.length) - 1)] as number;
    // Precision needs below-threshold reserves too, which only snapshots have: vol_h6 stands in for the trade sum
    // there, which the agreement gate below checks.
    const passing = at.filter((s) => (s.volH6 as number) >= thr && (s.txH6 ?? 0) >= o.minTrades6h);
    const precision = passing.length
      ? passing.filter((s) => (s.reserveUsd as number) >= o.minReserveUsd).length / passing.length
      : 0;
    const recall = joined.filter((s) => (s.tradeVol6h as number) >= thr).length / joined.length;
    const m = agreement.medianRatio;
    const failure: OffsetProxy["failure"] =
      precision < o.minPrecision
        ? "precision"
        : agreement.n < o.minAgreementN
          ? "agreement_n"
          : m === null || m < 1 / o.maxRatio || m > o.maxRatio
            ? "agreement"
            : null;
    return { ...base, ok: failure === null, failure, minVol6hUsd: thr, recall, precision, nPass: passing.length };
  });
}

/**
 * Deterministic per-slice sample: rank candidates by sha256(`${seed}|${pool}`) (hex order) and keep the first n.
 * Independent of the order in which megafilter lists pools, so a re-run picks the same pools.
 */
export async function sampleBySeed(
  pools: readonly string[],
  seed: string,
  n: number,
  hash: (s: string) => Promise<string>,
): Promise<string[]> {
  const keyed = await Promise.all([...new Set(pools)].map(async (p) => ({ p, k: await hash(`${seed}|${p}`) })));
  keyed.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  return keyed.slice(0, Math.max(0, n)).map((x) => x.p);
}
