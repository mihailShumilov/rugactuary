/**
 * Node test helpers for the M5 routes: an in-memory stand-in for the two D1 statements they use
 * (`web_daily_usage` counter, `sol_price_snapshots` latest row) and allow-all / deny-all limiters.
 */
export function fakeD1(opts: { solPrice?: { usd: number; observedAt: number } | null; failing?: boolean } = {}) {
  const counts = new Map<string, number>();
  const db = {
    counts,
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) {
          args = a;
          return stmt;
        },
        async run() {
          if (opts.failing) throw new Error("D1 unavailable");
          if (sql.startsWith("DELETE FROM web_daily_usage"))
            for (const k of [...counts.keys()]) if ((k.split("|")[0] ?? "") < String(args[0])) counts.delete(k);
          return { success: true };
        },
        async first<T>(): Promise<T | null> {
          if (opts.failing) throw new Error("D1 unavailable");
          if (sql.startsWith("SELECT count FROM web_daily_usage")) {
            const n = counts.get(`${String(args[0])}|${String(args[1])}`);
            return (n === undefined ? null : { count: n }) as T | null;
          }
          if (sql.includes("web_daily_usage")) {
            const key = `${String(args[0])}|${String(args[1])}`;
            const n = (counts.get(key) ?? 0) + 1;
            counts.set(key, n);
            return { count: n } as T;
          }
          if (sql.includes("sol_price_snapshots")) {
            const p = opts.solPrice;
            return (p ? { usd: p.usd, observed_at: p.observedAt } : null) as T | null;
          }
          throw new Error(`unexpected SQL in test: ${sql}`);
        },
      };
      return stmt;
    },
  };
  return db as unknown as D1Database & { counts: Map<string, number> };
}

export const allowAll = (): RateLimit => ({ limit: async () => ({ success: true }) });
export const denyAll = (): RateLimit => ({ limit: async () => ({ success: false }) });
