/**
 * The ONLY CoinGecko client in the codebase (golden rule 1).
 * Every request: Zod params → cache → CoinGeckoGate.acquire → fetch → gate.record → raw to R2 → Zod parse.
 */
export const CG_BASE_URL = "https://pro-api.coingecko.com/api/v3";
export const CG_KEY_HEADER = "x-cg-pro-api-key";
export const CG_NETWORK = "solana";

export const CG_CATEGORIES = ["probe", "backfill", "collector", "resolver", "ui", "ui_first_look"] as const;
export type CgCategory = (typeof CG_CATEGORIES)[number];

export { cacheKey, canonicalQuery, type QueryValue } from "./cache-key";
export {
  type AcquireResult,
  type ClientOptions,
  type CoinGeckoClient,
  createCoinGeckoClient,
  type Gate,
  type RawStore,
  type RequestMeta,
} from "./client";
export { B58, ENDPOINT_NAMES, ENDPOINTS, type EndpointName, type EndpointParams } from "./endpoints";
export { AuthError, BudgetExceeded, CoinGeckoHttpError, SchemaMismatch } from "./errors";
export { LocalGate } from "./local-gate";
