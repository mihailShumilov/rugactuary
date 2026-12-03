/**
 * Label L1 (protocol P1 §3). Pure: no I/O.
 *
 * Inputs are the committed prediction record (rounded `price_t0` / `reserve_t0`), the commit `block_time` s,
 * the OHLCV state of the row (a valid series, still pending, or failed after 3 attempts) and the collector's
 * reserve observations at the window end. `decideOutcome` applies the decision order 1–5 exactly and says
 * "wait" whenever a later observation could still change the outcome.
 *
 * Rounding: the rules use the values that go into the outcome record (protocol §2: "Label rules use the
 * committed, rounded values"): `end_price` rounded to 6 significant digits, `end_reserve_usd` and
 * `tail_volume_usd` to 6 decimals. Anyone can re-check a committed outcome from its own fields.
 */
import { z } from "zod";
import { type HeadH, type OutcomeInput, roundDp, roundSig } from "./records";

export const HOUR_S = 3600;
/** Inactivity: summed candle volume over the last I(H) hours below this is death (protocol §3 item 3). */
export const DUST_USD = 100;
export const PRICE_COLLAPSE_FRAC = 0.1;
export const RESERVE_FLOOR_USD = 2000;
export const RESERVE_COLLAPSE_FRAC = 0.15;
/** I(H) in hours. */
export const INACTIVITY_H: Readonly<Record<HeadH, number>> = { 24: 12, 72: 24, 168: 48 };
/** OHLCV attempts at about e + 1 h, e + 6 h, e + 24 h (protocol §3 step 3). */
export const OHLCV_ATTEMPT_OFFSETS_S = [HOUR_S, 6 * HOUR_S, 24 * HOUR_S] as const;
export const OHLCV_MAX_ATTEMPTS = OHLCV_ATTEMPT_OFFSETS_S.length;
/** Hourly cron jitter allowed on the gap between two attempts. */
export const OHLCV_GAP_TOLERANCE_S = 600;
/** `end` observation window [e, e + 2 h]; `recheck` window [e + 24 h, e + 26 h]. */
export const END_FROM_S = 0;
export const END_TO_S = 2 * HOUR_S;
export const RECHECK_FROM_S = 24 * HOUR_S;
export const RECHECK_TO_S = 26 * HOUR_S;
/**
 * A window counts as closed only this long after its end: the collector (every 15 min) records the fetch time
 * of a response, and writes it a few seconds later. The hourly resolver runs at :07, so it sees a window that
 * ended at :00 as closed one run later (one full collector tick of margin).
 */
export const WINDOW_SETTLE_S = 900;

export class LabelError extends Error {
  override name = "LabelError";
}

export const floorToHour = (t: number): number => Math.floor(t / HOUR_S) * HOUR_S;
/** e = floor_to_hour(s + H). */
export const windowEnd = (s: number, h: HeadH): number => floorToHour(s + h * HOUR_S);

// ---------- OHLCV ----------

/** One hourly candle. `t` is the candle start c; it covers [c, c + 1 h). */
export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };

const CandleTuple = z
  .array(z.union([z.number(), z.string()]))
  .min(6)
  .transform((xs) => xs.slice(0, 6).map(Number));

/** CoinGecko `ohlcv_list` (`[ts, o, h, l, c, v]`) → candles. Throws LabelError on a non-finite value. */
export function parseOhlcvList(list: unknown): Candle[] {
  const parsed = z.array(CandleTuple).safeParse(list);
  if (!parsed.success) throw new LabelError("ohlcv_list is not an array of 6-tuples");
  return parsed.data.map((xs) => {
    if (!xs.every(Number.isFinite)) throw new LabelError("ohlcv_list has a non-finite value");
    const [t, o, h, l, c, v] = xs as [number, number, number, number, number, number];
    if (!Number.isInteger(t) || t % HOUR_S !== 0) throw new LabelError("candle timestamp is not on the hour");
    return { t, o, h, l, c, v: Math.max(0, v) };
  });
}

/**
 * Protocol §3 price source: keep candles with c + 1 h ≤ e, sort ascending, fill every missing hour up to
 * c = e − 1 h with the previous close and volume 0 (carry-forward, ADR 001 §5). There is no lower bound: the
 * last close before s is carried forward. Returns null when no candle is usable (an empty series is never
 * valid: every in-scope pool traded before t0).
 */
export function prepareSeries(candles: readonly Candle[], e: number): Candle[] | null {
  const used = candles.filter((c) => c.t + HOUR_S <= e);
  if (used.length === 0) return null;
  const byT = new Map<number, Candle>();
  for (const c of used) if (!byT.has(c.t)) byT.set(c.t, c); // a duplicated timestamp keeps the first copy
  const first = Math.min(...byT.keys());
  const out: Candle[] = [];
  let last = byT.get(first) as Candle;
  for (let t = first; t <= e - HOUR_S; t += HOUR_S) {
    const c = byT.get(t);
    if (c) last = c;
    out.push(c ?? { t, o: last.c, h: last.c, l: last.c, c: last.c, v: 0 });
  }
  return out;
}

