import { describe, expect, it } from "vitest";
import { MODEL_MEMO_BLACKOUT, modelMemoBlackoutRefusal } from "./model-guard";

describe("ADR 011 model memo blackout", () => {
  it("refuses from 10 Dec 00:00 UTC until 12 Dec 19:00 UTC, allows outside", () => {
    const { from, until } = MODEL_MEMO_BLACKOUT;
    expect(modelMemoBlackoutRefusal(from - 1)).toBeNull();
    expect(modelMemoBlackoutRefusal(from)).toMatch(/ADR 011/);
    expect(modelMemoBlackoutRefusal(until - 1)).toMatch(/ADR 011/);
    expect(modelMemoBlackoutRefusal(until)).toBeNull();
    expect(new Date(until * 1000).toISOString()).toBe("2026-12-12T19:00:00.000Z");
    expect(new Date(from * 1000).toISOString()).toBe("2026-12-10T00:00:00.000Z");
  });
});
