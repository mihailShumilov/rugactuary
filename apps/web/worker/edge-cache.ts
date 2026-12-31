/**
 * Edge cache (`caches.default`) for GET answers that are the same for every client (security review m5). Off in
 * MODE=fixtures and where the Cache API is absent (unit tests).
 */
import type { Context } from "hono";

/** How long a last good answer may stand in for a failing one (e.g. "D1 DB is overloaded"). */
export const STALE_IF_ERROR_S = 3_600;

const cacheOf = (mode: string): Cache | null =>
  mode === "fixtures" || typeof caches === "undefined" ? null : caches.default;

// The mode is part of the key: switching to replay must not serve answers cached in live (they say mode "live").
const keyOf = (mode: string, path: string, kind: "fresh" | "stale" = "fresh") =>
  new Request(`https://edge-cache.internal/${kind === "stale" ? "stale/" : ""}${mode}${path}`, { method: "GET" });

type Ctx = Pick<Context, "executionCtx">;

async function background(c: Ctx, work: Promise<unknown>): Promise<void> {
  try {
    c.executionCtx.waitUntil(work);
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    await work; // no execution context (e.g. app.request in tests)
  }
}

/** Our own refusals (4xx) are answers; anything else that throws is a failure a stored copy may cover. */
const isRefusal = (e: unknown) => {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === "number" && status < 500;
};

/**
 * Serves the stored answer, else builds one and stores a 200 by its cache-control. With `staleIfError` a failed build
 * is answered with the last good copy (at most an hour old, `x-rug-actuary-stale: 1`; its `generated_at` is its own).
 */
export async function edgeCached<E extends { Bindings: { MODE: string } }>(
  c: Context<E>,
  build: () => Promise<Response>,
  opts: { staleIfError?: boolean } = {},
): Promise<Response> {
  const mode = (c.env as { MODE: string }).MODE;
  const cache = cacheOf(mode);
  if (!cache) return build();
  const u = new URL(c.req.url);
  const path = `${u.pathname}${u.search}`;
  const hit = await cache.match(keyOf(mode, path));
  if (hit) return new Response(hit.body, hit);
  let res: Response;
  try {
    res = await build();
  } catch (e) {
    const old = opts.staleIfError && !isRefusal(e) ? await cache.match(keyOf(mode, path, "stale")) : undefined;
    if (!old) throw e;
    console.error(
      JSON.stringify({
        level: "error",
        event: "api.served_stale",
        path: u.pathname,
        error: e instanceof Error ? e.name : "unknown",
      }),
    );
    const out = new Response(old.body, old);
    out.headers.set("cache-control", "no-store");
    out.headers.set("x-rug-actuary-stale", "1");
    return out;
  }
  if (res.status === 200) {
    const puts = [cache.put(keyOf(mode, path), res.clone())];
    if (opts.staleIfError) {
      const copy = new Response(res.clone().body, res);
      copy.headers.set("cache-control", `public, max-age=${STALE_IF_ERROR_S}`);
      puts.push(cache.put(keyOf(mode, path, "stale"), copy));
    }
    await background(c, Promise.all(puts));
  }
  return res;
}

/** A computed JSON value shared by requests at one location. `name` is ours, never client input. */
export async function cachedValue<T>(
  c: Ctx,
  mode: string,
  name: string,
  ttlS: number,
  build: () => Promise<T>,
): Promise<T> {
  const cache = cacheOf(mode);
  const key = keyOf(mode, `/value/${name}`);
  const hit = await cache?.match(key);
  if (hit) return (await hit.json()) as T;
  const value = await build();
  if (cache) {
    const res = Response.json(value, { headers: { "cache-control": `public, max-age=${ttlS}` } });
    await background(c, cache.put(key, res));
  }
  return value;
}
