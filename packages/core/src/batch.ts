/**
 * Commitment batches (BUILD_SPEC §9.1). Pure: no I/O.
 * Leaves are sorted by record id in UTF-8 byte order (predictions: `${batch}:${pool}:${h}`,
 * outcomes: `prediction_id`). Each leaf is sha256(0x00 ‖ JCS bytes). The public file is JSONL:
 * one JCS record per line, in leaf order, each line terminated by "\n".
 */
import { z } from "zod";
import { sha256Hex, toHex } from "./hash";
import { canonicalBytes, canonicalize } from "./jcs";
import { buildLevels, leafHash, merkleProof, type ProofStep } from "./merkle";
import { OutcomeRecord, PredictionRecord, predictionId } from "./records";

export class BatchError extends Error {
  override name = "BatchError";
}

export type CommitRecord = PredictionRecord | OutcomeRecord;
export type BatchKind = CommitRecord["kind"];

export type BatchEntry<R extends CommitRecord> = {
  id: string;
  index: number;
  record: R;
  /** Canonical JSON line (no trailing newline). */
  line: string;
  leafHash: string;
};

export type BuiltBatch<R extends CommitRecord> = {
  kind: R["kind"];
  n: number;
  root: string;
  jsonl: Uint8Array;
  entries: BatchEntry<R>[];
  proofs: ReadonlyMap<string, ProofStep[]>;
};

const encoder = new TextEncoder();

/**
 * Byte-wise comparison of the UTF-8 encodings (only the sign is meaningful). Fast path without encoding: below
 * U+D800, UTF-16 code-unit order equals UTF-8 byte order, and a code-unit prefix is a byte prefix; the encoder is
 * used only when the first differing code unit is a surrogate or above (hot in bootstrap sorts with tied p).
 */
export function compareUtf8(a: string, b: string): number {
  const m = Math.min(a.length, b.length);
  for (let i = 0; i < m; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca === cb) continue;
    if (ca < 0xd800 && cb < 0xd800) return ca - cb;
    return compareUtf8Bytes(a, b);
  }
  return a.length - b.length;
}

function compareUtf8Bytes(a: string, b: string): number {
  const ea = encoder.encode(a);
  const eb = encoder.encode(b);
  const n = Math.min(ea.length, eb.length);
  for (let i = 0; i < n; i++) {
    const d = (ea[i] as number) - (eb[i] as number);
    if (d !== 0) return d;
  }
  return ea.length - eb.length;
}

export function recordId(r: CommitRecord): string {
  return r.kind === "prediction" ? predictionId(r.batch, r.pool, r.h) : r.prediction_id;
}

function parseRecord(value: unknown): CommitRecord {
  const kind = (value as { kind?: unknown } | null)?.kind;
  const schema = kind === "outcome" ? OutcomeRecord : PredictionRecord;
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BatchError(`invalid ${String(kind)} record: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/**
 * Validate, order and hash records. Rules: non-empty; one kind; predictions share one batch id;
 * outcomes share one head (protocol P1 §8); ids are unique.
 */
export async function buildBatch<R extends CommitRecord>(records: readonly R[]): Promise<BuiltBatch<R>> {
  if (records.length === 0) throw new BatchError("empty batch");
  const parsed = records.map((r) => parseRecord(r) as R);
  const first = parsed[0] as R;
  for (const r of parsed) {
    if (r.kind !== first.kind) throw new BatchError("mixed record kinds in one batch");
    if (r.kind === "prediction" && first.kind === "prediction" && r.batch !== first.batch)
      throw new BatchError("prediction records from different batches");
    if (r.kind === "outcome" && first.kind === "outcome" && r.h !== first.h)
      throw new BatchError("a resolve batch must contain a single head");
  }
  const withIds = parsed.map((record) => ({ id: recordId(record), record }));
  withIds.sort((a, b) => compareUtf8(a.id, b.id));
  for (let i = 1; i < withIds.length; i++) {
    if (withIds[i]?.id === withIds[i - 1]?.id) throw new BatchError(`duplicate record id ${withIds[i]?.id}`);
  }

  const lines = withIds.map((x) => canonicalize(x.record));
  const leaves = await Promise.all(withIds.map((x) => leafHash(canonicalBytes(x.record))));
  const levels = await buildLevels(leaves);
  const root = toHex(levels.at(-1)?.[0] as Uint8Array);
  const entries = withIds.map((x, index) => ({
    id: x.id,
    index,
    record: x.record,
    line: lines[index] as string,
    leafHash: toHex(leaves[index] as Uint8Array),
  }));
  const proofs = new Map(entries.map((e) => [e.id, merkleProof(levels, e.index)]));
  return {
    kind: first.kind,
    n: entries.length,
    root,
    jsonl: encoder.encode(lines.map((l) => `${l}\n`).join("")),
    entries,
    proofs,
  };
}

function decodeUtf8Strict(bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes);
  const back = encoder.encode(text);
  if (back.length !== bytes.length || back.some((b, i) => b !== bytes[i]))
    throw new BatchError("batch file is not UTF-8");
  return text;
}

/**
 * Parse a public batch file. Every line must already be canonical (re-serialising it yields the
 * same bytes), so the root recomputed from the parsed records commits to exactly these bytes.
 */
export function parseBatchJsonl(data: Uint8Array | string): CommitRecord[] {
  const text = typeof data === "string" ? data : decodeUtf8Strict(data);
  if (text.length > 0 && !text.endsWith("\n")) throw new BatchError("batch file must end with a newline");
  const lines = text.split("\n").slice(0, -1);
  return lines.map((line, i) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new BatchError(`line ${i + 1}: not JSON`);
    }
    if (canonicalize(value) !== line) throw new BatchError(`line ${i + 1}: not canonical JSON (RFC 8785)`);
    return parseRecord(value);
  });
}

/**
 * The `for=` field of a resolve memo: sha256 of the JCS array of distinct commit batch ids
 * referenced by the outcomes, sorted in UTF-8 byte order. The memo carries its first 12 hex chars.
 */
export async function commitBatchesHash(batchIds: readonly string[]): Promise<string> {
  const ids = [...new Set(batchIds)].sort(compareUtf8);
  return sha256Hex(canonicalBytes(ids));
}
