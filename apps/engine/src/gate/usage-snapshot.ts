/**
 * Records the CoinGeckoGate ledger to D1 `gate_usage_snapshots` on each collect cron, so the web Worker can show
 * credit usage on /api/status without a binding to the gate (security review M1). No CoinGecko call.
 */
import { GateUsageSnapshot } from "@rug-actuary/core";

/** Snapshots older than this are pruned on each write. */
export const GATE_USAGE_RETENTION_S = 7 * 86_400;
/** Days of ledger kept in one snapshot. */
const MAX_DAY_ROWS = 60;

export type GateUsageSource = {
  usage(): Promise<{
    total: number;
    byDay: Array<{ day: string; category: string; credits: number; calls: number; errors: number }>;
  }>;
};

export async function recordGateUsage(db: D1Database, gate: GateUsageSource, now: number): Promise<GateUsageSnapshot> {
  const u = await gate.usage();
  const snap = GateUsageSnapshot.parse({
    v: 1,
    computed_at: now,
    credits_total: u.total,
    by_day: u.byDay.slice(0, MAX_DAY_ROWS),
  });
  await db.batch([
    db
      .prepare("INSERT OR REPLACE INTO gate_usage_snapshots (computed_at, json) VALUES (?, ?)")
      .bind(now, JSON.stringify(snap)),
    db.prepare("DELETE FROM gate_usage_snapshots WHERE computed_at < ?").bind(now - GATE_USAGE_RETENTION_S),
  ]);
  return snap;
}
