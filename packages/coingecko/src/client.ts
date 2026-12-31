import { cacheKey, type QueryValue } from "./cache-key";
import { ENDPOINTS, type EndpointName, type EndpointParams } from "./endpoints";
import { AuthError, BudgetExceeded, CoinGeckoHttpError, isKeyRejection } from "./errors";
import type { CgCategory } from "./index";

export type AcquireResult = { ok: true } | { ok: false; retryAfterMs: number } | { ok: false; budgetExceeded: string };

/** Implemented by the CoinGeckoGate DO stub (Workers) and LocalGate (Node probes). */
export interface Gate {
  /**
   * `opts.dayCapFrac` (0–1]: refuse once the day's total would exceed this fraction of the daily soft cap, so a
   * lower-priority caller leaves headroom for others (e.g. reserve observations). Default 1.
   */
  acquire(category: CgCategory, cost?: number, nowMs?: number, opts?: AcquireOptions): Promise<AcquireResult>;
  record(category: CgCategory, status: number, latencyMs: number): Promise<void>;
}

export interface RawStore {
  put(key: string, body: string, meta: { url: string; fetchedAt: number; status: number }): Promise<void>;
}

export type RequestMeta = {
  endpoint: EndpointName;
  params: Record<string, QueryValue>;
  url: string; // without key
  fetchedAt: number; // unix seconds
  cache: "hit" | "miss";
  rawKey: string | null;
  status: number;
  attempts: number;
};

export type AcquireOptions = {
  dayCapFrac?: number;
  /** Refuse once this category's credits for the day would exceed this many (e.g. public UI calls). */
  categoryDayCap?: number;
};

export type ClientOptions = {
  apiKey: string;
  gate: Gate;
  baseUrl?: string;
  rawStore?: RawStore;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** Max time to wait for the gate's token bucket before giving up (ms). */
  maxGateWaitMs?: number;
  /** Passed to every gate acquire (see Gate.acquire). */
  dayCapFrac?: number;
  /** Passed to every gate acquire (see AcquireOptions.categoryDayCap). */
  categoryDayCap?: number;
};

const RETRY_DELAYS_MS = [500, 1000, 2000, 4000];
const NO_RETRY = new Set([400, 401, 403, 404]);

export function createCoinGeckoClient(opts: ClientOptions) {
  const baseUrl = opts.baseUrl ?? "https://pro-api.coingecko.com/api/v3";
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxGateWaitMs = opts.maxGateWaitMs ?? 60_000;

  async function acquire(category: CgCategory): Promise<void> {
    let waited = 0;
    for (;;) {
      const acquireOpts: AcquireOptions = {
        ...(opts.dayCapFrac === undefined ? {} : { dayCapFrac: opts.dayCapFrac }),
        ...(opts.categoryDayCap === undefined ? {} : { categoryDayCap: opts.categoryDayCap }),
      };
      const r =
        Object.keys(acquireOpts).length === 0
          ? await opts.gate.acquire(category, 1)
          : await opts.gate.acquire(category, 1, undefined, acquireOpts);
      if (r.ok) return;
      if ("budgetExceeded" in r) throw new BudgetExceeded(category, r.budgetExceeded);
      if (waited + r.retryAfterMs > maxGateWaitMs) throw new BudgetExceeded(category, "rate_wait");
      await sleep(r.retryAfterMs);
      waited += r.retryAfterMs;
    }
  }

  async function request<N extends EndpointName>(
    name: N,
    params: EndpointParams<N>,
    { category }: { category: CgCategory },
  ): Promise<{ data: unknown; meta: RequestMeta }> {
    const def = ENDPOINTS[name];
    const parsed = def.params.parse(params) as Record<string, unknown>;
    const path = (def.path as (p: Record<string, unknown>) => string)(parsed);
    const query: Record<string, QueryValue> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === undefined || (def.pathKeys as readonly string[]).includes(k)) continue;
      query[k] = v as QueryValue;
    }
    const search = new URLSearchParams(
      Object.entries(query).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)] as [string, string]])),
    ).toString();
    const url = `${baseUrl}${path}${search ? `?${search}` : ""}`;
    const key = await cacheKey("GET", path, query);

    let attempts = 0;
    for (;;) {
      attempts++;
      await acquire(category);
      const started = Date.now();
      let res: Response;
      try {
        res = await fetchImpl(url, {
          headers: { "x-cg-pro-api-key": opts.apiKey, accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        await opts.gate.record(category, 599, Date.now() - started);
        if (attempts > RETRY_DELAYS_MS.length) throw err;
        await sleep(RETRY_DELAYS_MS[attempts - 1] ?? 4000);
        continue;
      }
      await opts.gate.record(category, res.status, Date.now() - started);

      if (res.ok) {
        const body = await res.text();
        const fetchedAt = Math.floor(Date.now() / 1000);
        // fetchedAt in the key: repeated identical requests (e.g. window-end observations) never overwrite each other.
        const rawKey = `raw/${name}/${new Date(fetchedAt * 1000).toISOString().slice(0, 10).replaceAll("-", "/")}/${key}-${fetchedAt}.json`;
        await opts.rawStore?.put(rawKey, body, { url, fetchedAt, status: res.status });
        return {
          data: JSON.parse(body) as unknown,
          meta: {
            endpoint: name,
            params: query,
            url,
            fetchedAt,
            cache: "miss",
            rawKey: opts.rawStore ? rawKey : null,
            status: res.status,
            attempts,
          },
        };
      }
      const retryable = !NO_RETRY.has(res.status) && (res.status === 429 || res.status >= 500);
      if (!retryable || attempts > RETRY_DELAYS_MS.length) {
        const text = await res.text();
        // Never a CoinGeckoHttpError: callers count those as answers about a pool, not about our key.
        if (isKeyRejection(res.status, text)) throw new AuthError(res.status);
        throw new CoinGeckoHttpError(name, res.status, text.slice(0, 300));
      }
      const retryAfter = Number(res.headers.get("retry-after"));
      const base = RETRY_DELAYS_MS[attempts - 1] ?? 4000;
      await sleep(
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : base + Math.random() * base * 0.2,
      );
    }
  }

  return { request };
}

export type CoinGeckoClient = ReturnType<typeof createCoinGeckoClient>;
