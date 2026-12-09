/**
 * Capped buy decisions for the Blink and the in-app buy (BUILD_SPEC §10, ADR 005, ADR 008). Pure: no I/O.
 *
 * - Sizing only through `sizeFromPrediction` (ADR 005), with the same inputs as the token page (the model's loss
 *   head p, its LGD / LGD_p90 / survivor loss, reserve_t0 and pool fee), so page S* = Blink S* = buy cap. A model without LGD_p90 (M0 rates) yields no S*, so no buy
 *   is offered at all: without S* there is no cap, and the server never builds an uncapped buy.
 * - Two limits (ADR 005 rev. 2): T = "max I can lose if it dies" (required, Tail(S*) ≤ T) and an optional
 *   B = "average loss I'm ok with" (EL(S*) ≤ B). The Blink's `budget` query param is T (backward compatible).
 * - The amount is S*(T, B) by default. An explicit amount above S* is refused, never silently built.
 * - Staleness: no buy when asOf − t0 > MAX_ESTIMATE_AGE_S (6 h, ADR 008): reserve_t0 and p are as of t0.
 * - Live drift: no buy when the live route prices the token at ≤ MARKET_DRIFT_MIN_RATIO × price_t0 (`marketDrift`).
 * - Shared HTTP schemas for `POST /api/buy/build` live here (both the Worker and the SPA import them).
 */
import { z } from "zod";
import { formatPctInt, formatPDeath, formatUsd } from "./format";
import type { HeadH } from "./records";
import {
  constantProductSlippage,
  isEstimateStale,
  MAX_ESTIMATE_AGE_S,
  S_MIN_USD,
  type SizingBinding,
  sizeFromPrediction,
} from "./sizing";
import { SLIPPAGE_CURVE_SIZES_USD } from "./slippage";
import { ESTIMATE_LABEL, HEAD_END_STATE, SIZING_UNAVAILABLE } from "./token-types";

/** Bounds (USD) of both limits, T and B, BUILD_SPEC §10.1. */
export const BUY_BUDGET_MIN_USD = 1;
export const BUY_BUDGET_MAX_USD = 1_000;
/** Blink buttons: max loss if it dies, T (USD). */
export const BLINK_BUDGETS_USD = [10, 25, 50] as const;
/** At or above this P(death) the action is disabled (BUILD_SPEC §10.1). */
export const BUY_P_DEATH_BLOCK = 0.95;
/** Jupiter slippage tolerance for capped buys (BUILD_SPEC §10.1). */
export const BUY_SLIPPAGE_BPS = 300;
export const LAMPORTS_PER_SOL = 1_000_000_000n;

export const NOT_ADVICE = "not financial advice";

/** Base58 public key shape (32–44 chars). The exact 32-byte check happens where Kit is available. */
export const Base58Pubkey = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 address");
/** A limit in USD (T or B), 1–1,000, from a query string (coerced). The page /size route and the Blink use it. */
export const BudgetUsd = z.coerce.number().finite().min(BUY_BUDGET_MIN_USD).max(BUY_BUDGET_MAX_USD);
/** The same bounds for a JSON body: a real number, no string coercion. */
export const BudgetUsdJson = z.number().finite().min(BUY_BUDGET_MIN_USD).max(BUY_BUDGET_MAX_USD);

/** The user's limits for a capped buy: T (max loss if it dies) and optional B (average loss). */
export type BuyLimits = { maxLossUsd: number; avgLossUsd: number | null };

export class BuyError extends Error {
  override name = "BuyError";
}

// ---------- quote (input) ----------

/** What a capped buy needs to know about a token. Produced from the token report's context (worker/token.ts). */
export const BuyQuote = z.strictObject({
  mint: Base58Pubkey,
  symbol: z.string().max(32).nullable(),
  pool: Base58Pubkey.nullable(),
  scope: z.strictObject({ in: z.boolean(), reason: z.string().max(200).nullable() }),
  /** The model's loss head (ADR 004 rule S1): its committed p and the model's losses; null without a forecast. */
  prediction: z
    .strictObject({
      h: z.union([z.literal(24), z.literal(72), z.literal(168)]),
      p: z.number().min(0).max(1),
      lgd: z.number().min(0).max(1),
      lgdP90: z.number().min(0).max(1).nullable(),
      survivorLoss: z.number().max(1),
      t0: z.number().int().nonnegative(),
      batchId: z.string().max(64).nullable(),
      modelHash: z.string().max(64).nullable(),
    })
    .nullable(),
  /** Pool market at t0, for the slippage terms of EL. */
  market: z
    .strictObject({
      reserveT0Usd: z.number().positive(),
      /** Token price (USD) at t0, for the live drift check (ADR 008). */
      priceT0Usd: z.number().positive(),
      fee: z.number().min(0).lt(1),
      feeAssumed: z.boolean(),
    })
    .nullable(),
  /** Why sizing is not defined even though a forecast exists (same text the token page shows); null otherwise. */
  sizingBlock: z.string().max(300).nullable(),
  /** Synthetic fixture data (MODE=fixtures). */
  synthetic: z.boolean(),
  /** Evaluation time (unix s) for the staleness rule: the clock, or the frozen pack's `now` in fixtures. */
  asOf: z.number().int().nonnegative(),
});
export type BuyQuote = z.infer<typeof BuyQuote>;

