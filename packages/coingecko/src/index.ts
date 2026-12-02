/**
 * The ONLY CoinGecko client in the codebase (golden rule 1).
 * Every request: Zod params → cache → CoinGeckoGate.acquire → fetch → gate.record → raw to R2 → Zod parse.
 */
export const CG_BASE_URL = "https://pro-api.coingecko.com/api/v3";
export const CG_KEY_HEADER = "x-cg-pro-api-key";
export const CG_NETWORK = "solana";

export const CG_CATEGORIES = ["probe", "backfill", "collector", "resolver", "ui"] as const;
export type CgCategory = (typeof CG_CATEGORIES)[number];

export { cacheKey, canonicalQuery, type QueryValue } from "./cache-key";
export { AuthError, BudgetExceeded, SchemaMismatch } from "./errors";
