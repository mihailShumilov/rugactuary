/**
 * Engine RPC for the web Worker (service binding, entrypoint `EngineRpc`): the web Worker has no CoinGecko key, so
 * public pages that need a fresh CoinGecko call ask the engine, which goes through the gate (category `ui`).
 *
 * walletHoldings: BUILD_SPEC §10.3, docs/decisions/data/wallet-endpoints.md. One `walletBalances` call (first page,
 * non-native tokens, highest value first), capped per day by UI_DAILY_CREDITS. The address is not logged or stored.
 *
 * firstLook: live facts for a token we do not forecast (yet). One `tokenTopPools` call with `include=quote_token`
 * (1 credit): its pool items already carry pool_created_at, reserve, price, 1 h / 6 h transaction counts and volume,
 * and the included quote tokens give the quote symbol, so no second call (`pool`) is needed. Answers are kept per
 * mint for FIRST_LOOK_TTL_S in this isolate, so refreshes and the web Worker's cache misses do not spend credits.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { AuthError, B58, BudgetExceeded, CoinGeckoHttpError } from "@rug-actuary/coingecko";
import {
  FIRST_LOOK_MAX_POOLS,
  type FirstLookPool,
  type FirstLookSnapshot,
  type WalletHolding,
  type WalletHoldingsResult,
} from "@rug-actuary/core";
import { z } from "zod";
import { makeClient } from "../collector/cg";
import { jsonLog } from "../committer/runtime";
import { CATEGORY_DAY_CAP } from "../gate/coingecko-gate";

/** Daily credit cap for public UI calls; the gate enforces the same cap (CATEGORY_DAY_CAP) for every `ui` caller. */
export const UI_DAILY_CREDITS = CATEGORY_DAY_CAP.ui ?? 2000;
export const FIRST_LOOK_DAILY_CREDITS = CATEGORY_DAY_CAP.ui_first_look ?? 600;
export const WALLET_PAGE = 100;
/** Holdings below this USD value are dust for the wallet view. */
export const WALLET_MIN_VALUE_USD = 1;

const NumStr = z
  .union([z.string(), z.number(), z.null()])
  .optional()
  .transform((v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  });

const BalancesBody = z.object({
  data: z.object({
    attributes: z.object({
      total_holdings: z.number().int().nonnegative(),
      balances: z.array(
        z.object({
          address: z.string(),
          token_type: z.string(),
          symbol: z.string().nullable().optional(),
          name: z.string().nullable().optional(),
          price_usd: NumStr,
          value_usd: NumStr,
        }),
      ),
    }),
  }),
});

/** Parse a walletBalances body into holdings; rows with a non-base58 address or native SOL are dropped. */
export function holdingsOf(body: unknown): { total: number; holdings: WalletHolding[] } | null {
  const p = BalancesBody.safeParse(body);
  if (!p.success) return null;
  const holdings: WalletHolding[] = [];
  for (const b of p.data.data.attributes.balances) {
    if (b.token_type === "native" || !B58.safeParse(b.address).success) continue;
    holdings.push({
      mint: b.address,
      symbol: b.symbol ? b.symbol.slice(0, 64) : null,
      name: b.name ? b.name.slice(0, 128) : null,
      value_usd: b.value_usd,
      price_usd: b.price_usd,
    });
  }
  return { total: p.data.data.attributes.total_holdings, holdings: holdings.slice(0, WALLET_PAGE) };
}

// ---------- first look (tokenTopPools) ----------

const Ts = z.string().transform((v, ctx) => {
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || ms < 0) {
    ctx.addIssue({ code: "custom", message: "bad timestamp" });
    return z.NEVER;
  }
  return Math.floor(ms / 1000);
});
const TxCounts = z.object({ buys: z.number().int().nonnegative(), sells: z.number().int().nonnegative() });
const Rel = z.object({ data: z.object({ id: z.string() }).nullable().optional() }).optional();
/** `solana_<address>` → `<address>` if it is base58, else null. */
const relAddress = (id: string | undefined): string | null => {
  const a = id?.replace(/^solana_/, "");
  return a !== undefined && B58.safeParse(a).success ? a : null;
};

