/**
 * SOL/USD sanity for capped buys (ADR 008, security review M3). The lamports of a buy are amount / price, so a bad
 * price is a bad cap. Jupiter Price v3 is checked three ways before use:
 * 1. band: 20 < price < 2000 USD;
 * 2. recency: Jupiter's `blockId` within PRICE_MAX_LAG (≈ 40 min) of the chain tip. The docs call it "the Solana block at which
 *    the price was computed" without saying slot or block height, so either is accepted (getEpochInfo returns both);
 * 3. cross-check: within 3% of the latest CoinGecko SOL/USD the engine stored in D1 (`sol_price_snapshots`, written
 *    each collect cron; the web Worker never calls CoinGecko). No fresh reference row (≤ 35 min) means no buy.
 */
import type { SolPrice } from "@rug-actuary/solana";

export const SOL_PRICE_MIN_USD = 20;
export const SOL_PRICE_MAX_USD = 2_000;
export const SOL_PRICE_MAX_DIVERGENCE = 0.03;
/** The engine writes a row every ~15 min; 35 min tolerates one missed cron and keeps one feed recent. */
export const SOL_PRICE_REF_MAX_AGE_S = 2_100;
/**
 * ≈ 40 minutes of slots / blocks. Observed 11 Dec 2026: Jupiter advances `blockId`
 * only every ~25 minutes, so its lag to the tip routinely reaches ~3,800 slots; 1,500 refused valid prices. The
 * 3% cross-check against CoinGecko below is what bounds a bad price; this check only rejects a frozen feed.
 */
export const PRICE_MAX_LAG = 6_000;

export type ChainTip = { absoluteSlot: bigint; blockHeight: bigint };
export type ReferencePrice = { usd: number; observedAt: number };

export type PriceVerdict = { ok: true; usd: number; refUsd: number } | { ok: false; reason: string };

function fresh(blockId: number, tip: bigint): boolean {
  const lag = tip - BigInt(blockId);
  return lag >= -150n && lag <= BigInt(PRICE_MAX_LAG);
}

export function checkSolPrice(a: {
  jupiter: SolPrice;
  tip: ChainTip | null;
  reference: ReferencePrice | null;
  nowS: number;
}): PriceVerdict {
  const px = a.jupiter.usdPrice;
  if (!Number.isFinite(px) || px <= SOL_PRICE_MIN_USD || px >= SOL_PRICE_MAX_USD)
    return { ok: false, reason: "SOL price outside the sanity band" };
  if (a.jupiter.blockId !== null) {
    if (!a.tip) return { ok: false, reason: "chain tip unavailable" };
    if (!fresh(a.jupiter.blockId, a.tip.absoluteSlot) && !fresh(a.jupiter.blockId, a.tip.blockHeight))
      return { ok: false, reason: "SOL price is stale" };
  }
  const ref = a.reference;
  if (!ref || a.nowS - ref.observedAt > SOL_PRICE_REF_MAX_AGE_S || ref.observedAt > a.nowS + 60)
    return { ok: false, reason: "no recent reference SOL price" };
  if (Math.abs(px - ref.usd) / ref.usd > SOL_PRICE_MAX_DIVERGENCE)
    return { ok: false, reason: "SOL prices disagree by more than 3%" };
  return { ok: true, usd: px, refUsd: ref.usd };
}

/** Latest CoinGecko SOL/USD stored by the engine, or null. */
export async function latestReferencePrice(db: D1Database | undefined): Promise<ReferencePrice | null> {
  if (!db) return null;
  const row = await db
    .prepare("SELECT observed_at, usd FROM sol_price_snapshots ORDER BY observed_at DESC LIMIT 1")
    .first<{ observed_at: number; usd: number }>();
  if (!row || !Number.isFinite(row.usd) || row.usd <= 0) return null;
  return { usd: row.usd, observedAt: row.observed_at };
}
