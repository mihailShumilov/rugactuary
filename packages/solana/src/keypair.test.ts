import { createKeyPairSignerFromBytes, getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { generateExportableKeypair, secretKeyToBase58 } from "./keypair";

describe("generateExportableKeypair", () => {
  it("produces a 64-byte Solana secret key whose signer matches the address", async () => {
    const { secretKey, address } = await generateExportableKeypair();
    expect(secretKey).toHaveLength(64);
    expect(getBase58Decoder().decode(secretKey.slice(32))).toBe(address);
    const signer = await createKeyPairSignerFromBytes(secretKey);
    expect(signer.address).toBe(address);
  });

  it("round-trips through base58", async () => {
    const { secretKey } = await generateExportableKeypair();
    const b58 = secretKeyToBase58(secretKey);
    expect(new Uint8Array(getBase58Encoder().encode(b58))).toEqual(secretKey);
  });

  it("generates distinct keys", async () => {
    const [a, b] = await Promise.all([generateExportableKeypair(), generateExportableKeypair()]);
    expect(a.address).not.toBe(b.address);
  });
});
