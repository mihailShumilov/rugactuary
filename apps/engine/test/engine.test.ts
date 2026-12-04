import { env, exports } from "cloudflare:workers";
import { GateUsageSnapshot } from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import { recordSolPrice, SOL_PRICE_RETENTION_S } from "../src/collector/sol-price";
import { GATE_USAGE_RETENTION_S, recordGateUsage } from "../src/gate/usage-snapshot";

describe("SOL price snapshot (ADR 008, M3)", () => {
  it("stores CoinGecko SOL/USD, prunes old rows and rejects a malformed response", async () => {
    const now = 1_796_284_800;
    await env.DB.prepare("INSERT INTO sol_price_snapshots (observed_at, usd) VALUES (?, 100)")
      .bind(now - SOL_PRICE_RETENTION_S - 1)
      .run();
    const calls: string[] = [];
    const cg = {
      request: async (name: "simplePriceSol") => {
        calls.push(name);
        return { data: { solana: { usd: 151.25 } } };
      },
    };
    expect(await recordSolPrice(env.DB, cg, now)).toBe(151.25);
    expect(calls).toEqual(["simplePriceSol"]);
    const rows = await env.DB.prepare("SELECT observed_at, usd FROM sol_price_snapshots").all();
    expect(rows.results).toEqual([{ observed_at: now, usd: 151.25 }]);
    const bad = { request: async () => ({ data: { solana: { usd: "x" } } }) };
    await expect(recordSolPrice(env.DB, bad, now + 900)).rejects.toThrow();
  });
});

describe("admin", () => {
  it("rejects requests without a bearer token", async () => {
    const res = await exports.default.fetch("http://engine/admin/health");
    expect(res.status).toBe(401);
  });

  it("accepts the admin token", async () => {
    const res = await exports.default.fetch("http://engine/admin/health", {
      headers: { authorization: "Bearer test-admin-token-0123456789-abcdefgh" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, mode: "fixtures" });
  });
});

describe("CoinGeckoGate", () => {
  it("records credits and enforces the token bucket", async () => {
    const gate = env.CG_GATE.get(env.CG_GATE.idFromName("test-bucket"));
    const t = Date.UTC(2026, 11, 3);
    for (let i = 0; i < 450; i++) expect(await gate.acquire("probe", 1, t)).toEqual({ ok: true });
    const blocked = await gate.acquire("probe", 1, t);
    expect(blocked.ok).toBe(false);
    expect(blocked).toHaveProperty("retryAfterMs");
    expect(await gate.acquire("probe", 1, t + 1_000)).toEqual({ ok: true });
    expect((await gate.usage()).total).toBe(451);
  });

  it("caps the backfill category at half the RPM, leaving the rest to the forward categories", async () => {
    const gate = env.CG_GATE.get(env.CG_GATE.idFromName("test-share"));
    const t = Date.UTC(2026, 11, 3);
    for (let i = 0; i < 225; i++) expect(await gate.acquire("backfill", 1, t)).toEqual({ ok: true });
    expect(await gate.acquire("backfill", 1, t)).toMatchObject({ ok: false, retryAfterMs: expect.any(Number) });
    for (let i = 0; i < 225; i++) expect(await gate.acquire("collector", 1, t)).toEqual({ ok: true });
    expect((await gate.acquire("collector", 1, t)).ok).toBe(false);
  });

  it("refuses beyond the daily soft cap", async () => {
    const gate = env.CG_GATE.get(env.CG_GATE.idFromName("test-cap"));
    expect(await gate.acquire("backfill", 30_001, Date.UTC(2026, 11, 3))).toEqual({
      ok: false,
      budgetExceeded: "daily",
    });
  });

  it("refuses a low-priority acquire above its share of the daily cap, but not a full-priority one", async () => {
    const gate = env.CG_GATE.get(env.CG_GATE.idFromName("test-reserved"));
    const t = Date.UTC(2026, 11, 3);
    expect(await gate.acquire("collector", 25_500, t)).toEqual({ ok: true }); // 85 % of 30k
    expect(await gate.acquire("collector", 1, t + 1, { dayCapFrac: 0.85 })).toEqual({
      ok: false,
      budgetExceeded: "daily_reserved",
    });
    expect(await gate.acquire("collector", 1, t + 2)).toEqual({ ok: true });
  });

  it("caps one category per day without touching the others (public UI calls)", async () => {
    const gate = env.CG_GATE.get(env.CG_GATE.idFromName("test-cat-cap"));
    const t = Date.UTC(2026, 11, 4);
    expect(await gate.acquire("ui", 2, t, { categoryDayCap: 3 })).toEqual({ ok: true });
    expect(await gate.acquire("ui", 1, t + 1, { categoryDayCap: 3 })).toEqual({ ok: true });
    expect(await gate.acquire("ui", 1, t + 2, { categoryDayCap: 3 })).toEqual({
      ok: false,
      budgetExceeded: "category_daily",
    });
    expect(await gate.acquire("collector", 1, t + 3, { categoryDayCap: 3 })).toEqual({ ok: true });
    // next UTC day: the UI category starts from zero
    expect(await gate.acquire("ui", 1, t + 86_400_000, { categoryDayCap: 3 })).toEqual({ ok: true });
  });

  it("applies the fixed ui day cap even when the caller passes none", async () => {
    const gate = env.CG_GATE.get(env.CG_GATE.idFromName("test-ui-fixed"));
    const t = Date.UTC(2026, 11, 5);
    expect(await gate.acquire("ui", 2000, t)).toEqual({ ok: true });
    expect(await gate.acquire("ui", 1, t + 1)).toEqual({ ok: false, budgetExceeded: "category_daily" });
    expect(await gate.acquire("collector", 1, t + 2)).toEqual({ ok: true });
  });
});

describe("gate usage snapshot (for the web /api/status)", () => {
  it("records the gate ledger to D1, validated, and prunes snapshots older than the retention", async () => {
    const gate = env.CG_GATE.get(env.CG_GATE.idFromName("test-usage"));
    expect(await gate.acquire("collector", 7, Date.UTC(2026, 11, 3))).toEqual({ ok: true });
    const now = 1_796_300_000;
    await env.DB.prepare("INSERT INTO gate_usage_snapshots (computed_at, json) VALUES (?, '{}')")
      .bind(now - GATE_USAGE_RETENTION_S - 1)
      .run();
    const snap = await recordGateUsage(env.DB, gate, now);
    expect(snap).toMatchObject({ v: 1, computed_at: now, credits_total: 7 });
    expect(snap.by_day[0]).toMatchObject({ category: "collector", credits: 7 });
    const rows = await env.DB.prepare("SELECT computed_at, json FROM gate_usage_snapshots ORDER BY computed_at").all<{
      computed_at: number;
      json: string;
    }>();
    expect(rows.results.map((r) => r.computed_at)).toEqual([now]);
    expect(GateUsageSnapshot.parse(JSON.parse(rows.results[0]?.json ?? "{}"))).toEqual(snap);
  });
});
