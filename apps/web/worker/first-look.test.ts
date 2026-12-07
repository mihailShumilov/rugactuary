import { FirstLookResponse, WSOL_MINT } from "@rug-actuary/core";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "./app";
import { FIXTURE_NOT_FOUND_MINT, resetFirstLookMemo } from "./first-look";
import { DAILY_CAPS } from "./guards";
import { allowAll, denyAll, fakeD1 } from "./test-helpers";

const MINT = "9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump";
const NOW = Math.floor(Date.now() / 1000);

/** D1 stand-in answering only the base-rate count. */
function countDb(n: number, dead: number) {
  const sql: string[] = [];
  const db = {
    prepare(q: string) {
      sql.push(q);
      const stmt = {
        bind: () => stmt,
        first: async () => {
          if (!q.includes("COUNT(*) AS n")) throw new Error(`unexpected SQL in test: ${q}`);
          return { n, dead };
        },
      };
      return stmt;
    },
  };
  return { db: db as unknown as D1Database, sql };
}

const pool = (over: Record<string, unknown> = {}) => ({
  address: "2RYivmd6dVWV446RGksBMFWX4CJgonkUWeZd5s3k1nFc",
  dex: "pumpswap",
  quote_mint: WSOL_MINT,
  quote_symbol: "SOL",
  created_at: NOW - 15 * 60,
  reserve_usd: 30_000,
  price_usd: 0.0001,
  tx_h1: 90,
  tx_h6: 90,
  vol_h1_usd: 20_000,
  vol_h6_usd: 20_000,
  ...over,
});

function engine(answer: unknown) {
  const calls: string[] = [];
  return {
    calls,
    rpc: {
      firstLook: async (m: string) => {
        calls.push(m);
        return answer;
      },
    },
  };
}

const live = (extra: Record<string, unknown>) => ({
  MODE: "live",
  DB: countDb(40, 10).db,
  PUBLIC: {} as R2Bucket,
  WALLET_LIMITER: allowAll(),
  API_LIMITER: allowAll(),
  ...extra,
});
const get = (env: Record<string, unknown>, mint = MINT) => app.request(`/api/token/${mint}/first-look`, {}, env);

describe("GET /api/token/:mint/first-look", () => {
  beforeEach(() => resetFirstLookMemo());

  it("live: engine pools + checklist + base rate, never committed", async () => {
    const e = engine({
      ok: true,
      fetched_at: NOW,
      pools: [pool({ dex: "raydium", address: "H7ZzaNg9skcjn6VnUQApg66hXAfEzP2fZqaV8Z34LzV8" }), pool()],
    });
    const res = await get(live({ ENGINE: e.rpc }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const body = FirstLookResponse.parse(await res.json());
    expect(e.calls).toEqual([MINT]);
    expect(body.committed).toBe(false);
    expect(body.synthetic).toBe(false);
    // the scope-DEX pool is the one assessed, the other is listed
    expect(body.pool.dex).toBe("pumpswap");
    expect(body.other_pools.map((p) => p.dex)).toEqual(["raydium"]);
    expect(body.assessment.verdict).toBe("on_track");
    expect(body.assessment.next_point?.offset_h).toBe(1);
    expect(body.base_rate).toMatchObject({ n: 40, dead: 10, rate: 0.25, label: "Rug Actuary estimate" });
    expect(body.attribution).toBe("Data provided by CoinGecko · On-chain data provided by GeckoTerminal");
  });

  it("maps engine failures to honest errors, never a 200", async () => {
    const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;
    const nf = await get(live({ ENGINE: engine({ ok: false, reason: "not_found" }).rpc }));
    expect(nf.status).toBe(404);
    expect(await code(nf)).toBe("not_found");
    const budget = await get(live({ ENGINE: engine({ ok: false, reason: "budget" }).rpc }));
    expect(budget.status).toBe(503);
    expect(await code(budget)).toBe("budget");
    expect((await get(live({ ENGINE: engine({ nonsense: 1 }).rpc }))).status).toBe(503);
    expect((await get(live({ ENGINE: undefined }))).status).toBe(503);
    const thrower = { firstLook: async () => Promise.reject(new Error("rpc down")) };
    expect((await get(live({ ENGINE: thrower }))).status).toBe(503);
  });

  it("caps cache misses per client per day (each can cost a credit)", async () => {
    const usage = fakeD1();
    const counts = countDb(40, 10).db;
    const db = {
      prepare: (q: string) => (q.includes("web_daily_usage") ? usage.prepare(q) : counts.prepare(q)),
    } as unknown as D1Database;
    const e = engine({ ok: true, fetched_at: NOW, pools: [pool()] });
    const env = live({ ENGINE: e.rpc, DB: db, IP_HASH_SECRET: "s".repeat(40) });
    const cap = DAILY_CAPS.first_look_ip;
    for (let i = 0; i < cap; i++) expect((await get(env)).status).toBe(200);
    const over = await get(env);
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe("daily_limit");
    expect(e.calls).toHaveLength(cap);
  });

  it("replay never calls the engine; bad mints and rate limits stop before it", async () => {
    const e = engine({ ok: true, fetched_at: NOW, pools: [pool()] });
    const replay = await get(live({ ENGINE: e.rpc, MODE: "replay" }));
    expect(replay.status).toBe(503);
    expect(((await replay.json()) as { error: { code: string } }).error.code).toBe("replay");
    expect((await get(live({ ENGINE: e.rpc }), "not-a-mint")).status).toBe(400);
    expect((await get(live({ ENGINE: e.rpc, WALLET_LIMITER: denyAll() }))).status).toBe(429);
    // no limiter binding outside fixtures: fail closed
    expect((await get(live({ ENGINE: e.rpc, WALLET_LIMITER: undefined }))).status).toBe(429);
    expect(e.calls).toEqual([]);
  });

  it("fixtures: a synthetic pool, marked synthetic, with the pack's base rate", async () => {
    const res = await get({ MODE: "fixtures" });
    expect(res.status).toBe(200);
    const body = FirstLookResponse.parse(await res.json());
    expect(body.synthetic).toBe(true);
    expect(body.mode).toBe("fixtures");
    expect(body.pool.dex).toBe("pump-fun"); // mint ends in "pump": still on the bonding curve
    expect(body.assessment.verdict).toBe("out_of_scope");
    expect(body.base_rate.label).toBe("Rug Actuary estimate");
    const swap = FirstLookResponse.parse(
      await (await get({ MODE: "fixtures" }, "D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs")).json(),
    );
    expect(swap.pool.dex).toBe("pumpswap");
    expect(swap.assessment.verdict).toBe("on_track");
    expect((await get({ MODE: "fixtures" }, FIXTURE_NOT_FOUND_MINT)).status).toBe(404);
  });
});
