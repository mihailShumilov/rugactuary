/**
 * Effective mode. `live` becomes `replay` while the engine records that CoinGecko rejects our key (`cg_key_outages`),
 * and goes back by itself when the key works again. Any other configured MODE is used as it is.
 */
import { openKeyOutage } from "@rug-actuary/db/key-outage";

export const MODE_TTL_MS = 60_000;

let memo: { at: number; replay: boolean } | null = null;

/** For tests. */
export function clearModeMemo(): void {
  memo = null;
}

export async function effectiveMode(env: { MODE: string; DB?: D1Database }, nowMs = Date.now()): Promise<string> {
  if (env.MODE !== "live" || !env.DB) return env.MODE;
  if (!memo || nowMs - memo.at >= MODE_TTL_MS) {
    try {
      memo = { at: nowMs, replay: (await openKeyOutage(env.DB)) !== null };
    } catch (e) {
      // Keep the last known mode; asked again after the TTL.
      console.error(
        JSON.stringify({ level: "error", event: "mode.lookup_failed", error: e instanceof Error ? e.name : "unknown" }),
      );
      memo = { at: nowMs, replay: memo?.replay ?? false };
    }
  }
  return memo.replay ? "replay" : "live";
}
