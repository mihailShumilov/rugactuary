import { describe, expect, it } from "vitest";
import { commitMemo, MEMO_MAX_BYTES, MemoTooLong, protocolMemo, resolveMemo } from "./memo";

const H = "a".repeat(64);
const G = "b".repeat(64);

describe("memo formats", () => {
  it("protocol", () => expect(protocolMemo(H, G)).toBe(`RA1|protocol|${H}|${G}`));

  it("commit", () => {
    const m = commitMemo({ batchId: "c-2026-12-03T10:15Z", root: H, n: 42, modelHash: G, protocolSha256: H });
    expect(m).toBe(`RA1|commit|c-2026-12-03T10:15Z|${H}|n=42|m=bbbbbbbbbbbb|p=aaaaaaaaaaaa`);
    expect(new TextEncoder().encode(m).length).toBeLessThanOrEqual(MEMO_MAX_BYTES);
  });

  it("resolve rounds brier to 4 dp", () => {
    expect(resolveMemo({ batchId: "r-1", root: H, n: 3, brier: 0.123456, forHash: G })).toContain("brier=0.1235");
  });

  it("rejects non-hex hashes and oversize memos", () => {
    expect(() => protocolMemo("xyz", G)).toThrow(TypeError);
    expect(() => commitMemo({ batchId: "x".repeat(500), root: H, n: 1, modelHash: G, protocolSha256: H })).toThrow(
      MemoTooLong,
    );
  });
});
