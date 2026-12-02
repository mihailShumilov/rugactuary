import { describe, expect, it } from "vitest";
import { app } from "./app";

describe("web worker", () => {
  it("serves /api/health with mode headers", async () => {
    const res = await app.request("/api/health", {}, { MODE: "fixtures" });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-rug-actuary-mode")).toBe("fixtures");
    expect(await res.json()).toEqual({ ok: true, mode: "fixtures" });
  });

  it("returns a typed 404 for unknown API routes", async () => {
    const res = await app.request("/api/nope", {}, { MODE: "live" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "not_found", message: "Unknown API route" } });
  });
});
