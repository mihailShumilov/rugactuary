/**
 * SOL/USD from CoinGecko `simplePriceSol` (BUILD_SPEC §5.2), recorded to D1 `sol_price_snapshots` on each collect
 * cron (1 credit per 15 min, category "collector"). The web Worker has no CoinGecko key and must not call CoinGecko
 * (golden rule 1); it reads the latest row to cross-check Jupiter's SOL price before a capped buy (ADR 008, M3).
 */
import { z } from "zod";

export const SOL_PRICE_RETENTION_S = 7 * 86_400;

/** `GET /simple/price?ids=solana&vs_currencies=usd` → `{ solana: { usd } }`. */
export const SimplePriceSol = z.object({ solana: z.object({ usd: z.number().positive().finite() }) });

export type SolPriceClient = {
  request(
    name: "simplePriceSol",
    params: Record<string, never>,
    opts: { category: "collector" },
  ): Promise<{ data: unknown }>;
};

export async function recordSolPrice(db: D1Database, cg: SolPriceClient, now: number): Promise<number> {
  const { data } = await cg.request("simplePriceSol", {}, { category: "collector" });
  const usd = SimplePriceSol.parse(data).solana.usd;
  await db.batch([
    db.prepare("INSERT OR REPLACE INTO sol_price_snapshots (observed_at, usd) VALUES (?, ?)").bind(now, usd),
    db.prepare("DELETE FROM sol_price_snapshots WHERE observed_at < ?").bind(now - SOL_PRICE_RETENTION_S),
  ]);
  return usd;
}
