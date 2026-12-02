/**
 * Merkle tree for commitment batches (BUILD_SPEC §9.1).
 * leaf = sha256(0x00 ‖ jcs_bytes); node = sha256(0x01 ‖ left ‖ right); odd level → duplicate the last node.
 * Leaf ORDER is the caller's job: predictions sorted by pool (then h), outcomes by prediction_id.
 */
import { fromHex, sha256, toHex } from "./hash";

export type ProofStep = { sibling: string; side: "left" | "right" };

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export async function leafHash(recordBytes: Uint8Array): Promise<Uint8Array> {
  return sha256(concat(Uint8Array.of(0x00), recordBytes));
}

export async function nodeHash(left: Uint8Array, right: Uint8Array): Promise<Uint8Array> {
  return sha256(concat(Uint8Array.of(0x01), left, right));
}

/** All levels, leaves first. Throws on an empty batch. */
export async function buildLevels(leaves: Uint8Array[]): Promise<Uint8Array[][]> {
  if (leaves.length === 0) throw new RangeError("empty Merkle tree");
  const levels: Uint8Array[][] = [leaves];
  let cur = leaves;
  while (cur.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < cur.length; i += 2) {
      const l = cur[i] as Uint8Array;
      next.push(await nodeHash(l, cur[i + 1] ?? l));
    }
    levels.push(next);
    cur = next;
  }
  return levels;
}

export async function merkleRoot(leaves: Uint8Array[]): Promise<string> {
  const levels = await buildLevels(leaves);
  return toHex(levels.at(-1)?.[0] as Uint8Array);
}

export function merkleProof(levels: Uint8Array[][], index: number): ProofStep[] {
  const leaves = levels[0] ?? [];
  if (index < 0 || index >= leaves.length) throw new RangeError("leaf index out of range");
  const proof: ProofStep[] = [];
  let i = index;
  for (const level of levels.slice(0, -1)) {
    const isRight = i % 2 === 1;
    const sib = isRight ? level[i - 1] : (level[i + 1] ?? level[i]);
    proof.push({ sibling: toHex(sib as Uint8Array), side: isRight ? "left" : "right" });
    i = Math.floor(i / 2);
  }
  return proof;
}

export async function verifyProof(leaf: Uint8Array, proof: ProofStep[], rootHex: string): Promise<boolean> {
  let h = leaf;
  for (const step of proof) {
    const s = fromHex(step.sibling);
    h = step.side === "left" ? await nodeHash(s, h) : await nodeHash(h, s);
  }
  return toHex(h) === rootHex;
}
