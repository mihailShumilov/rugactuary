import { env } from "cloudflare:workers";
import type { AcquireResult, Gate } from "@rug-actuary/coingecko";
import { openKeyOutage, WEB_AGGREGATE_NAMES } from "@rug-actuary/db";
import { beforeEach, describe, expect, it } from "vitest";
import { makeClient } from "../src/collector/cg";
import { LATE_AFTER_S, outageTick } from "../src/collector/collect";
import { checkKey } from "../src/collector/key-health";
import { refreshWebAggregates, WEB_AGGREGATES_EVERY_S } from "../src/export/web-aggregates";

const okGate: Gate = { acquire: async () => ({ ok: true }) as AcquireResult, record: async () => {} };
const noBudget: Gate = { acquire: async () => ({ ok: false, budgetExceeded: "hard_cap" }), record: async () => {} };
const T = 1_798_800_000;

type Answer = { status: number; code?: number };
const OK: Answer = { status: 200 };
const REJECTED: Answer = { status: 401 };

/** Answers the probes in order and returns whether cron jobs may call CoinGecko, and how many calls it took. */
async function check(answers: Answer[], now = T, gate = okGate) {
  let calls = 0;
  const fetchImpl = (async () => {
    const a = answers[calls++];
    if (a === undefined) throw new Error("unexpected call");
    const body = a.status === 200 ? { data: [] } : { status: { error_code: a.code ?? 0 } };
    return new Response(JSON.stringify(body), { status: a.status });
  }) as typeof fetch;
  const cg = makeClient({ apiKey: "test-key", gate, fetchImpl });
  const usable = await checkKey({ db: env.DB, cg, now: () => now, log: () => {}, sleep: async () => {} });
  return { usable, calls };
}
const outages = async () => (await env.DB.prepare("SELECT * FROM cg_key_outages ORDER BY id").all()).results;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM cg_key_outages").run();
});

describe("CoinGecko key health", () => {
  it("an accepted key costs one call and records nothing", async () => {
    expect(await check([OK])).toEqual({ usable: true, calls: 1 });
    expect(await outages()).toEqual([]);
  });

  it("opens an outage only when a second probe agrees", async () => {
    expect(await check([REJECTED, OK])).toEqual({ usable: true, calls: 2 });
    expect(await outages()).toEqual([]);
    expect(await check([REJECTED, REJECTED])).toEqual({ usable: false, calls: 2 });
    expect(await openKeyOutage(env.DB)).toBe(T);
    expect(await outages()).toMatchObject([{ reason: "http_401", ended_at: null }]);
  });

  it("an expired key may also answer 400 or 403", async () => {
    for (const a of [{ status: 400, code: 10011 }, { status: 403 }, { status: 400, code: 10005 }]) {
      await env.DB.prepare("DELETE FROM cg_key_outages").run();
      expect((await check([a, a])).usable).toBe(false);
    }
  });

  it("stays closed with one probe per tick, and the first accepted probe reopens the feed", async () => {
    await check([REJECTED, REJECTED]);
    expect(await check([REJECTED], T + 900)).toEqual({ usable: false, calls: 1 });
    expect(await outages()).toMatchObject([{ started_at: T, last_checked_at: T + 900, ended_at: null }]);
    expect(await check([OK], T + 1800)).toEqual({ usable: true, calls: 1 });
    expect(await outages()).toMatchObject([{ started_at: T, ended_at: T + 1800 }]);
    expect(await openKeyOutage(env.DB)).toBeNull();
  });

  it("our own budget or an unrelated error never changes the state", async () => {
    expect((await check([{ status: 404 }])).usable).toBe(true);
    expect((await check([], T, noBudget)).usable).toBe(true);
    await check([REJECTED, REJECTED]);
    expect((await check([], T, noBudget)).usable).toBe(false);
    expect(await outages()).toMatchObject([{ ended_at: null }]);
  });

  it("no key configured is an outage", async () => {
    expect(await checkKey({ db: env.DB, cg: null, now: () => T, log: () => {} })).toBe(false);
    expect(await outages()).toMatchObject([{ reason: "missing_key" }]);
  });
});

describe("tick during an outage", () => {
  it("closes overdue points as late and leaves the others pending", async () => {
    const add = (pool: string, due: number, status = "pending") =>
      env.DB.prepare("INSERT INTO decision_points (pool_address, offset_h, due_at, status) VALUES (?, 1, ?, ?)")
        .bind(pool, due, status)
        .run();
    await add("late", T - LATE_AFTER_S - 1);
    await add("edge", T - LATE_AFTER_S);
    await add("future", T + 60);
    await add("done", T - 9_000, "done");
    expect(await outageTick({ db: env.DB, now: () => T, modelHash: null })).toEqual({ late: 1, swept: 0 });
    const { results } = await env.DB.prepare(
      "SELECT pool_address, status, reason FROM decision_points ORDER BY 1",
    ).all();
    expect(results).toEqual([
      { pool_address: "done", status: "done", reason: null },
      { pool_address: "edge", status: "pending", reason: null },
      { pool_address: "future", status: "pending", reason: null },
      { pool_address: "late", status: "skipped", reason: "late" },
    ]);
  });
});

describe("stored counts for the site", () => {
  it("are recomputed when due, one row only", async () => {
    expect(await refreshWebAggregates(env.DB, T)).toBe(true);
    expect(await refreshWebAggregates(env.DB, T + WEB_AGGREGATES_EVERY_S - 1)).toBe(false);
    expect(await refreshWebAggregates(env.DB, T + WEB_AGGREGATES_EVERY_S)).toBe(true);
    const { results } = await env.DB.prepare("SELECT computed_at, json FROM web_aggregates").all<{ json: string }>();
    expect(results).toMatchObject([{ computed_at: T + WEB_AGGREGATES_EVERY_S }]);
    expect(Object.keys(JSON.parse(results[0]?.json ?? "{}"))).toEqual(WEB_AGGREGATE_NAMES);
  });
});
