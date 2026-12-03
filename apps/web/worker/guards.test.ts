import { describe, expect, it, vi } from "vitest";
import {
  allowedByLimiter,
  BodyTooLarge,
  clientDailyKey,
  consumeDailyBudget,
  DAILY_CAPS,
  dailyBudgetLeft,
  readBodyCapped,
} from "./guards";
import { checkSolPrice } from "./sol-price-check";
import { fakeD1 } from "./test-helpers";

describe("per-client daily key and read-only check (n2)", () => {
  it("hashes day|ip (no raw IP), changes daily, and prunes old rows on a counted build", async () => {
    const day = 1_796_284_800;
    const k1 = await clientDailyKey("203.0.113.7", day);
    expect(k1).toMatch(/^build_ip:[0-9a-f]{16}$/);
    expect(k1).not.toContain("203");
    expect(await clientDailyKey("203.0.113.7", day + 86_400)).not.toBe(k1);
    const db = fakeD1();
    const env = { MODE: "live", DB: db };
    db.counts.set("2026-11-01|build_ip:old", 3);
    expect(await dailyBudgetLeft(env, k1, day)).toBe(true);
    db.counts.set(`2026-12-03|${k1}`, DAILY_CAPS.build_ip);
    expect(await dailyBudgetLeft(env, k1, day)).toBe(false);
    expect(await consumeDailyBudget(env, "build", day)).toBe(true);
    expect(db.counts.has("2026-11-01|build_ip:old")).toBe(false);
  });
});

function streamed(chunks: number[]): Request {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const n of chunks) c.enqueue(new Uint8Array(n).fill(65));
      c.close();
    },
  });
  // No Content-Length: the cap must hold on the streamed byte count (m2).
  return new Request("https://x/", { method: "POST", body, duplex: "half" } as RequestInit);
}

describe("readBodyCapped", () => {
  it("returns the body under the cap and throws past it without Content-Length", async () => {
    expect((await readBodyCapped(streamed([10, 20]), 30)).length).toBe(30);
    await expect(readBodyCapped(streamed([10, 20, 1]), 30)).rejects.toBeInstanceOf(BodyTooLarge);
  });
  it("refuses a declared Content-Length above the cap", async () => {
    const req = new Request("https://x/", { method: "POST", body: "x".repeat(50) });
    await expect(readBodyCapped(req, 10)).rejects.toBeInstanceOf(BodyTooLarge);
  });
});

describe("allowedByLimiter (fail closed)", () => {
  it("allows only fixtures without a binding; refuses on limiter errors", async () => {
    expect(await allowedByLimiter({ MODE: "fixtures" }, undefined, "k")).toBe(true);
    expect(await allowedByLimiter({ MODE: "live" }, undefined, "k")).toBe(false);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await allowedByLimiter({ MODE: "live" }, { limit: async () => Promise.reject(new Error("x")) }, "k")).toBe(
      false,
    );
    err.mockRestore();
  });
});

describe("consumeDailyBudget", () => {
  it("counts per UTC day and kind, refuses past the cap and without D1", async () => {
    const db = fakeD1();
    const env = { MODE: "live", DB: db };
    const day = 1_796_284_800;
    db.counts.set("2026-12-03|rpc", DAILY_CAPS.rpc - 1);
    expect(await consumeDailyBudget(env, "rpc", day)).toBe(true);
    expect(await consumeDailyBudget(env, "rpc", day)).toBe(false);
    expect(await consumeDailyBudget(env, "build", day)).toBe(true);
    expect(await consumeDailyBudget(env, "rpc", day + 86_400)).toBe(true);
    expect(await consumeDailyBudget({ MODE: "live" }, "rpc", day)).toBe(false);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await consumeDailyBudget({ MODE: "live", DB: fakeD1({ failing: true }) }, "rpc", day)).toBe(false);
    err.mockRestore();
  });
});

describe("checkSolPrice", () => {
  const tip = { absoluteSlot: 1_000_000n, blockHeight: 900_000n };
  const ok = { jupiter: { usdPrice: 150, blockId: 999_900 }, tip, reference: { usd: 151, observedAt: 0 }, nowS: 60 };
  it("accepts a fresh, in-band price close to CoinGecko", () => {
    expect(checkSolPrice(ok)).toEqual({ ok: true, usd: 150, refUsd: 151 });
  });
  it("refuses out of band, stale, divergent, unreferenced, or with no chain tip", () => {
    expect(checkSolPrice({ ...ok, jupiter: { usdPrice: 20, blockId: 999_900 } }).ok).toBe(false);
    expect(checkSolPrice({ ...ok, jupiter: { usdPrice: 2_000, blockId: 999_900 } }).ok).toBe(false);
    expect(checkSolPrice({ ...ok, jupiter: { usdPrice: 150, blockId: 990_000 } }).ok).toBe(false);
    expect(checkSolPrice({ ...ok, reference: { usd: 156, observedAt: 0 } }).ok).toBe(false);
    expect(checkSolPrice({ ...ok, reference: null }).ok).toBe(false);
    expect(checkSolPrice({ ...ok, tip: null }).ok).toBe(false);
  });
});
