/**
 * Capped buy decisions for the Blink and the in-app buy (BUILD_SPEC §10, ADR 005, ADR 006). Pure: no I/O.
 *
 * - Sizing only through `sizeFromPrediction` (ADR 005). A model without LGD_p90 (M0 rates) yields no S*, so no buy
 *   is offered at all: without S* there is no cap, and the server never builds an uncapped buy.
 * - The amount is S*(B) by default. An explicit amount above S* is refused, never silently built.
 * - Shared HTTP schemas for `POST /api/buy/build` live here (both the Worker and the SPA import them).
 */
import { z } from "zod";
import { formatPctInt, formatUsd } from "./format";
import { constantProductSlippage, S_MIN_USD, sizeFromPrediction } from "./sizing";
import { SLIPPAGE_CURVE_SIZES_USD } from "./slippage";

/** Risk budget bounds (USD), BUILD_SPEC §10.1. */
export const BUY_BUDGET_MIN_USD = 1;
export const BUY_BUDGET_MAX_USD = 1_000;
/** Blink budget buttons (USD). */
export const BLINK_BUDGETS_USD = [10, 25, 50] as const;
/** At or above this P(death) the action is disabled (BUILD_SPEC §10.1). */
export const BUY_P_DEATH_BLOCK = 0.95;
/** Jupiter slippage tolerance for capped buys (BUILD_SPEC §10.1). */
export const BUY_SLIPPAGE_BPS = 300;
/** Head shown and used for sizing: dead at day 7. */
export const BUY_HEAD_H = 168;
/** A stored estimate older than this is not used for a buy (seconds). */
export const BUY_ESTIMATE_MAX_AGE_S = 24 * 3600;
export const LAMPORTS_PER_SOL = 1_000_000_000n;

export const ESTIMATE_LABEL = "Rug Actuary estimate";
export const NOT_ADVICE = "not financial advice";
export const OUT_OF_SAMPLE_NOTE = "7-day head not yet validated out of sample";
export const SIZING_UNAVAILABLE_COPY = "Sizing available with the first trained model";

/** Base58 public key shape (32–44 chars). The exact 32-byte check happens where Kit is available. */
export const Base58Pubkey = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 address");
export const BudgetUsd = z.coerce.number().finite().min(BUY_BUDGET_MIN_USD).max(BUY_BUDGET_MAX_USD);

export class BuyError extends Error {
  override name = "BuyError";
}

// ---------- quote (input) ----------

/** What a capped buy needs to know about a token. Produced by a quote source (D1, risk report or fixtures). */
export const BuyQuote = z.strictObject({
  mint: Base58Pubkey,
  symbol: z.string().max(32).nullable(),
  pool: Base58Pubkey.nullable(),
  scope: z.strictObject({ in: z.boolean(), reason: z.string().max(200).nullable() }),
  /** Head-168 prediction for the pool; null when none is current. */
  prediction: z
    .strictObject({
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
      fee: z.number().min(0).lt(1),
      feeAssumed: z.boolean(),
    })
    .nullable(),
  /** Synthetic fixture data (MODE=fixtures). */
  synthetic: z.boolean(),
});
export type BuyQuote = z.infer<typeof BuyQuote>;

// ---------- decision ----------

export type BuyRefusalCode = "out_of_scope" | "no_estimate" | "too_risky" | "sizing_unavailable" | "no_size";

export type BuySizing = {
  p: number;
  budgetUsd: number;
  sStar: number;
  el: number;
  tail: number;
  sCap: number;
  lossesAdjusted: boolean;
};

export type BuyDecision =
  | ({ ok: true } & BuySizing)
  | { ok: false; code: BuyRefusalCode; message: string; p: number | null };

/** S*(B), EL(S*) and Tail(S*) for a quote, or why no capped buy is offered. */
export function decideBuy(quote: BuyQuote, budgetUsd: number): BuyDecision {
  const b = BudgetUsd.safeParse(budgetUsd);
  if (!b.success) throw new BuyError(`budget must be ${BUY_BUDGET_MIN_USD}–${BUY_BUDGET_MAX_USD} USD`);
  if (!quote.scope.in)
    return {
      ok: false,
      code: "out_of_scope",
      p: null,
      message: `Out of scope${quote.scope.reason ? `: ${quote.scope.reason}` : ""}. No ${ESTIMATE_LABEL}, so no capped buy.`,
    };
  const pred = quote.prediction;
  if (!pred || !quote.market)
    return { ok: false, code: "no_estimate", p: null, message: `No current ${ESTIMATE_LABEL} for this token.` };
  if (pred.p >= BUY_P_DEATH_BLOCK)
    return {
      ok: false,
      code: "too_risky",
      p: pred.p,
      message: `P(dead at day 7) is ${formatPctInt(pred.p)}. At or above ${formatPctInt(BUY_P_DEATH_BLOCK)} no buy is offered.`,
    };
  const sizing = sizeFromPrediction(
    { p: pred.p, lgd: pred.lgd, lgdP90: pred.lgdP90, survivorLoss: pred.survivorLoss },
    { reserveT0Usd: quote.market.reserveT0Usd, budgetUsd: b.data, ...slippageOf(quote.market) },
    SLIPPAGE_CURVE_SIZES_USD,
  );
  if (!sizing)
    return {
      ok: false,
      code: "sizing_unavailable",
      p: pred.p,
      message: `${SIZING_UNAVAILABLE_COPY}. Without a size cap no buy is offered.`,
    };
  if (sizing.sStar < S_MIN_USD)
    return {
      ok: false,
      code: "no_size",
      p: pred.p,
      message: `No position fits a ${formatUsd(b.data)} risk budget: even $1 has a higher expected loss.`,
    };
  return {
    ok: true,
    p: pred.p,
    budgetUsd: b.data,
    sStar: sizing.sStar,
    el: sizing.elAtSStar,
    tail: sizing.tailAtSStar,
    sCap: sizing.sCap,
    lossesAdjusted: sizing.lossesAdjusted,
  };
}

function slippageOf(m: NonNullable<BuyQuote["market"]>) {
  return constantProductSlippage(m.reserveT0Usd, m.fee);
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
      message: `Requested ${formatUsd(requestedUsd)} is above the cap of ${formatUsdCents(sStar)} for this risk budget.`,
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

/** Blink / summary line: P, S*, EL and Tail with the estimate label (BUILD_SPEC §10.1, CLAUDE.md rule 6). */
export function buySummary(d: Extract<BuyDecision, { ok: true }>): string {
  return (
    `P(dead at day 7) ${formatPctInt(d.p)} · max size for ${formatUsd(d.budgetUsd)} risk: ${formatUsdCents(d.sStar)} · ` +
    `expected loss ${formatUsdCents(d.el)} · if it dies ≈ ${formatUsdCents(d.tail)}`
  );
}

export function buyConfirmMessage(d: Extract<BuyDecision, { ok: true }>, amountUsd: number): string {
  return (
    `Capped at ${formatUsdCents(amountUsd)} for a ${formatUsd(d.budgetUsd)} risk budget. ` +
    `Expected loss ${formatUsdCents(d.el)}, if it dies ≈ ${formatUsdCents(d.tail)}. ${ESTIMATE_LABEL}, ${NOT_ADVICE}.`
  );
}

// ---------- HTTP schemas: POST /api/buy/build ----------

export const BuyBuildRequest = z.strictObject({
  mint: Base58Pubkey,
  account: Base58Pubkey,
  budget_usd: BudgetUsd,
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
    budget_usd: z.number(),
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