// ---------- decision ----------

export type BuyRefusalCode =
  | "out_of_scope"
  | "no_estimate"
  | "stale_estimate"
  | "too_risky"
  | "sizing_unavailable"
  | "no_size";

/** Lower-case first letter for the house voice (proper nouns like "Rug Actuary" stay as written). */
const lc = (s: string) => (s.startsWith("Rug Actuary") ? s : s.charAt(0).toLowerCase() + s.slice(1));

export type BuySizing = {
  h: HeadH;
  p: number;
  /** T: max loss if it dies. */
  maxLossUsd: number;
  /** B: average loss the user is ok with; null when not set. */
  avgLossUsd: number | null;
  /** The limit that stops S*. */
  binding: SizingBinding;
  sStar: number;
  el: number;
  tail: number;
  sCap: number;
  lossesAdjusted: boolean;
};

export type BuyDecision =
  | ({ ok: true } & BuySizing)
  | { ok: false; code: BuyRefusalCode; message: string; p: number | null; h: HeadH | null };

/** "P(dead at hour 72)" for the loss head. */
export const headLabel = (h: HeadH) => `P(${HEAD_END_STATE[h]})`;

/** True when P(death) is high enough that no buy is offered anywhere (Blink and page share this rule). */
export const isTooRisky = (p: number): boolean => p >= BUY_P_DEATH_BLOCK;

/** The one refusal text for `isTooRisky`, shown by the Blink and by the token page. */
export function tooRiskyMessage(h: HeadH, p: number): string {
  return `${headLabel(h)} is ${formatPDeath(p)}. At or above ${formatPctInt(BUY_P_DEATH_BLOCK)}, no buy is offered.`;
}

/** S*(T, B), EL(S*) and Tail(S*) for a quote, or why no capped buy is offered. */
export function decideBuy(quote: BuyQuote, limits: BuyLimits): BuyDecision {
  const t = BudgetUsd.safeParse(limits.maxLossUsd);
  if (!t.success) throw new BuyError(`max loss must be ${BUY_BUDGET_MIN_USD}–${BUY_BUDGET_MAX_USD} USD`);
  const b = limits.avgLossUsd === null ? null : BudgetUsd.safeParse(limits.avgLossUsd);
  if (b !== null && !b.success)
    throw new BuyError(`average loss must be ${BUY_BUDGET_MIN_USD}–${BUY_BUDGET_MAX_USD} USD`);
  const T = t.data;
  const B = b === null ? null : b.data;
  if (!quote.scope.in)
    return {
      ok: false,
      code: "out_of_scope",
      p: null,
      h: null,
      message: `${lc(quote.scope.reason ?? "outside model scope")}. No ${ESTIMATE_LABEL}, so no capped buy.`,
    };
  const pred = quote.prediction;
  if (!pred || !quote.market)
    return {
      ok: false,
      code: "no_estimate",
      p: null,
      h: null,
      message: `no committed ${ESTIMATE_LABEL} for this token yet, so no capped buy.`,
    };
  // reserve_t0 and p are as of t0; a long-tail pool moves within hours, so an old estimate cannot size a buy now.
  if (isEstimateStale(pred.t0, quote.asOf))
    return {
      ok: false,
      code: "stale_estimate",
      p: pred.p,
      h: pred.h,
      message: staleMessage(quote.asOf - pred.t0),
    };
  if (isTooRisky(pred.p))
    return { ok: false, code: "too_risky", p: pred.p, h: pred.h, message: tooRiskyMessage(pred.h, pred.p) };
  if (quote.sizingBlock !== null)
    return {
      ok: false,
      code: "sizing_unavailable",
      p: pred.p,
      h: pred.h,
      message: `${lc(quote.sizingBlock)} Without a size cap, no buy is offered.`,
    };
  const sizing = sizeFromPrediction(
    { p: pred.p, lgd: pred.lgd, lgdP90: pred.lgdP90, survivorLoss: pred.survivorLoss },
    { reserveT0Usd: quote.market.reserveT0Usd, tailLimitUsd: T, elLimitUsd: B, ...slippageOf(quote.market) },
    SLIPPAGE_CURVE_SIZES_USD,
  );
  if (!sizing)
    return {
      ok: false,
      code: "sizing_unavailable",
      p: pred.p,
      h: pred.h,
      message: `${lc(SIZING_UNAVAILABLE)}. Without a size cap, no buy is offered.`,
    };
  if (sizing.sStar < S_MIN_USD)
    return {
      ok: false,
      code: "no_size",
      p: pred.p,
      h: pred.h,
      message:
        sizing.binding === "el" && B !== null
          ? `no position fits a ${formatUsd(B)} average loss: even $1 has a higher expected loss.`
          : `no position fits a ${formatUsd(T)} max loss: even $1 would lose more if it dies.`,
    };
  return {
    ok: true,
    h: pred.h,
    p: pred.p,
    maxLossUsd: T,
    avgLossUsd: B,
    binding: sizing.binding,
    sStar: sizing.sStar,
    el: sizing.elAtSStar,
    tail: sizing.tailAtSStar,
    sCap: sizing.sCap,
    lossesAdjusted: sizing.lossesAdjusted,
  };
}