/** One pool item of `tokenTopPools` (GeckoTerminal pool resource; numeric strings). Unknown fields are ignored. */
const TopPoolItem = z.object({
  attributes: z.object({
    address: B58,
    pool_created_at: Ts,
    reserve_in_usd: NumStr,
    base_token_price_usd: NumStr,
    token_price_usd: NumStr,
    volume_usd: z.object({ h1: NumStr, h6: NumStr }).partial().nullable().optional(),
    transactions: z
      .object({ h1: TxCounts.nullable().optional(), h6: TxCounts.nullable().optional() })
      .nullable()
      .optional(),
  }),
  relationships: z.object({
    base_token: Rel,
    quote_token: Rel,
    dex: z.object({ data: z.object({ id: z.string().regex(/^[a-z0-9-]{1,64}$/) }) }),
  }),
});
const TopPoolsBody = z.object({
  data: z.array(z.unknown()),
  included: z
    .array(
      z.object({
        id: z.string(),
        type: z.string().optional(),
        attributes: z.object({ symbol: z.string().nullable().optional() }).optional(),
      }),
    )
    .optional(),
});

/**
 * Parse a tokenTopPools body into the mint's pools (base token = the mint, top-pools order, at most
 * FIRST_LOOK_MAX_POOLS). Items that do not parse or where the mint is the quote are skipped. Null = not a pool list.
 */
export function topPoolsOf(body: unknown, mint: string): FirstLookPool[] | null {
  const p = TopPoolsBody.safeParse(body);
  if (!p.success) return null;
  const symbols = new Map<string, string>();
  for (const inc of p.data.included ?? []) {
    const a = relAddress(inc.id);
    const sym = inc.attributes?.symbol;
    const clean = sym ? cleanSymbol(sym) : null;
    if (a && clean) symbols.set(a, clean);
  }
  const out: FirstLookPool[] = [];
  for (const raw of p.data.data) {
    const item = TopPoolItem.safeParse(raw);
    if (!item.success) continue;
    const a = item.data.attributes;
    const rel = item.data.relationships;
    if (relAddress(rel.base_token?.data?.id) !== mint) continue;
    const quote = relAddress(rel.quote_token?.data?.id);
    const tx = (c: z.infer<typeof TxCounts> | null | undefined) => (c ? c.buys + c.sells : null);
    out.push({
      address: a.address,
      dex: rel.dex.data.id,
      quote_mint: quote,
      quote_symbol: quote ? (symbols.get(quote) ?? null) : null,
      created_at: a.pool_created_at,
      reserve_usd: a.reserve_in_usd,
      price_usd: a.base_token_price_usd ?? a.token_price_usd,
      tx_h1: tx(a.transactions?.h1),
      tx_h6: tx(a.transactions?.h6),
      vol_h1_usd: a.volume_usd?.h1 ?? null,
      vol_h6_usd: a.volume_usd?.h6 ?? null,
    });
    if (out.length >= FIRST_LOOK_MAX_POOLS) break;
  }
  return out;
}

/** Display-only symbol from CoinGecko: control, format and bidi characters removed (they could spoof "SOL"). */
export function cleanSymbol(s: string): string | null {
  const t = s
    .replace(/[\p{Cc}\p{Cf}\u202A-\u202E\u2066-\u2069]/gu, "")
    .trim()
    .slice(0, 32);
  return t.length > 0 ? t : null;
}

/** Per-mint answer cache in this isolate (60 s; a best-effort saver, the gate still caps the day). */
export const FIRST_LOOK_TTL_S = 60;
const FIRST_LOOK_CACHE_MAX = 500;
const firstLookCache = new Map<string, { at: number; value: FirstLookSnapshot }>();

export function cachedFirstLook(mint: string, nowS: number): FirstLookSnapshot | null {
  const hit = firstLookCache.get(mint);
  if (!hit) return null;
  if (nowS - hit.at >= FIRST_LOOK_TTL_S) {
    firstLookCache.delete(mint);
    return null;
  }
  return hit.value;
}

