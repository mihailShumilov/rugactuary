/**
 * Shared capped-buy pipeline for the Blink POST and POST /api/buy/build (BUILD_SPEC §10.1–10.2, ADR 008):
 *   quote → decideBuy (S* via sizeFromPrediction) → amount = S* (or a requested amount ≤ S*) → lamports (rounded down)
 *   → Jupiter /build → validate → live drift check (price vs price_t0) → assemble v0 + Memo → simulate
 *   → UNSIGNED base64.
 * Never signs. Never builds above S*. Refuses when no S* exists (M0 models, out of scope, p ≥ 0.95).
 */
import {
  BUY_SLIPPAGE_BPS,
  type BuyDecision,
  type BuyLimits,
  type BuyQuote,
  buyConfirmMessage,
  capAmount,
  decideBuy,
  lamportsToUsd,
  marketDrift,
  usdToLamports,
} from "@rug-actuary/core";
import {
  type BuyRpc,
  BuySimulationFailed,
  buildCappedBuy,
  buyMemo,
  createJupiterClient,
  InvalidSwapBuild,
  type JupiterBuildResponse,
  type JupiterClient,
  JupiterError,
  readMintDecimals,
  type SolPrice,
  TransactionTooLarge,
} from "@rug-actuary/solana";
import { type Address, address, createSolanaRpc, type GetEpochInfoApi, isAddress, type Rpc } from "@solana/kit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { clientDailyKey, consumeDailyBudget, dailyBudgetLeft } from "./guards";
import { checkSolPrice, latestReferencePrice, type ReferencePrice } from "./sol-price-check";
import { buyQuoteFor, TokenApiFailure } from "./token";

export { allowedByLimiter } from "./guards";

/** Helius RPC used server-side for a build: ALTs, balances, simulation, chain tip for the price recency check. */
export type ServerBuyRpc = BuyRpc & Rpc<GetEpochInfoApi>;

/** Bindings the M5 routes need. Secrets come from `wrangler secret put`; never echoed. */
export type BuyBindings = {
  MODE: string;
  MODEL_HASH?: string;
  PUBLIC_BASE_URL?: string;
  HELIUS_RPC_URL?: string;
  JUPITER_API_KEY?: string;
  /** HMAC key for the per-client daily sub-cap (`wrangler secret put IP_HASH_SECRET`). Absent = sub-cap off. */
  IP_HASH_SECRET?: string;
  DB?: D1Database;
  PUBLIC?: R2Bucket;
  ASSETS?: Fetcher;
  COMMITTER_ADDRESS?: string;
  /** Per-IP limit for tx building (Blink POST, /api/buy/build). Absent in fixtures/tests. */
  BUY_LIMITER?: RateLimit;
  /** Per-IP limit for the /api/rpc proxy. Absent in fixtures/tests. */
  RPC_LIMITER?: RateLimit;
};

