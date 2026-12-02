import type { AcquireResult, Gate } from "./client";
import type { CgCategory } from "./index";

/**
 * In-process gate for Node scripts (probes, fixture recording). Same contract as CoinGeckoGate:
 * token bucket + credit cap. `spent` counts acquired credits (an upper bound: failed calls cost 0).
 */
export class LocalGate implements Gate {
  private tokens: number;
  private last = Date.now();
  spent = 0;
  readonly calls: Array<{ category: CgCategory; status: number; latencyMs: number }> = [];

  constructor(
    private readonly rpm: number,
    private readonly creditCap: number,
  ) {
    this.tokens = rpm;
  }

  async acquire(_category: CgCategory, cost = 1): Promise<AcquireResult> {
    if (this.spent + cost > this.creditCap) return { ok: false, budgetExceeded: "session_cap" };
    const now = Date.now();
    this.tokens = Math.min(this.rpm, this.tokens + ((now - this.last) * this.rpm) / 60_000);
    this.last = now;
    if (this.tokens < 1) return { ok: false, retryAfterMs: Math.ceil(((1 - this.tokens) * 60_000) / this.rpm) };
    this.tokens -= 1;
    this.spent += cost;
    return { ok: true };
  }

  async record(category: CgCategory, status: number, latencyMs: number): Promise<void> {
    this.calls.push({ category, status, latencyMs });
    if (status !== 200) this.spent = Math.max(0, this.spent - 1); // non-200 costs no credit
  }
}
