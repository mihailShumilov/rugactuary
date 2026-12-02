import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { toHex } from "./hash";
import { buildLevels, leafHash, merkleProof, merkleRoot, verifyProof } from "./merkle";

const h = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
const leafRef = (s: string) => h(Buffer.from([0]), Buffer.from(s));
const nodeRef = (l: Buffer, r: Buffer) => h(Buffer.from([1]), l, r);
const enc = (s: string) => new TextEncoder().encode(s);

describe("merkle", () => {
  it("matches an independent reference for 1, 2 and 3 leaves (odd → duplicate last)", async () => {
    const [a, b, c] = ["a", "b", "c"].map(leafRef) as [Buffer, Buffer, Buffer];
    expect(await merkleRoot([await leafHash(enc("a"))])).toBe(a.toString("hex"));
    expect(await merkleRoot([await leafHash(enc("a")), await leafHash(enc("b"))])).toBe(nodeRef(a, b).toString("hex"));
    const leaves = await Promise.all(["a", "b", "c"].map((s) => leafHash(enc(s))));
    expect(await merkleRoot(leaves)).toBe(nodeRef(nodeRef(a, b), nodeRef(c, c)).toString("hex"));
  });

  it("leaf and node domains are separated", async () => {
    const leaf = await leafHash(enc("x"));
    expect(toHex(leaf)).not.toBe(createHash("sha256").update("x").digest("hex"));
  });

  it("rejects an empty tree", async () => {
    await expect(merkleRoot([])).rejects.toThrow(RangeError);
  });

  it("every leaf's proof verifies against the root, and fails for a different leaf", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(fc.string(), { minLength: 1, maxLength: 40 }), fc.nat(), async (items, k) => {
        const leaves = await Promise.all(items.map((s) => leafHash(enc(s))));
        const levels = await buildLevels(leaves);
        const root = toHex(levels.at(-1)?.[0] as Uint8Array);
        const i = k % leaves.length;
        const proof = merkleProof(levels, i);
        const ok = await verifyProof(leaves[i] as Uint8Array, proof, root);
        const bad = await verifyProof(await leafHash(enc(`${items[i]}!`)), proof, root);
        return ok && !bad;
      }),
      { numRuns: 60 },
    );
  });
});
