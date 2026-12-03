/**
 * Where a capped buy gets its numbers (BUILD_SPEC §10.1 step 2). One interface, three sources:
 * - fixtures: deterministic synthetic quotes, offline (MODE=fixtures);
 * - D1: the latest committed head-168 prediction for the token's tracked pool (interim live source). The table has
 *   no LGD_p90, which is also absent for the M0 rates model, so live sizing is unavailable until a trained model and
 *   the token risk report (M4) feed `BuyQuote.prediction.lgdP90`;
 * - any other source (e.g. the /api/token/:mint risk report) can implement `BuyQuoteSource` and replace D1.
 */
import {
  BUY_ESTIMATE_MAX_AGE_S,
  BUY_HEAD_H,
  BuyQuote,
  DEFAULT_POOL_FEE,
  isMajor,
  isScopeDex,
  poolFee,
  roundDp,
} from "@rug-actuary/core";
import { z } from "zod";

export interface BuyQuoteSource {
  quote(mint: string, nowS: number): Promise<BuyQuote>;
}

// ---------- fixtures ----------

/** FNV-1a 32-bit: deterministic per mint, no I/O. */
function fnv1a(s: string, salt: number): number {
  let h = (0x811c9dc5 ^ salt) >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h / 0xffffffff;
}

export const FIXTURE_BATCH_ID = "fixture-commit-0001";

/** Synthetic quote shaped like a trained model's (it has LGD_p90), labelled synthetic. Majors are out of scope. */
export function fixtureQuote(mint: string, nowS: number): BuyQuote {
  const u = (salt: number) => fnv1a(mint, salt);
  if (isMajor(mint))
    return BuyQuote.parse({
      mint,
      symbol: null,
      pool: null,
      scope: { in: false, reason: "major token" },
      prediction: null,
      market: null,
      synthetic: true,
    });
  const lgd = roundDp(0.78 + 0.17 * u(2), 4);
  return BuyQuote.parse({
    mint,
    symbol: `FX${Math.floor(u(9) * 900 + 100)}`,
    pool: null,
    scope: { in: true, reason: null },
    prediction: {
      p: roundDp(0.12 + 0.7 * u(1), 4),
      lgd,
      lgdP90: roundDp(Math.min(1, lgd + 0.06 + 0.04 * u(3)), 4),
      survivorLoss: roundDp(0.04 + 0.12 * u(4), 4),
      t0: nowS - 600,
      batchId: FIXTURE_BATCH_ID,
      modelHash: null,
    },
    market: { reserveT0Usd: Math.round(30_000 + 470_000 * u(5)), fee: DEFAULT_POOL_FEE.pumpswap, feeAssumed: true },
    synthetic: true,
  });
}

export const fixtureQuoteSource: BuyQuoteSource = { quote: async (mint, nowS) => fixtureQuote(mint, nowS) };

// ---------- D1 (interim live) ----------

const PoolRow = z.object({
  pool_address: z.string(),
  dex_id: z.string(),
  in_scope: z.number().int().nullable(),
  scope_reason: z.string().nullable(),
});
const PredRow = z.object({
  batch_id: z.string(),
  p_death: z.number(),
  el_frac: z.number(),
  lgd: z.number(),
  reserve_t0: z.number(),
  t0: z.number().int(),
  model_hash: z.string(),
});

const CACHE_TTL_S = 60;
const cache = new Map<string, { at: number; quote: BuyQuote }>();

export function d1QuoteSource(db: D1Database): BuyQuoteSource {
  return {
    async quote(mint, nowS) {
      const hit = cache.get(mint);
      if (hit && nowS - hit.at < CACHE_TTL_S) return hit.quote;
      const q = await readD1Quote(db, mint, nowS);
      if (cache.size >= 512) cache.delete(cache.keys().next().value as string);
      cache.set(mint, { at: nowS, quote: q });
      return q;
    },
  };
}

async function readD1Quote(db: D1Database, mint: string, nowS: number): Promise<BuyQuote> {
  const empty = { mint, symbol: null, prediction: null, market: null, synthetic: false };
  if (isMajor(mint)) return BuyQuote.parse({ ...empty, pool: null, scope: { in: false, reason: "major token" } });
  const poolRaw = await db
    .prepare(
      "SELECT pool_address, dex_id, in_scope, scope_reason FROM pools WHERE base_mint = ?1 ORDER BY in_scope DESC, first_seen_at DESC LIMIT 1",
    )
    .bind(mint)
    .first();
  if (!poolRaw) return BuyQuote.parse({ ...empty, pool: null, scope: { in: false, reason: "not a pool we track" } });
  const pool = PoolRow.parse(poolRaw);
  if (pool.in_scope !== 1)
    return BuyQuote.parse({
      ...empty,
      pool: pool.pool_address,
      scope: { in: false, reason: pool.scope_reason ?? "scope not decided yet" },
    });
  const predRaw = await db
    .prepare(
      "SELECT batch_id, p_death, el_frac, lgd, reserve_t0, t0, model_hash FROM predictions WHERE pool_address = ?1 AND h = ?2 AND status = 'committed' ORDER BY t0 DESC LIMIT 1",
    )
    .bind(pool.pool_address, BUY_HEAD_H)
    .first();
  const pred = predRaw ? PredRow.parse(predRaw) : null;
  const fresh = pred !== null && nowS - pred.t0 <= BUY_ESTIMATE_MAX_AGE_S && pred.reserve_t0 > 0;
  if (!pred || !fresh) return BuyQuote.parse({ ...empty, pool: pool.pool_address, scope: { in: true, reason: null } });
  // el_frac = p·LGD + (1−p)·Ls  ⇒  Ls = (el_frac − p·LGD) / (1 − p).
  const ls = pred.p_death < 1 ? (pred.el_frac - pred.p_death * pred.lgd) / (1 - pred.p_death) : 0;
  const fee = isScopeDex(pool.dex_id) ? poolFee(pool.dex_id, null) : null;
  return BuyQuote.parse({
    ...empty,
    pool: pool.pool_address,
    scope: { in: true, reason: null },
    prediction: {
      p: pred.p_death,
      lgd: pred.lgd,
      // Not stored per prediction, and null for M0 (rates) models: sizing stays unavailable (ADR 005).
      lgdP90: null,
      survivorLoss: Math.min(1, roundDp(ls)),
      t0: pred.t0,
      batchId: pred.batch_id,
      modelHash: pred.model_hash,
    },
    market: fee ? { reserveT0Usd: pred.reserve_t0, fee: fee.fee, feeAssumed: fee.feeAssumed } : null,
  });
}
