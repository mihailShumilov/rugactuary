/** Memo formats from BUILD_SPEC §9.2. UTF-8, ≤ 500 bytes. */
import { BatchId } from "@rug-actuary/core";

export const MEMO_MAX_BYTES = 500;
const PREFIX = "RA1";
const HEX64 = /^[0-9a-f]{64}$/;

export class MemoTooLong extends Error {
  override name = "MemoTooLong";
}

function seal(parts: string[]): string {
  const memo = [PREFIX, ...parts].join("|");
  const bytes = new TextEncoder().encode(memo).length;
  if (bytes > MEMO_MAX_BYTES) throw new MemoTooLong(`Memo is ${bytes} bytes (max ${MEMO_MAX_BYTES})`);
  return memo;
}

function hex(name: string, value: string): string {
  if (!HEX64.test(value)) throw new TypeError(`${name} must be 64 lowercase hex chars`);
  return value;
}

export function protocolMemo(protocolSha256: string, modelHash: string): string {
  return seal(["protocol", hex("protocol", protocolSha256), hex("model", modelHash)]);
}

export function commitMemo(a: { batchId: string; root: string; n: number; modelHash: string; protocolSha256: string }) {
  return seal([
    "commit",
    a.batchId,
    hex("root", a.root),
    `n=${a.n}`,
    `m=${hex("model", a.modelHash).slice(0, 12)}`,
    `p=${hex("protocol", a.protocolSha256).slice(0, 12)}`,
  ]);
}

export function resolveMemo(a: { batchId: string; root: string; n: number; brier: number; forHash: string }) {
  return seal([
    "resolve",
    a.batchId,
    hex("root", a.root),
    `n=${a.n}`,
    `brier=${a.brier.toFixed(4)}`,
    `for=${hex("for", a.forHash).slice(0, 12)}`,
  ]);
}

export function modelMemo(modelHash: string, prevModelHash: string): string {
  return seal(["model", hex("model", modelHash), hex("prev", prevModelHash).slice(0, 12)]);
}

/**
 * `RA1|confirmatory|<sha256>|at=<analysis_at>`: sha256 of JCS(the stored confirmatory result, protocol P1 §7), as
 * published in `/api/track-record` `confirmatory.result`.
 */
export function confirmatoryMemo(resultSha256: string, analysisAt: number): string {
  if (!Number.isSafeInteger(analysisAt) || analysisAt < 0) throw new TypeError("analysisAt must be unix seconds");
  return seal(["confirmatory", hex("result", resultSha256), `at=${analysisAt}`]);
}

export type ParsedMemo =
  | { kind: "protocol"; protocolSha256: string; modelHash: string }
  | { kind: "commit"; batchId: string; root: string; n: number; model12: string; protocol12: string }
  | { kind: "resolve"; batchId: string; root: string; n: number; brier: string; for12: string }
  | { kind: "model"; modelHash: string; prev12: string }
  | { kind: "confirmatory"; resultSha256: string; analysisAt: number };

const HEX12 = /^[0-9a-f]{12}$/;
const kv = (part: string | undefined, key: string): string | null =>
  part?.startsWith(`${key}=`) ? part.slice(key.length + 1) : null;
const int = (s: string | null): number | null => (s !== null && /^(0|[1-9]\d*)$/.test(s) ? Number(s) : null);

/** Parse an RA1 memo (BUILD_SPEC §9.2). Returns null for anything that is not a well-formed RA1 memo. */
export function parseMemo(memo: string): ParsedMemo | null {
  const p = memo.split("|");
  if (p[0] !== PREFIX) return null;
  const hex64 = (s: string | undefined) => (s !== undefined && HEX64.test(s) ? s : null);
  const hex12 = (s: string | null) => (s !== null && HEX12.test(s) ? s : null);
  const batch = (s: string | undefined) => (s !== undefined && BatchId.safeParse(s).success ? s : null);
  switch (p[1]) {
    case "protocol": {
      const a = hex64(p[2]);
      const b = hex64(p[3]);
      return p.length === 4 && a && b ? { kind: "protocol", protocolSha256: a, modelHash: b } : null;
    }
    case "commit": {
      const root = hex64(p[3]);
      const n = int(kv(p[4], "n"));
      const m = hex12(kv(p[5], "m"));
      const pr = hex12(kv(p[6], "p"));
      const id = batch(p[2]);
      return p.length === 7 && id && root && n !== null && m && pr
        ? { kind: "commit", batchId: id, root, n, model12: m, protocol12: pr }
        : null;
    }
    case "resolve": {
      const root = hex64(p[3]);
      const n = int(kv(p[4], "n"));
      const brier = kv(p[5], "brier");
      const f = hex12(kv(p[6], "for"));
      const id = batch(p[2]);
      return p.length === 7 && id && root && n !== null && brier !== null && /^(\d+\.\d{4}|NaN)$/.test(brier) && f
        ? { kind: "resolve", batchId: id, root, n, brier, for12: f }
        : null;
    }
    case "model": {
      const m = hex64(p[2]);
      const prev = hex12(p[3] ?? null);
      return p.length === 4 && m && prev ? { kind: "model", modelHash: m, prev12: prev } : null;
    }
    case "confirmatory": {
      const sha = hex64(p[2]);
      const at = int(kv(p[3], "at"));
      return p.length === 4 && sha && at !== null ? { kind: "confirmatory", resultSha256: sha, analysisAt: at } : null;
    }
    default:
      return null;
  }
}
