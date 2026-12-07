/**
 * First look: GET /api/token/:mint/first-look. Live pool facts for a token we do not forecast (yet), the scope
 * checklist against our own rules (core `assessFirstLook`) and the hour-1 cohort base rate from the committed track
 * record. NOT a forecast: never committed, never in the track record (`committed: false`).
 *
 * Pool facts come from the engine (`EngineRpc.firstLook`: one CoinGecko `tokenTopPools` call through the gate, `ui`
 * budget; the web Worker has no CoinGecko key). Per-IP limited like /api/wallet (same limiter binding, own key prefix),
 * answers cached 60 s at the edge per mode + mint. Replay never calls CoinGecko (503 "replay"); fixtures answer with
 * an invented pool, flagged `synthetic`.
 */
import {
  assessFirstLook,
  BASE_RATE_HEAD_H,
  BASE_RATE_OFFSET_H,
  baseRateOf,
  FIRST_LOOK_ATTRIBUTION,
  FIRST_LOOK_NOTE,
  type FirstLookBaseRate,
  type FirstLookPool,
  FirstLookResponse,
  FirstLookSnapshot,
  primaryPool,
  SolanaAddress,
  TokenMode,
  WSOL_MINT,
} from "@rug-actuary/core";
import { Hono } from "hono";
import { clientIp } from "./buy-service";
import { allowedByLimiter, clientDailyKey, consumeDailyBudget } from "./guards";
import { sourceOf, type TokenBindings } from "./token";
import { limiterKeyOf, WALLET_RATE_LIMIT } from "./wallet";

/** Same per-IP allowance as the wallet view (WALLET_LIMITER, separate key): each miss can spend one credit. */
export const FIRST_LOOK_RATE_LIMIT = WALLET_RATE_LIMIT;
/** Public answer (no personal data): browsers and the edge keep it for 60 s. */
export const FIRST_LOOK_CACHE = "public, max-age=60";
/** The base rate moves only when a resolve batch lands: kept 10 min per isolate. */
const BASE_RATE_TTL_S = 600;

type EngineRpc = { firstLook(mint: string): Promise<unknown> };

export type FirstLookBindings = TokenBindings & {
  ENGINE?: EngineRpc;
  WALLET_LIMITER?: RateLimit;
  IP_HASH_SECRET?: string;
};

/** "Not found" answers are cached longer: a token with no pool rarely gains one within minutes. */
const NOT_FOUND_CACHE_S = 600;

function fail(status: 400 | 404 | 429 | 503, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store" } });
}

const edgeCache = () => (typeof caches === "undefined" ? null : caches.default);
const cacheKey = (mode: string, mint: string) => new Request(`https://first-look-cache.internal/${mode}/${mint}`);

let baseRateMemo: { mode: string; at: number; value: FirstLookBaseRate } | null = null;

async function baseRate(env: FirstLookBindings, now: number): Promise<FirstLookBaseRate> {
  if (baseRateMemo && baseRateMemo.mode === env.MODE && now - baseRateMemo.at < BASE_RATE_TTL_S)
    return baseRateMemo.value;
  const source = await sourceOf(env);
  const value = baseRateOf(await source.resolvedCount(BASE_RATE_OFFSET_H, BASE_RATE_HEAD_H));
  baseRateMemo = { mode: env.MODE, at: now, value };
  return value;
}

/** Test hook: forget the memoised base rate. */
export function resetFirstLookMemo(): void {
  baseRateMemo = null;
}

/** The fixtures mint that CoinGecko "does not know" (no pools): the not-found state in the demo. */
export const FIXTURE_NOT_FOUND_MINT = "11111111111111111111111111111111";

/**
 * Fixtures: an invented pool, 23 minutes old on the wall clock (the page's age ticks in real time). A mint ending in
 * "pump" is shown still on the pump.fun bonding curve (out of DEX scope); any other mint as a fresh PumpSwap pool.
 */
export function syntheticSnapshot(mint: string, now: number): FirstLookSnapshot {
  if (mint === FIXTURE_NOT_FOUND_MINT) return { ok: false, reason: "not_found" };
  const curve = mint.endsWith("pump");
  const pool: FirstLookPool = {
    address: "Fi1stLookSynthetic1111111111111111111111111",
    dex: curve ? "pump-fun" : "pumpswap",
    quote_mint: WSOL_MINT,
    quote_symbol: "SOL",
    created_at: now - 23 * 60,
    reserve_usd: curve ? 8_400 : 38_600,
    price_usd: 0.000042,
    tx_h1: curve ? 64 : 212,
    tx_h6: curve ? 64 : 212,
    vol_h1_usd: curve ? 9_800 : 61_400,
    vol_h6_usd: curve ? 9_800 : 61_400,
  };
  return { ok: true, fetched_at: now, pools: [pool] };
}

