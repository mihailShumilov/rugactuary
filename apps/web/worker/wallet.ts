/**
 * Wallet view API (BUILD_SPEC §10.3): POST /api/wallet {"address": "<wallet>"}.
 *
 * Holdings come from the engine (CoinGecko walletBalances through the gate; the web Worker has no CoinGecko key).
 * Each holding whose mint is the base token of a pool we discovered gets that token's report (the same /api/token
 * answer the token page shows); the rest are listed as not tracked. Holdings are ranked by expected $ loss, with the
 * loss if the token dies next to it. The address is used for this request only: never logged or stored.
 *
 * Fixtures mode has no engine: the holdings are invented from the demo tokens and flagged `synthetic`.
 */
import {
  ESTIMATE_LABEL,
  TokenReport,
  WALLET_ATTRIBUTION,
  type WalletHolding,
  WalletHoldingsResult,
  type WalletReportInput,
  WalletResponse,
  walletRow,
  walletSummary,
} from "@rug-actuary/core";
import { Hono } from "hono";
import { z } from "zod";
import { clientIp } from "./buy-service";
import { allowedByLimiter } from "./guards";
import { type TokenBindings, tokenApp, trackedMints } from "./token";

/** Must match WALLET_LIMITER in wrangler.jsonc. */
export const WALLET_RATE_LIMIT = { limit: 10, periodS: 60 } as const;
/** Per-address answer: browser-only cache (shared caches must not keep address → holdings pairs). */
export const WALLET_CACHE = "private, max-age=60";

type EngineRpc = { walletHoldings(address: string): Promise<unknown> };

export type WalletBindings = {
  MODE: string;
  DB?: D1Database;
  ENGINE?: EngineRpc;
  WALLET_LIMITER?: RateLimit;
  // passed through to the token API
  [k: string]: unknown;
};

/** Limiter key: IPv4 as is, IPv6 by its /64 prefix (one host can rotate through a whole /64). */
export function limiterKeyOf(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head = "", tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return `${full
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

const Address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

function fail(status: 400 | 429 | 503, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store" } });
}

/** Fixtures: a made-up wallet holding every demo token plus two tokens we do not track. */
async function syntheticHoldings(): Promise<WalletHolding[]> {
  const m = await import("../../../fixtures/web/token-pack.json");
  const pools = (m.default as { pools: Array<{ base_mint: string }> }).pools;
  const mints = [...new Set(pools.map((p) => p.base_mint))];
  const out: WalletHolding[] = mints.map((mint, i) => ({
    mint,
    symbol: `DEMO${i + 1}`,
    name: null,
    value_usd: 40 + ((i * 137) % 400),
    price_usd: null,
  }));
  out.push(
    {
      mint: "So11111111111111111111111111111111111111112",
      symbol: "wSOL",
      name: null,
      value_usd: 820,
      price_usd: null,
    },
    {
      mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      symbol: "USDC",
      name: null,
      value_usd: 300,
      price_usd: null,
    },
  );
  return out;
}

export const walletApp = new Hono<{ Bindings: WalletBindings }>();

/** At most this many tracked holdings get a full token report per lookup (largest by value first). */
export const MAX_SCORED = 25;
const MAX_BODY_BYTES = 1024;
const WalletRequest = z.strictObject({ address: Address });

/** Server-side 60 s cache, keyed by a hash of the address (the address itself is never a cache key or URL). */
async function cacheKey(address: string): Promise<Request> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://wallet-cache.internal/${hex}`);
}
const edgeCache = () => (typeof caches === "undefined" ? null : caches.default);

