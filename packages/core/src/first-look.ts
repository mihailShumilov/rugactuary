/**
 * First look (not committed): live facts for a token we do not forecast (yet), from one CoinGecko `tokenTopPools`
 * call, plus what our own scope rules (protocol P1 §2, ./scope.ts) say about its pool right now and when the first
 * committed forecast could happen. Pure: no I/O.
 *
 * Nothing here is a forecast. The scope checklist reads GeckoTerminal's rolling counters, not the trades the protocol
 * counts at t0, so the activity item is "about" and the whole checklist is never an exact scope verdict. The cohort
 * base rate is what happened to pools we forecast at hour 1, not a number for this token.
 */
import { z } from "zod";
import { formatUsd } from "./format";
import {
  isMajor,
  isScopeDex,
  MAX_AGE_H,
  MIN_AGE_H,
  MIN_RESERVE_USD,
  MIN_TRADES_6H,
  USDC_MINT,
  WSOL_MINT,
} from "./scope";
import { ESTIMATE_LABEL, TokenMode } from "./token-types";
import { DECISION_OFFSETS_H, type DecisionOffsetH } from "./versions";

const UnixSeconds = z.number().int().nonnegative();
const Count = z.number().int().nonnegative();
const Usd = z.number().nonnegative();
const Address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 address");
const Offset = z.union(DECISION_OFFSETS_H.map((h) => z.literal(h)));

export const FIRST_LOOK_ATTRIBUTION = "Data provided by CoinGecko · On-chain data provided by GeckoTerminal";
export const FIRST_LOOK_NOTE =
  "first look: live pool facts and our scope rules, not a forecast. not committed on Solana, not in the track record.";
export const BASE_RATE_NOTE = "what happened to pools we forecast at hour 1, not a forecast for this token";
/** Base rate offset and head: resolved 24 h records committed at the 1 h decision point. */
export const BASE_RATE_OFFSET_H = 1;
export const BASE_RATE_HEAD_H = 24;
/** Below this many resolved records the rate is not shown (same floor as cohort cells). */
export const BASE_RATE_MIN_N = 30;
/** How many pools of the token the first look lists (top first). */
export const FIRST_LOOK_MAX_POOLS = 3;

/** One pool of the token, as the engine parsed it from `tokenTopPools` (strings → numbers). */
export const FirstLookPool = z.strictObject({
  address: Address,
  /** CoinGecko dex id, e.g. `pumpswap`, `meteora-damm-v2`, `pump-fun`, `raydium`. */
  dex: z.string().regex(/^[a-z0-9-]{1,64}$/),
  quote_mint: Address.nullable(),
  quote_symbol: z.string().max(32).nullable(),
  created_at: UnixSeconds,
  reserve_usd: Usd.nullable(),
  price_usd: Usd.nullable(),
  /** GeckoTerminal rolling counters (buys + sells) and USD volume over the last 1 h / 6 h. */
  tx_h1: Count.nullable(),
  tx_h6: Count.nullable(),
  vol_h1_usd: Usd.nullable(),
  vol_h6_usd: Usd.nullable(),
});
export type FirstLookPool = z.infer<typeof FirstLookPool>;

/** Engine RPC answer (`EngineRpc.firstLook`): the token's top pools on any DEX, base token = the mint. */
export const FirstLookSnapshot = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    fetched_at: UnixSeconds,
    pools: z.array(FirstLookPool).min(1).max(FIRST_LOOK_MAX_POOLS),
  }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(["budget", "unavailable", "not_found"]) }),
]);
export type FirstLookSnapshot = z.infer<typeof FirstLookSnapshot>;

export const CheckItem = z.enum(["dex", "quote", "age", "activity", "reserve", "major", "price"]);
export type CheckItem = z.infer<typeof CheckItem>;
/** pending = cannot be decided before the decision point (age, or counters still filling up). */
export const CheckStatus = z.enum(["pass", "fail", "unknown", "pending"]);
export type CheckStatus = z.infer<typeof CheckStatus>;

export const ScopeCheck = z.strictObject({
  item: CheckItem,
  label: z.string(),
  status: CheckStatus,
  /** True when the item is read from GeckoTerminal counters, not the way the protocol measures it at t0. */
  approx: z.boolean(),
  detail: z.string(),
});
export type ScopeCheck = z.infer<typeof ScopeCheck>;