export const firstLookApp = new Hono<{ Bindings: FirstLookBindings }>();

firstLookApp.get("/api/token/:mint/first-look", async (c) => {
  const m = SolanaAddress.safeParse(c.req.param("mint"));
  if (!m.success) return fail(400, "bad_request", "That does not look like a Solana token address.");
  const mint = m.data;
  const mode = TokenMode.catch("live").parse(c.env.MODE);
  if (mode === "replay")
    return fail(503, "replay", "First looks are off: the site is in replay mode and shows stored data only.");
  if (
    !(await allowedByLimiter(
      c.env,
      c.env.WALLET_LIMITER,
      `first-look:${limiterKeyOf(clientIp((n) => c.req.header(n)))}`,
    ))
  ) {
    c.header("retry-after", String(FIRST_LOOK_RATE_LIMIT.periodS));
    return fail(429, "rate_limited", `Too many first looks: limit is ${FIRST_LOOK_RATE_LIMIT.limit} per minute.`);
  }

  const fixtures = mode === "fixtures";
  const cache = fixtures ? null : edgeCache();
  const key = cacheKey(mode, mint);
  if (cache) {
    const hit = await cache.match(key);
    if (hit)
      return new Response(hit.body, {
        status: hit.status,
        headers: {
          "content-type": "application/json",
          "cache-control": hit.status === 200 ? FIRST_LOOK_CACHE : "no-store",
        },
      });
  }

  const now = Math.floor(Date.now() / 1000);
  let snap: FirstLookSnapshot;
  if (fixtures) snap = syntheticSnapshot(mint, now);
  else {
    if (!c.env.ENGINE) return fail(503, "unavailable", "First looks are not available on this deployment.");
    // Every cache miss can cost a CoinGecko credit: cap misses per client per day (security review, 7 Dec). Without
    // IP_HASH_SECRET the per-client cap is skipped and the gate's ui_first_look day cap still bounds the spend.
    const ipKey = await clientDailyKey(
      c.env.IP_HASH_SECRET,
      limiterKeyOf(clientIp((n) => c.req.header(n))),
      now,
      "first_look_ip",
    );
    if (ipKey !== null && !(await consumeDailyBudget(c.env, ipKey, now)))
      return fail(429, "daily_limit", "You have used today's first looks. Tracked tokens still work.");
    try {
      const parsed = FirstLookSnapshot.safeParse(await c.env.ENGINE.firstLook(mint));
      if (!parsed.success) return fail(503, "unavailable", "Pool data is unavailable. Try again in a minute.");
      snap = parsed.data;
    } catch (e) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "first_look.engine_failed",
          error: e instanceof Error ? e.name : "unknown",
        }),
      );
      return fail(503, "unavailable", "Pool data is unavailable. Try again in a minute.");
    }
  }
  if (!snap.ok) {
    if (snap.reason === "not_found") {
      const res = fail(404, "not_found", "CoinGecko lists no Solana pool for this token yet.");
      if (cache) {
        const cached = new Response(await res.clone().text(), {
          status: 404,
          headers: { "content-type": "application/json", "cache-control": `public, max-age=${NOT_FOUND_CACHE_S}` },
        });
        c.executionCtx.waitUntil(cache.put(key, cached));
      }
      return res;
    }
    if (snap.reason === "budget")
      return fail(503, "budget", "Today's first looks are used up (CoinGecko credit budget). Try again tomorrow.");
    return fail(503, "unavailable", "Pool data is unavailable. Try again in a minute.");
  }
  const pick = primaryPool(snap.pools);
  if (!pick) return fail(404, "not_found", "CoinGecko lists no Solana pool for this token yet.");

  const body = FirstLookResponse.safeParse({
    mint,
    generated_at: now,
    mode,
    synthetic: fixtures,
    committed: false,
    fetched_at: snap.fetched_at,
    pool: pick.pool,
    other_pools: pick.others,
    assessment: assessFirstLook(pick.pool, mint, now),
    base_rate: await baseRate(c.env, now),
    note: FIRST_LOOK_NOTE,
    attribution: FIRST_LOOK_ATTRIBUTION,
  });
  if (!body.success) return fail(503, "schema_mismatch", "Response failed its schema");
  const json = JSON.stringify(body.data);
  if (cache)
    c.executionCtx.waitUntil(
      cache.put(
        key,
        new Response(json, { headers: { "content-type": "application/json", "cache-control": "max-age=60" } }),
      ),
    );
  return new Response(json, { headers: { "content-type": "application/json", "cache-control": FIRST_LOOK_CACHE } });
});
