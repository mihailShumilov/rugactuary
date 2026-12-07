/**
 * Probe harness for the data probe (BUILD_SPEC §6.7). Node only, category "probe".
 * The API key comes from the environment (`pnpm probe` loads it with --env-file); it is never printed.
 * Every call is appended to .probe/ledger.jsonl; raw bodies go to .probe/raw/ (gitignored).
 * A credit cap across all probe sessions is enforced from the ledger (PROBE_CREDIT_CAP, default 2000).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type CoinGeckoClient,
  createCoinGeckoClient,
  type EndpointName,
  type EndpointParams,
  LocalGate,
  type RawStore,
} from "@rug-actuary/coingecko";

export const PROBE_DIR = join(new URL("../../..", import.meta.url).pathname, ".probe");
const LEDGER = join(PROBE_DIR, "ledger.jsonl");

type LedgerRow = { ts: string; fn: string; params: unknown; status: number; ms: number; rawKey: string | null };

export function ledgerRows(): LedgerRow[] {
  if (!existsSync(LEDGER)) return [];
  return readFileSync(LEDGER, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as LedgerRow);
}

export function creditsUsed(): number {
  return ledgerRows().filter((r) => r.status === 200).length;
}

const fileStore: RawStore = {
  async put(key, body) {
    const p = join(PROBE_DIR, key);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  },
};

export type Probe = {
  call<N extends EndpointName>(fn: N, params: EndpointParams<N>): Promise<{ data: unknown; rawKey: string | null }>;
  /** Credits spent by this process. */
  spent(): number;
  client: CoinGeckoClient;
};

export function createProbe(): Probe {
  const apiKey = process.env.COINGECKO_API_KEY;
  if (!apiKey) throw new Error("COINGECKO_API_KEY is not set (run via `pnpm probe` / `pnpm probe:run`).");
  const cap = Number(process.env.PROBE_CREDIT_CAP ?? 2000);
  const remaining = Math.max(0, cap - creditsUsed());
  const gate = new LocalGate(Number(process.env.CG_RPM_LIMIT ?? 450), remaining);
  const client = createCoinGeckoClient({ apiKey, gate, rawStore: fileStore });
  mkdirSync(PROBE_DIR, { recursive: true });

  return {
    client,
    spent: () => gate.spent,
    async call(fn, params) {
      const started = Date.now();
      try {
        const { data, meta } = await client.request(fn, params, { category: "probe" });
        log({
          fn,
          params: meta.params,
          path: meta.url.replace(/^https:\/\/[^/]+\/api\/v3/, ""),
          status: 200,
          ms: Date.now() - started,
          rawKey: meta.rawKey,
        });
        return { data, rawKey: meta.rawKey };
      } catch (err) {
        const status = (err as { status?: number }).status ?? 0;
        log({ fn, params, status, ms: Date.now() - started, rawKey: null, error: (err as Error).message });
        throw err;
      }
    },
  };
}

function log(row: Record<string, unknown>): void {
  appendFileSync(LEDGER, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
}

/** Compact structural summary of a JSON:API-ish response, for terminal output. */
export function summarize(data: unknown): Record<string, unknown> {
  if (data === null || typeof data !== "object") return { value: data };
  const o = data as Record<string, unknown>;
  const out: Record<string, unknown> = { keys: Object.keys(o) };
  const d = o.data;
  if (Array.isArray(d)) {
    out.count = d.length;
    out.first = truncate(d[0]);
  } else if (d && typeof d === "object") {
    out.data = truncate(d);
  }
  for (const k of ["meta", "links", "included"]) {
    if (k in o)
      out[k] = k === "included" && Array.isArray(o[k]) ? { count: (o[k] as unknown[]).length } : truncate(o[k]);
  }
  return out;
}

function truncate(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return v.length > 120 ? `${v.slice(0, 120)}…` : v;
  if (Array.isArray(v))
    return depth > 2
      ? `[array(${v.length})]`
      : [...v.slice(0, 3).map((x) => truncate(x, depth + 1)), ...(v.length > 3 ? [`…+${v.length - 3}`] : [])];
  if (v && typeof v === "object") {
    if (depth > 3) return "{…}";
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, truncate(x, depth + 1)]));
  }
  return v;
}
