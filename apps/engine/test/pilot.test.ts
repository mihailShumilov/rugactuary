import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Cohort, dueRows, ObsMap, PILOT_PREFIX, pilotTick, type Row, rowsFromPage } from "../src/pilot/m0-pilot";

const SOL = "solana_So11111111111111111111111111111111111111112";
const POOL = "Pool1111111111111111111111111111111111111111";
const item = (over: { reserve?: string; quote?: string; buys?: number; address?: string } = {}) => ({
  attributes: {
    address: over.address ?? POOL,
    pool_created_at: "2026-12-02T18:00:00Z",
    reserve_in_usd: over.reserve ?? "30000.5",
    base_token_price_usd: "0.0012",
    transactions: { h6: { buys: over.buys ?? 15, sells: 10 } },
  },
  relationships: { quote_token: { data: { id: over.quote ?? SOL } } },
});
const gate = { acquire: async () => ({ ok: true }) as const, record: async () => {} };

describe("pilot pure helpers", () => {
  it("keeps only in-scope rows and dedupes per (pool, bucket)", () => {
    const seen = new Set<string>();
    const rows = rowsFromPage(
      [
        item(),
        item(),
        item({ reserve: "1000", address: "Low1" }),
        item({ quote: "solana_Other", address: "Q1" }),
        item({ buys: 1, address: "T1" }),
      ],
      "pumpswap",
      1,
      100,
      seen,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pool: POOL, quote: "SOL", reserve_ref: 30000.5, tx_6h: 25, s: 100 });
    expect(rowsFromPage([item()], "pumpswap", 6, 100, seen)).toHaveLength(1); // other bucket is a new row
    const badDate = item({ address: "BadDate1" });
    badDate.attributes.pool_created_at = "not a date";
    expect(rowsFromPage([badDate], "pumpswap", 1, 100, seen)).toHaveLength(0);
  });

  it("observes only inside [e, e + 2 h] and only once", () => {
    const r = { pool: POOL, offset_h: 1, s: 3600 * 10 + 1200 } as Row; // e for 24 h = 34 h
    const e = 3600 * 34;
    expect(dueRows([r], {}, 24, e - 1)).toHaveLength(0);
    expect(dueRows([r], {}, 24, e)).toHaveLength(1);
    expect(dueRows([r], {}, 24, e + 7200)).toHaveLength(1);
    expect(dueRows([r], {}, 24, e + 7201)).toHaveLength(0);
    expect(dueRows([r], { [`${POOL}:1`]: { present: true, reserve_usd: 1, observed_at: e } }, 24, e)).toHaveLength(0);
  });
});

describe("pilotTick", () => {
  it("captures a wave into R2, then records a delisted observation at e", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      const body = url.includes("/megafilter")
        ? { data: url.includes("pool_created_hour_min=0.75") && url.includes("dexes=pumpswap") ? [item()] : [] }
        : { data: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const t0 = Date.UTC(2026, 11, 2, 22, 10) / 1000;
    const first = await pilotTick({ bucket: env.RAW, gate, apiKey: "k", now: () => t0, fetchImpl });
    expect(first.wave).toBe(1);
    const cohort = Cohort.parse(await (await env.RAW.get(`${PILOT_PREFIX}/cohort.json`))?.json());
    expect(cohort.rows).toHaveLength(1);
    expect(calls.every((u) => !u.includes("x-cg"))).toBe(true);

    const e = Math.floor((t0 + 24 * 3600) / 3600) * 3600;
    const later = await pilotTick({ bucket: env.RAW, gate, apiKey: "k", now: () => e + 60, fetchImpl });
    expect(later.wave).toBeNull(); // after WAVE_END (3 Dec 14:00Z): observations only
    expect(later.observed[24]).toBe(1);
    const obs = ObsMap.parse(await (await env.RAW.get(`${PILOT_PREFIX}/obs-24h.json`))?.json());
    expect(obs[`${POOL}:1`]).toMatchObject({ present: false, reserve_usd: null });
  });
});