export const FirstLookVerdict = z.enum(["on_track", "not_yet", "out_of_scope"]);
export type FirstLookVerdict = z.infer<typeof FirstLookVerdict>;

export const FirstLookAssessment = z.strictObject({
  age_s: Count,
  first_point_at: UnixSeconds,
  /** Next decision point still ahead (1/6/24/72 h after pool creation); null once the 72 h point has passed. */
  next_point: z.strictObject({ offset_h: Offset, at: UnixSeconds }).nullable(),
  checks: z.array(ScopeCheck).length(7),
  verdict: FirstLookVerdict,
  verdict_text: z.string(),
});
export type FirstLookAssessment = z.infer<typeof FirstLookAssessment>;

export const FirstLookBaseRate = z.strictObject({
  offset_h: z.literal(BASE_RATE_OFFSET_H),
  h: z.literal(BASE_RATE_HEAD_H),
  n: Count,
  dead: Count,
  /** dead / n, null below BASE_RATE_MIN_N. */
  rate: z.number().min(0).max(1).nullable(),
  min_n: z.literal(BASE_RATE_MIN_N),
  label: z.literal(ESTIMATE_LABEL),
  note: z.literal(BASE_RATE_NOTE),
});
export type FirstLookBaseRate = z.infer<typeof FirstLookBaseRate>;

export const FirstLookResponse = z.strictObject({
  mint: Address,
  generated_at: UnixSeconds,
  mode: TokenMode,
  /** Fixtures mode: an invented pool built from the demo pack, not read from CoinGecko. */
  synthetic: z.boolean(),
  committed: z.literal(false),
  fetched_at: UnixSeconds,
  /** The pool the checklist is about: the first pool on a scope DEX, else the top pool. */
  pool: FirstLookPool,
  other_pools: z.array(FirstLookPool).max(FIRST_LOOK_MAX_POOLS - 1),
  assessment: FirstLookAssessment,
  base_rate: FirstLookBaseRate,
  note: z.literal(FIRST_LOOK_NOTE),
  attribution: z.literal(FIRST_LOOK_ATTRIBUTION),
});
export type FirstLookResponse = z.infer<typeof FirstLookResponse>;

/** The pool the first look is about: the first one on a scope DEX (top-pools order), else the top one. */
export function primaryPool<T extends { dex: string }>(pools: readonly T[]): { pool: T; others: T[] } | null {
  const i = Math.max(
    0,
    pools.findIndex((p) => isScopeDex(p.dex)),
  );
  const pool = pools[i];
  if (pool === undefined) return null;
  return { pool, others: pools.filter((_, j) => j !== i) };
}

/** Decision points of a pool: creation + 1/6/24/72 h. */
export function decisionPoints(createdAt: number): { offset_h: DecisionOffsetH; at: number }[] {
  return DECISION_OFFSETS_H.map((h) => ({ offset_h: h, at: createdAt + h * 3600 }));
}

const hhmm = (unix: number) => `${new Date(unix * 1000).toISOString().slice(11, 16)} UTC`;
const DEX_NAMES = "PumpSwap and Meteora DAMM v2";

/**
 * Scope checklist and timing for one pool at `now` (protocol P1 §2 items 1–7, in protocol order). Items read from the
 * live snapshot can still change before the decision point, so "fail" on reserve / activity means "on current
 * numbers", and the verdict never claims what the scope check at t0 will say.
 */
