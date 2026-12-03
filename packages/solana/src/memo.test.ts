import { describe, expect, it } from "vitest";
import {
  commitMemo,
  confirmatoryMemo,
  MEMO_MAX_BYTES,
  MemoTooLong,
  modelMemo,
  parseMemo,
  protocolMemo,
  resolveMemo,
} from "./memo";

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

describe("parseMemo", () => {
  it("round-trips every RA1 format", () => {
    expect(parseMemo(protocolMemo(H, G))).toEqual({ kind: "protocol", protocolSha256: H, modelHash: G });
    expect(
      parseMemo(commitMemo({ batchId: "c-2026-12-03T10:15Z", root: H, n: 42, modelHash: G, protocolSha256: H })),
    ).toEqual({
      kind: "commit",
      batchId: "c-2026-12-03T10:15Z",
      root: H,
      n: 42,
      model12: G.slice(0, 12),
      protocol12: H.slice(0, 12),
    });
    expect(parseMemo(resolveMemo({ batchId: "r-1", root: H, n: 3, brier: Number.NaN, forHash: G }))).toMatchObject({
      kind: "resolve",
      brier: "NaN",
      for12: G.slice(0, 12),
    });
    expect(parseMemo(modelMemo(H, G))).toEqual({ kind: "model", modelHash: H, prev12: G.slice(0, 12) });
    expect(confirmatoryMemo(H, 1797292800)).toBe(`RA1|confirmatory|${H}|at=1797292800`);
    expect(parseMemo(confirmatoryMemo(H, 1797292800))).toEqual({
      kind: "confirmatory",
      resultSha256: H,
      analysisAt: 1797292800,
    });
    expect(parseMemo(`RA1|confirmatory|${H}|at=-1`)).toBeNull();
    expect(() => confirmatoryMemo("nope", 1)).toThrow(TypeError);
  });

  it("returns null for foreign or malformed memos", () => {
    expect(parseMemo("hello")).toBeNull();
    expect(parseMemo(`RA1|commit|c-1|${H}|n=01|m=bbbbbbbbbbbb|p=aaaaaaaaaaaa`)).toBeNull();
    expect(parseMemo(`RA1|commit|c-1|${H}|n=1|m=bbbbbbbbbbbb`)).toBeNull();
    expect(parseMemo(`RA1|protocol|${H}`)).toBeNull();
    expect(parseMemo(`RA1|commit|../x|${H}|n=1|m=bbbbbbbbbbbb|p=aaaaaaaaaaaa`)).toBeNull();
    expect(parseMemo(`RA1|commit|c\u001b[31m|${H}|n=1|m=bbbbbbbbbbbb|p=aaaaaaaaaaaa`)).toBeNull();
    expect(parseMemo(`RA1|resolve|r-1|${H}|n=1|brier=<script>|for=bbbbbbbbbbbb`)).toBeNull();
  });
});
