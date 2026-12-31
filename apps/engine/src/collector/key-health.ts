/**
 * Is the CoinGecko key accepted? Checked at the start of every collect and resolve cron (1 credit each). While it is
 * rejected an outage row stays open in D1: the engine makes no other CoinGecko cron call and the site serves `replay`.
 * The first accepted probe closes the row, so a new key resumes everything without a deploy.
 */
import { AuthError, type CoinGeckoClient, CoinGeckoHttpError } from "@rug-actuary/coingecko";
import { openKeyOutage } from "@rug-actuary/db";
import type { Log } from "../committer/ports";

export type ProbeResult = { kind: "ok" } | { kind: "rejected"; reason: string } | { kind: "unknown"; error: string };

export type KeyHealthDeps = {
  db: D1Database;
  /** Null when no key is configured. */
  cg: CoinGeckoClient | null;
  now: () => number;
  log: Log;
  sleep?: (ms: number) => Promise<void>;
};

/** A second probe must agree before an outage opens: one stray 401 must not stop the feed. */
export const CONFIRM_DELAY_MS = 5_000;

/** The pool filter is the collector's own endpoint and needs the paid plan, so a downgraded key fails here too. */
export async function probeKey(cg: CoinGeckoClient): Promise<ProbeResult> {
  try {
    await cg.request("megafilterPools", { page: 1 }, { category: "probe" });
    return { kind: "ok" };
  } catch (e) {
    if (e instanceof AuthError) return { kind: "rejected", reason: `http_${e.status}` };
    if (e instanceof CoinGeckoHttpError && e.status === 403) return { kind: "rejected", reason: "http_403" };
    // Our budget, the network or a CoinGecko incident say nothing about the key: the state stays as it was.
    return { kind: "unknown", error: e instanceof Error ? e.name : "unknown" };
  }
}

/** Probes the key, records a change of state, and returns whether cron jobs may call CoinGecko. */
export async function checkKey(d: KeyHealthDeps): Promise<boolean> {
  const open = await openKeyOutage(d.db);
  let r: ProbeResult = d.cg ? await probeKey(d.cg) : { kind: "rejected", reason: "missing_key" };
  if (r.kind === "rejected" && open === null && d.cg) {
    await (d.sleep ?? ((ms) => new Promise<void>((res) => setTimeout(res, ms))))(CONFIRM_DELAY_MS);
    r = await probeKey(d.cg);
  }
  const now = d.now();
  if (r.kind === "ok") {
    if (open !== null) {
      await d.db
        .prepare("UPDATE cg_key_outages SET ended_at = ?1, last_checked_at = ?1 WHERE ended_at IS NULL")
        .bind(now)
        .run();
      d.log("info", "cg_key.restored", { started_at: open });
    }
    return true;
  }
  if (r.kind === "unknown") {
    d.log("warn", "cg_key.probe_inconclusive", { error: r.error, outage: open !== null });
    return open === null;
  }
  if (open === null) {
    await d.db
      .prepare(
        `INSERT INTO cg_key_outages (started_at, last_checked_at, reason)
         SELECT ?1, ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM cg_key_outages WHERE ended_at IS NULL)`,
      )
      .bind(now, r.reason)
      .run();
    d.log("error", "cg_key.rejected", { reason: r.reason });
  } else await d.db.prepare("UPDATE cg_key_outages SET last_checked_at = ? WHERE ended_at IS NULL").bind(now).run();
  return false;
}