// POST with the address in the body: it never appears in a page URL (analytics) or a request URL (platform logs).
walletApp.post("/api/wallet", async (c) => {
  const len = Number(c.req.header("content-length") ?? "0");
  if (!(len > 0 && len <= MAX_BODY_BYTES)) return fail(400, "bad_request", 'Send {"address": "<wallet>"} as JSON.');
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return fail(400, "bad_request", 'Send {"address": "<wallet>"} as JSON.');
  }
  const req = WalletRequest.safeParse(raw);
  if (!req.success) return fail(400, "bad_request", "That does not look like a Solana wallet address.");
  const address = req.data.address;
  const fixtures = c.env.MODE === "fixtures";
  // Replay mode serves stored data only; a wallet lookup needs a live CoinGecko call (BUILD_SPEC §5 modes).
  if (c.env.MODE === "replay")
    return fail(503, "replay", "Wallet lookups are off: the site is in replay mode and shows stored data only.");
  if (
    !(await allowedByLimiter(c.env, c.env.WALLET_LIMITER, `wallet:${limiterKeyOf(clientIp((n) => c.req.header(n)))}`))
  ) {
    c.header("retry-after", String(WALLET_RATE_LIMIT.periodS));
    return fail(429, "rate_limited", `Too many wallet lookups: limit is ${WALLET_RATE_LIMIT.limit} per minute.`);
  }

  const cache = fixtures ? null : edgeCache();
  const key = cache ? await cacheKey(address) : null;
  if (cache && key) {
    const hit = await cache.match(key);
    if (hit)
      return new Response(hit.body, { headers: { "content-type": "application/json", "cache-control": WALLET_CACHE } });
  }

  let holdings: WalletHolding[];
  let total: number;
  let fetchedAt: number | null;
  if (fixtures) {
    holdings = await syntheticHoldings();
    total = holdings.length;
    fetchedAt = null;
  } else {
    if (!c.env.ENGINE) return fail(503, "unavailable", "The wallet view is not available on this deployment.");
    let r: WalletHoldingsResult;
    try {
      const parsed = WalletHoldingsResult.safeParse(await c.env.ENGINE.walletHoldings(address));
      if (!parsed.success) return fail(503, "unavailable", "Wallet data is unavailable. Try again in a minute.");
      r = parsed.data;
    } catch (e) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "wallet.engine_failed",
          error: e instanceof Error ? e.name : "unknown",
        }),
      );
      return fail(503, "unavailable", "Wallet data is unavailable. Try again in a minute.");
    }
    if (!r.ok)
      return r.reason === "budget"
        ? fail(503, "budget", "Today's wallet lookups are used up (CoinGecko credit budget). Try again tomorrow.")
        : fail(503, "unavailable", "Wallet data is unavailable. Try again in a minute.");
    holdings = r.holdings;
    total = r.total_holdings;
    fetchedAt = r.fetched_at;
  }

  // Tracked mints in one query; a full token report (same numbers as the token page) for the largest MAX_SCORED.
  const tracked = await trackedMints(
    c.env as unknown as TokenBindings,
    holdings.map((h) => h.mint),
  );
  const byValue = [...holdings].sort((a, b) => (b.value_usd ?? 0) - (a.value_usd ?? 0));
  const toScore = [...new Set(byValue.filter((h) => tracked.has(h.mint)).map((h) => h.mint))].slice(0, MAX_SCORED);
  const reports = new Map<string, WalletReportInput>();
  for (const mint of toScore) {
    const res = await tokenApp.request(`/api/token/${mint}`, {}, c.env);
    const report = res.ok ? TokenReport.safeParse(await res.json()) : null;
    if (report?.success) reports.set(mint, report.data);
  }
  const notScored: WalletReportInput = {
    status: "no_forecast",
    text: `not scored: only the ${MAX_SCORED} largest tracked holdings are scored per lookup`,
  };
  const rowOf = (h: WalletHolding) =>
    walletRow(h, reports.get(h.mint) ?? (tracked.has(h.mint) && !toScore.includes(h.mint) ? notScored : null));
  const { rows, totals } = walletSummary(holdings.map(rowOf));
  const body = WalletResponse.safeParse({
    address,
    generated_at: Math.floor(Date.now() / 1000),
    mode: fixtures ? "fixtures" : "live",
    synthetic: fixtures,
    fetched_at: fetchedAt,
    total_holdings: total,
    rows,
    totals,
    label: ESTIMATE_LABEL,
    attribution: WALLET_ATTRIBUTION,
  });
  if (!body.success) return fail(503, "schema_mismatch", "Response failed its schema");
  const json = JSON.stringify(body.data);
  if (cache && key)
    c.executionCtx.waitUntil(
      cache.put(
        key,
        new Response(json, { headers: { "content-type": "application/json", "cache-control": "max-age=60" } }),
      ),
    );
  return new Response(json, { headers: { "content-type": "application/json", "cache-control": WALLET_CACHE } });
});
