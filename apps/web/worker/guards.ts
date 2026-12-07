/**
 * Request guards shared by the Blink POST, /api/buy/build and /api/rpc (ADR 008, security review M1, m1–m3).
 * - `readBodyCapped`: streams the body and stops at the cap (no trust in Content-Length).
 * - `allowedByLimiter`: Workers Rate Limiting, fail CLOSED (a missing binding outside fixtures, or a limiter error,
 *   refuses the request).
 * - `consumeDailyBudget`: a global per-UTC-day counter in D1 (`web_daily_usage`): a kill switch over all IPs and
 *   Cloudflare locations. D1 is the simplest store the web Worker already binds (no DO, no KV); one UPSERT per
 *   request. Fails closed when D1 is missing or errors.
 */

export type GuardEnv = { MODE: string; DB?: D1Database };

export class BodyTooLarge extends Error {
  override name = "BodyTooLarge";
}

/** Read at most `max` bytes; throws BodyTooLarge as soon as the stream passes the cap. */
export async function readBodyCapped(req: Request, max: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) throw new BodyTooLarge();
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function logError(event: string, e: unknown) {
  console.error(JSON.stringify({ level: "error", event, error: e instanceof Error ? e.name : "unknown" }));
}

/** Per-IP limit. Fixtures without a binding: allowed. Otherwise a missing binding or a limiter error refuses. */
export async function allowedByLimiter(env: GuardEnv, limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (!limiter) return env.MODE === "fixtures";
  try {
    return (await limiter.limit({ key })).success;
  } catch (e) {
    logError("ratelimit.failed", e);
    return false;
  }
}

export type DailyKind = "rpc" | "build" | "build_attempt" | "build_ip" | "first_look_ip";

/**
 * Daily caps. `rpc`, `build` (successful, simulated builds) and `build_attempt` (every request that reaches the
 * Jupiter call, counted before it; follow-up p1) are global; `build_ip` is per client per day (review n2), keyed by
 * an HMAC of `day|ip` (p2) so no raw IP is stored. Generous for a demo, small next to the Helius plan.
 */
export const DAILY_CAPS: Record<DailyKind, number> = {
  rpc: 20_000,
  build: 2_000,
  build_attempt: 10_000,
  build_ip: 50,
  /** First looks that miss the edge cache, per client per day (each costs a CoinGecko credit; security review 7 Dec). */
  first_look_ip: 40,
};
/** Per-client rows are pruned after this many days. */
export const DAILY_USAGE_RETENTION_DAYS = 7;
/** Minimum length of `IP_HASH_SECRET`; shorter values are treated as absent. */
export const IP_HASH_SECRET_MIN_LENGTH = 32;

const dayOf = (nowS: number) => new Date(nowS * 1000).toISOString().slice(0, 10);

/**
 * `build_ip:<16 hex>` = HMAC-SHA256(IP_HASH_SECRET, `day|ip`), truncated (follow-up p2). Keyed so the stored value
 * cannot be reversed by hashing the IPv4 space; changes daily; the IP itself is never stored. Returns null when the
 * secret is absent or too short: the caller then skips the per-client sub-cap and relies on the global caps only.
 */
export async function clientDailyKey(
  secret: string | undefined,
  ip: string,
  nowS: number,
  kind: "build_ip" | "first_look_ip" = "build_ip",
): Promise<string | null> {
  if (!secret || secret.length < IP_HASH_SECRET_MIN_LENGTH) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${dayOf(nowS)}|${ip}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${kind}:${hex.slice(0, 16)}`;
}

const capOf = (key: string): number => {
  const i = key.indexOf(":");
  return DAILY_CAPS[(i === -1 ? key : key.slice(0, i)) as DailyKind];
};

/** Read-only check: today's count for `key` is below its cap. False when the counter is unavailable. */
export async function dailyBudgetLeft(env: GuardEnv, key: string, nowS: number): Promise<boolean> {
  if (!env.DB) return false;
  try {
    const row = await env.DB.prepare("SELECT count FROM web_daily_usage WHERE day = ? AND kind = ?")
      .bind(dayOf(nowS), key)
      .first<{ count: number }>();
    return (row?.count ?? 0) < capOf(key);
  } catch (e) {
    logError("daily_budget.failed", e);
    return false;
  }
}

/** Count one request for `key`; false when today's cap is reached or the counter is unavailable. */
export async function consumeDailyBudget(env: GuardEnv, key: string, nowS: number): Promise<boolean> {
  if (!env.DB) return false;
  try {
    const row = await env.DB.prepare(
      "INSERT INTO web_daily_usage (day, kind, count) VALUES (?, ?, 1) " +
        "ON CONFLICT (day, kind) DO UPDATE SET count = count + 1 RETURNING count",
    )
      .bind(dayOf(nowS), key)
      .first<{ count: number }>();
    if (key === "build")
      await env.DB.prepare("DELETE FROM web_daily_usage WHERE day < ?")
        .bind(dayOf(nowS - DAILY_USAGE_RETENTION_DAYS * 86_400))
        .run();
    return row !== null && row.count <= capOf(key);
  } catch (e) {
    logError("daily_budget.failed", e);
    return false;
  }
}
