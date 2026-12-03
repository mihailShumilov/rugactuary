/**
 * Run-capped gate for the backfill (ADR 006). Every credit the client asks for is first booked on the run row in
 * D1 with one atomic conditional UPDATE (`credits_used + cost ≤ credit_cap AND status = 'running'`), then on the
 * global CoinGeckoGate (category `backfill`, with the run's dayCapFrac so the forward collector keeps its share).
 * A gate refusal or wait refunds the booking, so the run ledger never exceeds the credits actually acquired.
 * A stop request (status 'stopping') refuses the next call: the run stops at its next CoinGecko request.
 */
import type { AcquireResult, CgCategory, Gate } from "@rug-actuary/coingecko";

type AcquireOptions = { dayCapFrac?: number };

export function runCappedGate(inner: Gate, db: D1Database, runId: string): Gate {
  return {
    async acquire(category: CgCategory, cost = 1, nowMs?: number, opts?: AcquireOptions): Promise<AcquireResult> {
      const booked = await db
        .prepare(
          `UPDATE backfill_runs SET credits_used = credits_used + ?1
           WHERE run_id = ?2 AND status = 'running' AND credits_used + ?1 <= credit_cap RETURNING credits_used`,
        )
        .bind(cost, runId)
        .first<{ credits_used: number }>();
      if (!booked) {
        const row = await db
          .prepare("SELECT status FROM backfill_runs WHERE run_id = ?")
          .bind(runId)
          .first<{ status: string }>();
        return { ok: false, budgetExceeded: row?.status === "running" ? "run_cap" : "stop_requested" };
      }
      const r = await inner.acquire(category, cost, nowMs, opts);
      if (!r.ok) {
        await db
          .prepare("UPDATE backfill_runs SET credits_used = MAX(0, credits_used - ?1) WHERE run_id = ?2")
          .bind(cost, runId)
          .run();
      }
      return r;
    },
    record: (category, status, latencyMs) => inner.record(category, status, latencyMs),
  };
}
