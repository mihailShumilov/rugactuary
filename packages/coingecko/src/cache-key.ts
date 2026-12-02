export type QueryValue = string | number | boolean | undefined;

/** Stable query string: keys sorted, undefined dropped. */
export function canonicalQuery(params: Record<string, QueryValue>): string {
  return Object.keys(params)
    .filter((k) => params[k] !== undefined)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join("&");
}

/** Cache key = sha256(method + path + sorted params), hex (BUILD_SPEC §6.1). */
export async function cacheKey(method: string, path: string, params: Record<string, QueryValue>): Promise<string> {
  const input = `${method.toUpperCase()} ${path}?${canonicalQuery(params)}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