/** "the latest Rug Actuary estimate is 7 h old (limit 6 h) ..." for `stale_estimate`. */
export function staleMessage(ageS: number): string {
  const h = Math.floor(ageS / 3600);
  return (
    `the latest ${ESTIMATE_LABEL} is ${h} h old (limit ${MAX_ESTIMATE_AGE_S / 3600} h): ` +
    "the pool has moved since, so no capped buy."
  );
}

function slippageOf(m: NonNullable<BuyQuote["market"]>) {
  return constantProductSlippage(m.reserveT0Usd, m.fee);
}

// ---------- live drift (ADR 008) ----------

/** Refuse a buy when the live price (or reserve, when known) is at or below this share of its t0 value. */
export const MARKET_DRIFT_MIN_RATIO = 0.5;

export type MarketDriftInput = {
  priceT0Usd: number;
  reserveT0Usd: number;
  /** Jupiter route: lamports in and token base units out (ExactIn). */
  inLamports: bigint;
  outAmount: bigint;
  decimals: number;
  solPriceUsd: number;
  /** Live reserve (USD) when a source has it; null = not checked. */
  liveReserveUsd: number | null;
};

export type MarketDrift =
  | { ok: true; livePriceUsd: number; priceRatio: number }
  | { ok: false; livePriceUsd: number; priceRatio: number; message: string };

/**
 * Live price implied by the route: (lamports in × SOL/USD) / (tokens out). It includes the route's own slippage and
 * fees, so it reads slightly above the pool price, which only makes the check more lenient, never stricter.
 * Refused when ≤ 0.5 × price_t0, or when a live reserve is known and < 0.5 × reserve_t0: S* was sized on t0 numbers.
 */
export function marketDrift(x: MarketDriftInput): MarketDrift {
  const tokens = Number(x.outAmount) / 10 ** x.decimals;
  const usdIn = (Number(x.inLamports) / Number(LAMPORTS_PER_SOL)) * x.solPriceUsd;
  const livePriceUsd = tokens > 0 ? usdIn / tokens : Number.POSITIVE_INFINITY;
  const priceRatio = livePriceUsd / x.priceT0Usd;
  const moved = `so the max size, sized on the t0 numbers, no longer applies. no capped buy.`;
  if (!(priceRatio > MARKET_DRIFT_MIN_RATIO))
    return {
      ok: false,
      livePriceUsd,
      priceRatio,
      message: `the live price is ${formatPctInt(priceRatio)} of the price at the ${ESTIMATE_LABEL}'s t0, ${moved}`,
    };
  if (x.liveReserveUsd !== null && x.liveReserveUsd < MARKET_DRIFT_MIN_RATIO * x.reserveT0Usd)
    return {
      ok: false,
      livePriceUsd,
      priceRatio,
      message: `the pool's reserve fell below ${formatPctInt(MARKET_DRIFT_MIN_RATIO)} of its t0 value, ${moved}`,
    };
  return { ok: true, livePriceUsd, priceRatio };
}

// ---------- amount ----------

export type CappedAmount = { ok: true; amountUsd: number } | { ok: false; code: "above_cap"; message: string };

/** amount = S* when none is requested; a requested amount above S* is refused. */
export function capAmount(sStar: number, requestedUsd?: number): CappedAmount {
  if (!Number.isFinite(sStar) || sStar <= 0) throw new BuyError("S* must be > 0");
  if (requestedUsd === undefined) return { ok: true, amountUsd: sStar };
  if (!Number.isFinite(requestedUsd) || requestedUsd <= 0) throw new BuyError("amount must be > 0");
  if (requestedUsd > sStar)
    return {
      ok: false,
      code: "above_cap",
      message: `requested ${formatUsd(requestedUsd)} is above the cap of ${formatUsdCents(sStar)} for your limits.`,
    };
  return { ok: true, amountUsd: requestedUsd };
}

