import { DurableObject } from "cloudflare:workers";
import { CG_CATEGORIES, type CgCategory } from "@rug-actuary/coingecko";

/**
 * Share of CG_RPM_LIMIT a category may use (its own token bucket, checked in addition to the global one). The
 * backfill is capped at half the rate so the forward collector and resolver always keep the other half (ADR 007).
 */
export const CATEGORY_RPM_SHARE: Partial<Record<CgCategory, number>> = { backfill: 0.5, ui: 0.1, ui_first_look: 0.05 };

/**
 * Daily credit caps the gate always applies (callers cannot forget them). `ui` = public, user-triggered calls (wallet
 * view): a burst of distinct lookups stops here instead of eating the collector's budget (security review, 4 Dec).
 * `ui_first_look` = first looks at untracked tokens (7 Dec): its own cap, so random mints cannot starve the wallet view.
 */
export const CATEGORY_DAY_CAP: Partial<Record<CgCategory, number>> = { ui: 2000, ui_first_look: 600 };

export type AcquireResult = { ok: true } | { ok: false; retryAfterMs: number } | { ok: false; budgetExceeded: string };

/**
 * The single path to CoinGecko (BUILD_SPEC §6.4). One global instance: idFromName("global").
 * Token bucket at CG_RPM_LIMIT + credit ledger (total, per day, per category) + hard cap.
 * Returns budget refusals as values: thrown errors do not survive DO RPC with their class.
 */
export class CoinGeckoGate extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS bucket (id INTEGER PRIMARY KEY CHECK (id = 1), tokens REAL NOT NULL, updated_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ledger (day TEXT NOT NULL, category TEXT NOT NULL, credits INTEGER NOT NULL DEFAULT 0,
        calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, category));
      CREATE TABLE IF NOT EXISTS cat_bucket (category TEXT PRIMARY KEY, tokens REAL NOT NULL, updated_ms INTEGER NOT NULL);`);
  }

  async acquire(
    category: CgCategory,
    cost = 1,
    nowMs = Date.now(),
    opts: { dayCapFrac?: number; categoryDayCap?: number } = {},
  ): Promise<AcquireResult> {
    if (!CG_CATEGORIES.includes(category)) throw new TypeError(`Unknown category ${category}`);
    const rpm = Number(this.env.CG_RPM_LIMIT);
    const hardCap = Number(this.env.CG_CREDIT_HARD_CAP);
    const dailyCap = Number(this.env.CG_DAILY_SOFT_CAP);
    const day = new Date(nowMs).toISOString().slice(0, 10);

    if (this.total() + cost > hardCap) return { ok: false, budgetExceeded: "hard_cap" };
    if (this.dayTotal(day) + cost > dailyCap) return { ok: false, budgetExceeded: "daily" };
    const fixed = CATEGORY_DAY_CAP[category];
    const catCap =
      fixed === undefined ? opts.categoryDayCap : Math.min(fixed, opts.categoryDayCap ?? Number.POSITIVE_INFINITY);
    if (catCap !== undefined && this.categoryDayTotal(day, category) + cost > catCap)
      return { ok: false, budgetExceeded: "category_daily" };
    const frac = opts.dayCapFrac;
    if (frac !== undefined && frac > 0 && frac < 1 && this.dayTotal(day) + cost > dailyCap * frac)
      return { ok: false, budgetExceeded: "daily_reserved" };

    const row = this.sql
      .exec<{ tokens: number; updated_ms: number }>("SELECT tokens, updated_ms FROM bucket")
      .toArray()[0];
    const refillPerMs = rpm / 60_000;
    const tokens = row ? Math.min(rpm, row.tokens + (nowMs - row.updated_ms) * refillPerMs) : rpm;
    if (tokens < 1) return { ok: false, retryAfterMs: Math.ceil((1 - tokens) / refillPerMs) };
    const share = CATEGORY_RPM_SHARE[category];
    let catTokens: number | null = null;
    if (share !== undefined) {
      const catRpm = Math.max(1, Math.floor(rpm * share));
      const catRefill = catRpm / 60_000;
      const c = this.sql
        .exec<{ tokens: number; updated_ms: number }>(
          "SELECT tokens, updated_ms FROM cat_bucket WHERE category = ?",
          category,
        )
        .toArray()[0];
      catTokens = c ? Math.min(catRpm, c.tokens + (nowMs - c.updated_ms) * catRefill) : catRpm;
      if (catTokens < 1) return { ok: false, retryAfterMs: Math.ceil((1 - catTokens) / catRefill) };
    }

    this.sql.exec(
      "INSERT INTO bucket (id, tokens, updated_ms) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET tokens = excluded.tokens, updated_ms = excluded.updated_ms",
      tokens - 1,
      nowMs,
    );
    if (catTokens !== null)
      this.sql.exec(
        "INSERT INTO cat_bucket (category, tokens, updated_ms) VALUES (?, ?, ?) ON CONFLICT(category) DO UPDATE SET tokens = excluded.tokens, updated_ms = excluded.updated_ms",
        category,
        catTokens - 1,
        nowMs,
      );
    this.sql.exec(
      "INSERT INTO ledger (day, category, credits) VALUES (?, ?, ?) ON CONFLICT(day, category) DO UPDATE SET credits = credits + excluded.credits",
      day,
      category,
      cost,
    );
    return { ok: true };
  }

  async record(category: CgCategory, status: number, latencyMs: number, nowMs = Date.now()): Promise<void> {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    this.sql.exec(
      `INSERT INTO ledger (day, category, calls, errors, latency_ms) VALUES (?, ?, 1, ?, ?)
       ON CONFLICT(day, category) DO UPDATE SET calls = calls + 1, errors = errors + excluded.errors, latency_ms = latency_ms + excluded.latency_ms`,
      day,
      category,
      status >= 400 ? 1 : 0,
      Math.round(latencyMs),
    );
  }

  async usage(): Promise<{
    total: number;
    byDay: Array<{ day: string; category: string; credits: number; calls: number; errors: number }>;
  }> {
    const byDay = this.sql
      .exec<{ day: string; category: string; credits: number; calls: number; errors: number }>(
        "SELECT day, category, credits, calls, errors FROM ledger ORDER BY day DESC, category",
      )
      .toArray();
    return { total: this.total(), byDay };
  }

  private total(): number {
    return this.sql.exec<{ c: number }>("SELECT COALESCE(SUM(credits), 0) AS c FROM ledger").one().c;
  }

  private categoryDayTotal(day: string, category: CgCategory): number {
    return this.sql
      .exec<{ c: number }>(
        "SELECT COALESCE(SUM(credits), 0) AS c FROM ledger WHERE day = ? AND category = ?",
        day,
        category,
      )
      .one().c;
  }

  private dayTotal(day: string): number {
    return this.sql.exec<{ c: number }>("SELECT COALESCE(SUM(credits), 0) AS c FROM ledger WHERE day = ?", day).one().c;
  }
}