export class BuyFailure extends Error {
  override name = "BuyFailure";
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Where a capped buy gets its numbers. Default: the token report's context (`buyQuoteFor`, ADR 008). */
export interface BuyQuoteSource {
  quote(mint: string, nowS: number): Promise<BuyQuote>;
}

export type BuyDeps = {
  quotes(env: BuyBindings): BuyQuoteSource;
  jupiter(env: BuyBindings): JupiterClient;
  rpc(env: BuyBindings): ServerBuyRpc;
  /** Latest CoinGecko SOL/USD stored by the engine (D1), for the price cross-check. */
  referencePrice(env: BuyBindings): Promise<ReferencePrice | null>;
  now(): number;
};

export const isFixtures = (env: BuyBindings) => env.MODE === "fixtures";

export const defaultDeps: BuyDeps = {
  quotes(env) {
    return {
      async quote(mint, nowS) {
        try {
          return await buyQuoteFor(env, mint, nowS);
        } catch (e) {
          if (e instanceof TokenApiFailure) throw new BuyFailure(e.status, e.code, e.message);
          throw e;
        }
      },
    };
  },
  jupiter(env) {
    if (!env.JUPITER_API_KEY) throw new BuyFailure(503, "unavailable", "swap building is not configured.");
    return cachedJupiter(env.JUPITER_API_KEY);
  },
  rpc(env) {
    if (!env.HELIUS_RPC_URL) throw new BuyFailure(503, "unavailable", "RPC is not configured.");
    return createSolanaRpc(env.HELIUS_RPC_URL);
  },
  referencePrice: (env) => latestReferencePrice(env.DB),
  now: () => Math.floor(Date.now() / 1000),
};

// Jupiter free key ≈ 1 RPS: SOL price cached 30 s, builds 15 s per (mint, lamports, taker) (solana-actions skill).
const PRICE_TTL_MS = 30_000;
const BUILD_TTL_MS = 15_000;
let priceCache: { at: number; px: SolPrice } | null = null;
const buildCache = new Map<string, { at: number; build: JupiterBuildResponse }>();

function cachedJupiter(apiKey: string): JupiterClient {
  const c = createJupiterClient({ apiKey });
  return {
    async solPrice() {
      const now = Date.now();
      if (priceCache && now - priceCache.at < PRICE_TTL_MS) return priceCache.px;
      const px = await c.solPrice();
      priceCache = { at: now, px };
      return px;
    },
    async build(p) {
      const key = `${p.outputMint}|${p.amount}|${p.taker}|${p.slippageBps}|${p.maxBytes ?? ""}`;
      const now = Date.now();
      const hit = buildCache.get(key);
      if (hit && now - hit.at < BUILD_TTL_MS) return hit.build;
      const build = await c.build(p);
      if (buildCache.size >= 256) buildCache.delete(buildCache.keys().next().value as string);
      buildCache.set(key, { at: now, build });
      return build;
    },
  };
}

export function parseAccount(raw: unknown): Address {
  if (typeof raw !== "string" || !isAddress(raw))
    throw new BuyFailure(400, "bad_request", "account must be a base58 solana address (32 bytes).");
  return address(raw);
}

export function parseMint(raw: string): string {
  if (!isAddress(raw)) throw new BuyFailure(400, "bad_request", "mint must be a base58 solana address (32 bytes).");
  return raw;
}

const REFUSAL_STATUS: Record<string, ContentfulStatusCode> = {
  out_of_scope: 422,
  no_estimate: 422,
  too_risky: 422,
  sizing_unavailable: 422,
  no_size: 422,
  stale_estimate: 422,
};

export type CappedBuyOutcome = {
  transaction: string;
  message: string;
  decision: Extract<BuyDecision, { ok: true }>;
  quote: BuyQuote;
  amountUsd: number;
  lamports: bigint;
  solPriceUsd: number;
  memo: string;
  build: JupiterBuildResponse;
  computeUnitLimit: number;
  simulatedUnits: bigint | null;
  lastValidBlockHeight: bigint;
};

export async function prepareCappedBuy(
  env: BuyBindings,
  deps: BuyDeps,
  req: { mint: string; account: Address; limits: BuyLimits; amountUsd?: number; clientIp?: string },
): Promise<CappedBuyOutcome> {
  const quote = await deps.quotes(env).quote(req.mint, deps.now());
  const decision = decideBuy(quote, req.limits);
  if (!decision.ok) throw new BuyFailure(REFUSAL_STATUS[decision.code] ?? 422, decision.code, decision.message);
  const amount = capAmount(decision.sStar, req.amountUsd);
  if (!amount.ok) throw new BuyFailure(422, amount.code, amount.message);
  if (isFixtures(env) || quote.synthetic)
    throw new BuyFailure(
      422,
      "fixtures_no_transaction",
      "fixtures: no transaction. this is synthetic offline data; a capped buy is built only in live mode.",
    );
  // Daily caps (review n2): successful builds are checked here and counted only after simulation passes.
  const ipKey = await clientDailyKey(env.IP_HASH_SECRET, req.clientIp ?? "unknown", deps.now());
  if (ipKey === null)
    console.warn(JSON.stringify({ level: "warn", event: "buy.ip_subcap_disabled", reason: "IP_HASH_SECRET not set" }));
  if (!(await dailyBudgetLeft(env, "build", deps.now())))
    throw new BuyFailure(503, "daily_cap", "capped buys are paused for today. try again tomorrow.");
  if (ipKey !== null && !(await dailyBudgetLeft(env, ipKey, deps.now())))
    throw new BuyFailure(429, "daily_cap_client", "you reached today's limit of capped quotes. try again tomorrow.");
  // Follow-up p1: every attempt that reaches Jupiter is counted before the call, so failing builds are bounded too.
  if (!(await consumeDailyBudget(env, "build_attempt", deps.now())))
    throw new BuyFailure(503, "daily_cap", "capped buys are paused for today. try again tomorrow.");

  const jupiter = deps.jupiter(env);
  const rpc = deps.rpc(env);
  try {
    const [jup, tip, reference] = await Promise.all([
      jupiter.solPrice(),
      rpc
        .getEpochInfo({ commitment: "confirmed" })
        .send()
        .then((e) => ({ absoluteSlot: e.absoluteSlot, blockHeight: e.blockHeight }))
        .catch(() => null),
      deps.referencePrice(env).catch(() => null),
    ]);
    const price = checkSolPrice({ jupiter: jup, tip, reference, nowS: deps.now() });
    if (!price.ok) {
      console.error(JSON.stringify({ level: "error", event: "buy.price_check_failed", reason: price.reason }));
      throw new BuyFailure(
        503,
        "price_check",
        "the SOL price could not be verified right now, so no transaction was built. try again shortly.",
      );
    }
    // Review n1: convert with the higher of the two prices, so the lamports are worth ≤ the cap at either price.
    const solPriceUsd = Math.max(price.usd, price.refUsd);
    const lamports = usdToLamports(amount.amountUsd, solPriceUsd);
    // Defence in depth: the lamports are worth at most the capped amount, which is at most S*.
    if (lamports <= 0n || lamportsToUsd(lamports, solPriceUsd) > decision.sStar)
      throw new BuyFailure(500, "cap_violation", "refusing to build above the cap.");
    const memo = buyMemo({
      mint: req.mint,
      p: decision.p,
      capUsd: decision.sStar,
      batchId: quote.prediction?.batchId ?? null,
    });
    const market = quote.market;
    if (!market) throw new BuyFailure(500, "bad_state", "no market for a sized quote.");
    const built = await buildCappedBuy({
      // Model-critic: S* was sized on reserve_t0 / price_t0; refuse when the live route says the pool has collapsed.
      checkBuild: async (b) => {
        const decimals = await readMintDecimals(rpc, req.mint);
        if (decimals === null)
          throw new BuyFailure(
            422,
            "market_unverified",
            "could not read the token's mint, so the live price could not be checked. no transaction was built.",
          );
        const drift = marketDrift({
          priceT0Usd: market.priceT0Usd,
          reserveT0Usd: market.reserveT0Usd,
          inLamports: BigInt(b.inAmount),
          outAmount: BigInt(b.outAmount),
          decimals,
          solPriceUsd,
          // No live reserve source in the web Worker (no CoinGecko key; Jupiter's route has no reserve).
          liveReserveUsd: null,
        });
        if (!drift.ok) {
          console.warn(
            JSON.stringify({ level: "warn", event: "buy.market_moved", ratio: Number(drift.priceRatio.toFixed(4)) }),
          );
          throw new BuyFailure(422, "market_moved", drift.message);
        }
      },
      jupiter,
      rpc,
      taker: req.account,
      mint: req.mint,
      lamports,
      slippageBps: BUY_SLIPPAGE_BPS,
      memo,
    });
    await Promise.all([
      consumeDailyBudget(env, "build", deps.now()),
      ...(ipKey === null ? [] : [consumeDailyBudget(env, ipKey, deps.now())]),
    ]);

    return {
      transaction: built.wire,
      message: buyConfirmMessage(decision, amount.amountUsd),
      decision,
      quote,
      amountUsd: amount.amountUsd,
      lamports,
      solPriceUsd,
      memo,
      build: built.build,
      computeUnitLimit: built.computeUnitLimit,
      simulatedUnits: built.simulatedUnits,
      lastValidBlockHeight: built.lastValidBlockHeight,
    };
  } catch (e) {
    throw toBuyFailure(e);
  }
}

function toBuyFailure(e: unknown): BuyFailure {
  if (e instanceof BuyFailure) return e;
  if (e instanceof JupiterError) return new BuyFailure(502, "jupiter", e.userMessage);
  if (e instanceof BuySimulationFailed) return new BuyFailure(422, "simulation_failed", e.userMessage);
  if (e instanceof InvalidSwapBuild)
    return new BuyFailure(502, "invalid_route", "jupiter returned a route we do not accept. no transaction was built.");
  if (e instanceof TransactionTooLarge)
    return new BuyFailure(502, "too_large", "the route does not fit in one transaction. try a smaller budget.");
  console.error(
    JSON.stringify({ level: "error", event: "buy.build_failed", error: e instanceof Error ? e.name : "unknown" }),
  );
  return new BuyFailure(502, "upstream", "could not build the transaction right now. try again shortly.");
}

export const clientIp = (h: (name: string) => string | undefined) => h("cf-connecting-ip") ?? "unknown";

/** Absolute base URL: PUBLIC_BASE_URL, else the request origin. */
export function baseUrlOf(env: BuyBindings, requestUrl: string): string {
  return (env.PUBLIC_BASE_URL ?? new URL(requestUrl).origin).replace(/\/+$/, "");
}