export function rememberFirstLook(mint: string, nowS: number, value: FirstLookSnapshot): void {
  if (firstLookCache.size >= FIRST_LOOK_CACHE_MAX) {
    const oldest = firstLookCache.keys().next().value;
    if (oldest !== undefined) firstLookCache.delete(oldest);
  }
  firstLookCache.set(mint, { at: nowS, value });
}

export class EngineRpc extends WorkerEntrypoint<Env> {
  /** First look for a mint (see the header). Budget refusals are not cached; answers and not_found are. */
  async firstLook(mint: string): Promise<FirstLookSnapshot> {
    if (!B58.safeParse(mint).success) return { ok: false, reason: "unavailable" };
    if (this.env.MODE !== "live" || !this.env.COINGECKO_API_KEY) return { ok: false, reason: "unavailable" };
    const now = Math.floor(Date.now() / 1000);
    const hit = cachedFirstLook(mint, now);
    if (hit) return hit;
    const cg = makeClient({
      apiKey: this.env.COINGECKO_API_KEY,
      gate: this.env.CG_GATE.get(this.env.CG_GATE.idFromName("global")),
      maxGateWaitMs: 5_000,
      categoryDayCap: FIRST_LOOK_DAILY_CREDITS,
    });
    try {
      const res = await cg.request("tokenTopPools", { mint, include: "quote_token" }, { category: "ui_first_look" });
      const pools = topPoolsOf(res.data, mint);
      if (pools === null) {
        jsonLog("error", "first_look.schema_mismatch", {});
        return { ok: false, reason: "unavailable" };
      }
      const value: FirstLookSnapshot =
        pools.length === 0 ? { ok: false, reason: "not_found" } : { ok: true, fetched_at: res.meta.fetchedAt, pools };
      rememberFirstLook(mint, now, value);
      return value;
    } catch (e) {
      if (e instanceof BudgetExceeded) {
        jsonLog("warn", "first_look.budget", { scope: e.scope });
        return { ok: false, reason: "budget" };
      }
      if (e instanceof CoinGeckoHttpError && e.status === 404) {
        const value: FirstLookSnapshot = { ok: false, reason: "not_found" };
        rememberFirstLook(mint, now, value);
        return value;
      }
      jsonLog("error", "first_look.failed", {
        error: e instanceof Error ? e.name : "unknown",
        auth: e instanceof AuthError,
      });
      return { ok: false, reason: "unavailable" };
    }
  }

  async walletHoldings(address: string): Promise<WalletHoldingsResult> {
    if (!B58.safeParse(address).success) return { ok: false, reason: "unavailable" };
    // Replay (after the hackathon key expires) never calls CoinGecko, same as the cron jobs (scheduled.ts).
    if (this.env.MODE !== "live" || !this.env.COINGECKO_API_KEY) return { ok: false, reason: "unavailable" };
    const cg = makeClient({
      apiKey: this.env.COINGECKO_API_KEY,
      gate: this.env.CG_GATE.get(this.env.CG_GATE.idFromName("global")),
      maxGateWaitMs: 5_000,
      categoryDayCap: UI_DAILY_CREDITS,
    });
    try {
      const res = await cg.request(
        "walletBalances",
        {
          address,
          networks: "solana",
          token_type: "non_native",
          sort: "value_usd_desc",
          value_usd_min: WALLET_MIN_VALUE_USD,
          per_page: WALLET_PAGE,
        },
        { category: "ui" },
      );
      const parsed = holdingsOf(res.data);
      if (!parsed) {
        jsonLog("error", "wallet.schema_mismatch", {});
        return { ok: false, reason: "unavailable" };
      }
      return {
        ok: true,
        fetched_at: res.meta.fetchedAt,
        total_holdings: parsed.total,
        holdings: parsed.holdings,
      };
    } catch (e) {
      if (e instanceof BudgetExceeded) {
        jsonLog("warn", "wallet.budget", { scope: e.scope });
        return { ok: false, reason: "budget" };
      }
      jsonLog("error", "wallet.failed", {
        error: e instanceof Error ? e.name : "unknown",
        auth: e instanceof AuthError,
      });
      return { ok: false, reason: "unavailable" };
    }
  }
}
