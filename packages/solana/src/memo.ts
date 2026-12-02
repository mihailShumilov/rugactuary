/** Memo formats from BUILD_SPEC §9.2. UTF-8, ≤ 500 bytes. */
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