/**
 * Is an OHLCV attempt allowed now? Never before e + 1 h; attempt k at ≥ e + offset[k], and (after an outage) at
 * least the protocol gap after the previous attempt (5 h, then 18 h), so three attempts never bunch together.
 */
export function ohlcvAttemptDue(e: number, attempts: number, lastAttemptAt: number | null, now: number): boolean {
  if (attempts >= OHLCV_MAX_ATTEMPTS) return false;
  const offset = OHLCV_ATTEMPT_OFFSETS_S[attempts] as number;
  if (now < e + offset) return false;
  if (attempts === 0 || lastAttemptAt === null) return true;
  const gap = offset - (OHLCV_ATTEMPT_OFFSETS_S[attempts - 1] as number);
  return now - lastAttemptAt >= gap - OHLCV_GAP_TOLERANCE_S;
}

// ---------- decision ----------

export type ReserveObservation = { observedAt: number; present: boolean; reserveUsd: number | null };

export type OhlcvState =
  | { kind: "valid"; series: readonly Candle[] }
  | { kind: "pending" }
  /** No valid series after 3 attempts. */
  | { kind: "failed" };

export type LabelInput = {
  h: HeadH;
  /** block_time of the confirmed commit tx. */
  s: number;
  /** Committed `price_t0` (6 significant digits). */
  priceRef: number;
  /** Committed `reserve_t0`. */
  reserveRef: number;
  ohlcv: OhlcvState;
  /** First successful pools/multi response in [e, e + 2 h] (collector `end` row), if any. */
  end: ReserveObservation | null;
  /** First successful response in [e + 24 h, e + 26 h] (collector `recheck` row), if any. */
  recheck: ReserveObservation | null;
  now: number;
};

export type DeathReason = "price" | "reserve" | "delisted" | "inactive";

export type LabelOutcome = {
  status: "dead" | "alive" | "unresolvable";
  reason: "ohlcv" | "reserve" | null;
  deathTime: number | null;
  deathReason: DeathReason | null;
  /** Rounded to 6 significant digits; null without a valid series. */
  endPrice: number | null;
  endPriceRatio: number | null;
  /** 1 − end_price_ratio clipped to [0, 1] (derived; not in the outcome record). */
  lossFrac: number | null;
  endReserveUsd: number | null;
  tailVolumeUsd: number | null;
  reserveObservedAt: number | null;
};

export type Decision =
  | { kind: "final"; outcome: LabelOutcome }
  | { kind: "wait"; waitingFor: "ohlcv" | "end_observation" | "recheck" };

const DEATH_ORDER: readonly DeathReason[] = ["price", "reserve", "delisted", "inactive"];

/**
 * Thresholds on the decimal grid of the compared values: `price_ref` has 6 significant digits, so 0.1 × price_ref
 * is exact at 7; `reserve_ref` has 6 decimals, so 0.15 × reserve_ref is exact at 8. Rounding removes the binary
 * float error (0.1 × 0.125102 = 0.012510199999999999 would otherwise label 0.0125102 alive).
 */
export const priceThreshold = (priceRef: number) => roundSig(PRICE_COLLAPSE_FRAC * priceRef, 7);
export const reserveThreshold = (reserveRef: number) =>
  Math.max(RESERVE_FLOOR_USD, roundDp(RESERVE_COLLAPSE_FRAC * reserveRef, 8));

type SeriesFacts = {
  endPrice: number;
  tailVolume: number;
  priceDead: boolean;
  inactive: boolean;
  priceDeathTime: number | null;
};

function seriesFacts(series: readonly Candle[], e: number, i: LabelInput): SeriesFacts {
  const last = series.at(-1);
  if (!last || last.t !== e - HOUR_S) throw new LabelError("series must end at c = e − 1 h");
  const endPrice = roundSig(last.c);
  const from = e - INACTIVITY_H[i.h] * HOUR_S;
  const tailVolume = roundDp(series.filter((c) => c.t >= from).reduce((acc, c) => acc + c.v, 0));
  const thr = priceThreshold(i.priceRef);
  const priceDead = endPrice <= thr;
  // Earliest candle end c + 1 h in (s, e] from which every later used close is ≤ threshold.
  let priceDeathTime: number | null = null;
  if (priceDead) {
    for (let k = series.length - 1; k >= 0; k--) {
      const c = series[k] as Candle;
      if (c.t + HOUR_S <= i.s || roundSig(c.c) > thr) break;
      priceDeathTime = c.t + HOUR_S;
    }
  }
  return { endPrice, tailVolume, priceDead, inactive: tailVolume < DUST_USD, priceDeathTime };
}

