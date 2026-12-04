/**
 * Engine RPC for the web Worker (service binding, entrypoint `EngineRpc`): the web Worker has no CoinGecko key, so
 * public pages that need a fresh CoinGecko call ask the engine, which goes through the gate (category `ui`).
 *
 * walletHoldings: BUILD_SPEC §10.3, docs/decisions/data/wallet-endpoints.md. One `walletBalances` call (first page,
 * non-native tokens, highest value first), capped per day by UI_DAILY_CREDITS. The address is not logged or stored.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { AuthError, B58, BudgetExceeded } from "@rug-actuary/coingecko";
import type { WalletHolding, WalletHoldingsResult } from "@rug-actuary/core";
import { z } from "zod";
import { makeClient } from "../collector/cg";
import { jsonLog } from "../committer/runtime";
import { CATEGORY_DAY_CAP } from "../gate/coingecko-gate";

/** Daily credit cap for public UI calls; the gate enforces the same cap (CATEGORY_DAY_CAP) for every `ui` caller. */
export const UI_DAILY_CREDITS = CATEGORY_DAY_CAP.ui ?? 2000;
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

export class EngineRpc extends WorkerEntrypoint<Env> {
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