export function assessFirstLook(pool: FirstLookPool, mint: string, now: number): FirstLookAssessment {
  const age = Math.max(0, now - pool.created_at);
  const ageH = age / 3600;
  const points = decisionPoints(pool.created_at);
  const next = points.find((p) => p.at > now) ?? null;
  const beforeFirst = ageH < MIN_AGE_H;
  const firstAt = points[0]?.at ?? pool.created_at + 3600;

  const dexOk = isScopeDex(pool.dex);
  const quoteKnown = pool.quote_mint === WSOL_MINT || pool.quote_mint === USDC_MINT;
  const tx6 = pool.tx_h6;
  const checks: ScopeCheck[] = [
    {
      item: "dex",
      label: "pool on PumpSwap or Meteora DAMM v2",
      status: dexOk ? "pass" : "fail",
      approx: false,
      detail: dexOk ? pool.dex : `${pool.dex}: we only forecast ${DEX_NAMES} pools`,
    },
    {
      item: "quote",
      label: "quote is SOL, USDC or a tokenized stock",
      status: quoteKnown ? "pass" : "unknown",
      approx: false,
      detail: quoteKnown
        ? (pool.quote_symbol ?? (pool.quote_mint === WSOL_MINT ? "SOL" : "USDC"))
        : `${pool.quote_symbol ?? "unknown quote"}: tokenized-stock quotes are checked when we discover the pool`,
    },
    {
      item: "age",
      label: `pool between ${MIN_AGE_H} h and ${MAX_AGE_H / 24} days old`,
      status: beforeFirst ? "pending" : ageH <= MAX_AGE_H ? "pass" : "fail",
      approx: false,
      detail: beforeFirst ? `turns ${MIN_AGE_H} h old at ${hhmm(firstAt)}` : `${formatAge(age)} old`,
    },
    {
      item: "activity",
      label: `at least ${MIN_TRADES_6H} trades in the 6 h before the decision point`,
      status: tx6 === null ? "unknown" : tx6 >= MIN_TRADES_6H ? "pass" : beforeFirst ? "pending" : "fail",
      approx: true,
      detail:
        tx6 === null
          ? "no trade counter in the snapshot"
          : `about ${tx6.toLocaleString("en-US")} trades in the last 6 h (GeckoTerminal counter; we count trades ourselves at the decision point)`,
    },
    {
      item: "reserve",
      label: `reserve of at least ${formatUsd(MIN_RESERVE_USD)}`,
      status: pool.reserve_usd === null ? "unknown" : pool.reserve_usd >= MIN_RESERVE_USD ? "pass" : "fail",
      approx: false,
      detail:
        pool.reserve_usd === null
          ? "no reserve in the snapshot"
          : `${formatUsd(pool.reserve_usd)} now; read again at the decision point`,
    },
    {
      item: "major",
      label: "not a major token (SOL, USDC, JUP, BONK…)",
      status: isMajor(mint) ? "fail" : "pass",
      approx: false,
      detail: isMajor(mint) ? "major token, not a long-tail token" : "long-tail token",
    },
    {
      item: "price",
      label: "a usable trade price",
      status: pool.price_usd !== null && pool.price_usd > 0 ? "pass" : "unknown",
      approx: true,
      detail:
        pool.price_usd !== null && pool.price_usd > 0
          ? "GeckoTerminal has a price; we take ours from the last non-anomalous trade"
          : "no price in the snapshot yet",
    },
  ];

  const failed = (item: CheckItem) => checks.some((c) => c.item === item && c.status === "fail");
  let verdict: FirstLookVerdict;
  let text: string;
  if (failed("dex")) {
    verdict = "out_of_scope";
    text = `we only forecast ${DEX_NAMES} pools. if the token moves to one (e.g. graduates from the pump.fun bonding curve to PumpSwap), that pool gets its own clock.`;
  } else if (failed("major")) {
    verdict = "out_of_scope";
    text = "major tokens are outside the model's scope.";
  } else if (next === null || failed("age")) {
    verdict = "out_of_scope";
    text = "this pool is past its last decision point (72 h), so it will not get a first forecast.";
  } else if (failed("reserve") || failed("activity")) {
    verdict = "not_yet";
    text = `on current numbers this pool would be skipped at the ${next.offset_h} h decision point (${hhmm(next.at)}). numbers can still change before then.`;
  } else {
    verdict = "on_track";
    text = `if it still passes at ${hhmm(next.at)} (hour ${next.offset_h}) and our collector has picked the pool up, a forecast is committed on Solana then.`;
  }
  return {
    age_s: age,
    first_point_at: firstAt,
    next_point: next,
    checks,
    verdict,
    verdict_text: text,
  };
}

/** "12 min", "3 h 05 min", "2 d 4 h". */
export function formatAge(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${String(m % 60).padStart(2, "0")} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/** Share of resolved 24 h records committed at hour 1 that ended dead; no rate below BASE_RATE_MIN_N. */
export function baseRateOf(counts: { n: number; dead: number }): FirstLookBaseRate {
  const n = Math.max(0, Math.floor(counts.n));
  const dead = Math.min(n, Math.max(0, Math.floor(counts.dead)));
  return {
    offset_h: BASE_RATE_OFFSET_H,
    h: BASE_RATE_HEAD_H,
    n,
    dead,
    rate: n >= BASE_RATE_MIN_N ? dead / n : null,
    min_n: BASE_RATE_MIN_N,
    label: ESTIMATE_LABEL,
    note: BASE_RATE_NOTE,
  };
}
