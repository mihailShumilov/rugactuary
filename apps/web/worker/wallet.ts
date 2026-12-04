/**
 * Wallet view API (BUILD_SPEC §10.3): GET /api/wallet/:address.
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
export const WALLET_CACHE = "public, max-age=60";

type EngineRpc = { walletHoldings(address: string): Promise<unknown> };

export type WalletBindings = {
  MODE: string;
  DB?: D1Database;
  ENGINE?: EngineRpc;
  WALLET_LIMITER?: RateLimit;
  // passed through to the token API
  [k: string]: unknown;
};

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

walletApp.get("/api/wallet/:address", async (c) => {
  const address = Address.safeParse(c.req.param("address"));
  if (!address.success) return fail(400, "bad_request", "That does not look like a Solana wallet address.");
  const fixtures = c.env.MODE === "fixtures";
  if (!(await allowedByLimiter(c.env, c.env.WALLET_LIMITER, `wallet:${clientIp((n) => c.req.header(n))}`))) {
    c.header("retry-after", String(WALLET_RATE_LIMIT.periodS));
    return fail(429, "rate_limited", `Too many wallet lookups: limit is ${WALLET_RATE_LIMIT.limit} per minute.`);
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
      const parsed = WalletHoldingsResult.safeParse(await c.env.ENGINE.walletHoldings(address.data));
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

  // One report per tracked mint, through the token API (same numbers as the token page).
  const tracked = await trackedMints(
    c.env as unknown as TokenBindings,
    holdings.map((h) => h.mint),
  );
  const reports = new Map<string, TokenReport>();
  for (const h of holdings) {
    if (reports.has(h.mint) || !tracked.has(h.mint)) continue;
    const res = await tokenApp.request(`/api/token/${h.mint}`, {}, c.env);
    if (res.status === 404) continue; // not a pool we discovered
    const report = res.ok ? TokenReport.safeParse(await res.json()) : null;
    if (report?.success) reports.set(h.mint, report.data);
  }
  const { rows, totals } = walletSummary(holdings.map((h) => walletRow(h, reports.get(h.mint) ?? null)));
  const body = WalletResponse.safeParse({
    address: address.data,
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
  c.header("cache-control", WALLET_CACHE);
  return c.json(body.data);
});