/** Observation inside its protocol window; anything else is treated as never observed. */
function inWindow(o: ReserveObservation | null, e: number, from: number, to: number): ReserveObservation | null {
  return o !== null && o.observedAt >= e + from && o.observedAt <= e + to ? o : null;
}

/** death_reason = the condition with the earliest death_time; ties in the order price, reserve, delisted, inactive. */
function pickDeath(c: Partial<Record<DeathReason, number>>): { deathReason: DeathReason; deathTime: number } {
  let best: { deathReason: DeathReason; deathTime: number } | null = null;
  for (const r of DEATH_ORDER) {
    const t = c[r];
    if (t !== undefined && (best === null || t < best.deathTime)) best = { deathReason: r, deathTime: t };
  }
  if (!best) throw new LabelError("dead without a condition");
  return best;
}

/** Apply protocol P1 §3 (decision order 1–5) to one committed record. */
export function decideOutcome(i: LabelInput): Decision {
  if (!(i.priceRef > 0) || !(i.reserveRef >= 0)) throw new LabelError("invalid reference values");
  const e = windowEnd(i.s, i.h);
  const end = inWindow(i.end, e, END_FROM_S, END_TO_S);
  const recheck = inWindow(i.recheck, e, RECHECK_FROM_S, RECHECK_TO_S);
  const endClosed = i.now >= e + END_TO_S + WINDOW_SETTLE_S;
  const recheckClosed = i.now >= e + RECHECK_TO_S + WINDOW_SETTLE_S;

  const facts = i.ohlcv.kind === "valid" ? seriesFacts(i.ohlcv.series, e, i) : null;
  const endReserve =
    end?.present && end.reserveUsd !== null && Number.isFinite(end.reserveUsd) ? roundDp(end.reserveUsd) : null;
  const endPriceRatio = facts ? roundDp(facts.endPrice / i.priceRef) : null;
  const base = {
    endPrice: facts?.endPrice ?? null,
    endPriceRatio,
    lossFrac: endPriceRatio === null ? null : roundDp(Math.min(1, Math.max(0, 1 - endPriceRatio))),
    endReserveUsd: endReserve,
    tailVolumeUsd: facts?.tailVolume ?? null,
    reserveObservedAt: end?.observedAt ?? null,
  };
  const final = (o: Pick<LabelOutcome, "status" | "reason" | "deathTime" | "deathReason">): Decision => ({
    kind: "final",
    outcome: { ...base, ...o },
  });
  const dead = (c: Partial<Record<DeathReason, number>>) => final({ status: "dead", reason: null, ...pickDeath(c) });

  // 1. Price or inactivity, whatever the reserve. Reserve/delisted death times are e, never earlier than the
  //    price time (≤ e, wins ties) or the inactivity time (e − I(H) < e), so they cannot change death_reason here.
  if (facts && (facts.priceDead || facts.inactive)) {
    const c: Partial<Record<DeathReason, number>> = {};
    if (facts.priceDead) c.price = facts.priceDeathTime ?? e;
    if (facts.inactive) c.inactive = Math.max(e - INACTIVITY_H[i.h] * HOUR_S, i.s);
    return dead(c);
  }
  // A series still to come could make step 1 apply: nothing below may be decided yet.
  if (i.ohlcv.kind === "pending") return { kind: "wait", waitingFor: "ohlcv" };

  // 2. Delisted: the first successful response in [e, e + 2 h] and a second one in [e + 24 h, e + 26 h] omit the pool.
  if (end === null && !endClosed) return { kind: "wait", waitingFor: "end_observation" };
  if (end !== null && !end.present) {
    if (recheck === null && !recheckClosed) return { kind: "wait", waitingFor: "recheck" };
    if (recheck !== null && !recheck.present) return dead({ delisted: e });
  }

  // 3. OHLCV unavailable.
  if (!facts) return final({ status: "unresolvable", reason: "ohlcv", deathTime: null, deathReason: null });

  // 4. Reserve unavailable: no response in [e, e + 2 h], pool omitted there, or a non-numeric reserve.
  if (endReserve === null)
    return final({ status: "unresolvable", reason: "reserve", deathTime: null, deathReason: null });

  // 5. Reserve.
  if (endReserve <= reserveThreshold(i.reserveRef)) return dead({ reserve: e });
  return final({ status: "alive", reason: null, deathTime: null, deathReason: null });
}

/** Outcome record input (records.ts `buildOutcomeRecord`) for a final decision. */
export function outcomeInput(predictionId: string, o: LabelOutcome): OutcomeInput {
  return {
    predictionId,
    status: o.status,
    reason: o.reason,
    deathTime: o.deathTime,
    deathReason: o.deathReason,
    endPrice: o.endPrice,
    endPriceRatio: o.endPriceRatio,
    endReserveUsd: o.endReserveUsd,
    tailVolumeUsd: o.tailVolumeUsd,
    reserveObservedAt: o.reserveObservedAt,
  };
}