/** Lamports for a USD amount, rounded DOWN, so lamports × price ≤ amount (never above the cap). */
export function usdToLamports(amountUsd: number, solPriceUsd: number): bigint {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) throw new BuyError("amount must be > 0");
  if (!Number.isFinite(solPriceUsd) || solPriceUsd <= 0) throw new BuyError("SOL price must be > 0");
  // Integer micro-USD and nano-SOL math avoids float drift above the cap.
  const microUsd = BigInt(Math.floor(amountUsd * 1e6));
  const microUsdPerSol = BigInt(Math.ceil(solPriceUsd * 1e6));
  return (microUsd * LAMPORTS_PER_SOL) / microUsdPerSol;
}

/** USD value of lamports at a SOL price (for display and the cap assertion). */
export function lamportsToUsd(lamports: bigint, solPriceUsd: number): number {
  return (Number(lamports) / Number(LAMPORTS_PER_SOL)) * solPriceUsd;
}

/** `$73.40` — cents precision for caps and amounts (formatUsd rounds to dollars). */
export function formatUsdCents(v: number): string {
  if (!Number.isFinite(v)) return "—";
  if (v >= 10_000) return formatUsd(v);
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// ---------- copy ----------

/** "$50 max loss if it dies" plus ", $20 average loss" when B is set. */
export function limitsText(d: Pick<BuySizing, "maxLossUsd" | "avgLossUsd">): string {
  const t = `${formatUsd(d.maxLossUsd)} max loss if it dies`;
  return d.avgLossUsd === null ? t : `${t}, ${formatUsd(d.avgLossUsd)} average loss`;
}

/** Blink / summary line: P, S*, EL and Tail with the estimate label (BUILD_SPEC §10.1, BUILD_SPEC §16.2 rule 6). */
export function buySummary(d: Extract<BuyDecision, { ok: true }>): string {
  return (
    `${headLabel(d.h)} ${formatPDeath(d.p)} · max size for ${limitsText(d)}: ${formatUsdCents(d.sStar)} · ` +
    `expected loss ${formatUsdCents(d.el)} · in a bad death (90th pct) ≈ ${formatUsdCents(d.tail)}`
  );
}

/** Blink button: "$50 max loss if it dies · ape $51.53 (capped)". */
export function blinkButtonLabel(d: Extract<BuyDecision, { ok: true }>): string {
  return `${formatUsd(d.maxLossUsd)} max loss if it dies · ape ${formatUsdCents(d.sStar)} (capped)`;
}

export function buyConfirmMessage(d: Extract<BuyDecision, { ok: true }>, amountUsd: number): string {
  return (
    `capped at ${formatUsdCents(amountUsd)} for ${limitsText(d)}. ` +
    `expected loss ${formatUsdCents(d.el)}, in a bad death (90th pct) ≈ ${formatUsdCents(d.tail)}. ` +
    `${ESTIMATE_LABEL}, ${NOT_ADVICE}.`
  );
}

// ---------- HTTP schemas: POST /api/buy/build ----------

export const BuyBuildRequest = z.strictObject({
  mint: Base58Pubkey,
  account: Base58Pubkey,
  /** T: max loss if it dies (USD). */
  max_loss_usd: BudgetUsdJson,
  /** B: average loss the user is ok with (USD); omitted = not set. */
  avg_loss_usd: BudgetUsdJson.optional(),
  /** Optional explicit amount; refused when above S*. Default S*. */
  amount_usd: z.number().finite().positive().max(25_000).optional(),
});
export type BuyBuildRequest = z.infer<typeof BuyBuildRequest>;

export const BuyBuildResponse = z.strictObject({
  /** Base64 wire transaction, v0, UNSIGNED (fee payer = account). */
  transaction: z.string().min(1),
  message: z.string(),
  summary: z.strictObject({
    mint: Base58Pubkey,
    fee_payer: Base58Pubkey,
    max_loss_usd: z.number(),
    avg_loss_usd: z.number().nullable(),
    binding: z.enum(["tail", "el", "cap"]),
    s_star_usd: z.number(),
    amount_usd: z.number(),
    in_lamports: z.string().regex(/^\d+$/),
    sol_price_usd: z.number(),
    expected_out: z.string().regex(/^\d+$/),
    min_out: z.string().regex(/^\d+$/),
    slippage_bps: z.number().int(),
    p_death: z.number(),
    el_usd: z.number(),
    tail_usd: z.number(),
    memo: z.string(),
    compute_unit_limit: z.number().int().positive(),
    simulated_units: z.number().int().nonnegative().nullable(),
    last_valid_block_height: z.string().regex(/^\d+$/),
  }),
});
export type BuyBuildResponse = z.infer<typeof BuyBuildResponse>;

export const BuyErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
