import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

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
});
