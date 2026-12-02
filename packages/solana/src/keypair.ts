import { createKeyPairSignerFromBytes, getBase58Decoder } from "@solana/kit";

type WebCryptoKey = Parameters<typeof crypto.subtle.exportKey>[1];

/**
 * Generates a new Ed25519 keypair whose secret can be exported once, for the hot committer wallet.
 * Returns Solana's 64-byte secret key layout (32-byte seed ‖ 32-byte public key) and the address.
 * The caller owns the secret bytes: never log them.
 */
export async function generateExportableKeypair(): Promise<{ secretKey: Uint8Array; address: string }> {
  // Ed25519 always yields a key pair; the cast is needed because the lib typings return a union.
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as {
    privateKey: WebCryptoKey;
    publicKey: WebCryptoKey;
  };
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const secretKey = new Uint8Array(64);
  secretKey.set(pkcs8.slice(pkcs8.length - 32), 0);
  secretKey.set(publicKey, 32);
  const signer = await createKeyPairSignerFromBytes(secretKey); // validates seed ↔ public key
  return { secretKey, address: signer.address };
}

/** base58 of the 64-byte secret key: the committer secret format (BUILD_SPEC §5.1). */
export function secretKeyToBase58(secretKey: Uint8Array): string {
  if (secretKey.length !== 64) throw new TypeError("secret key must be 64 bytes");
  return getBase58Decoder().decode(secretKey);
}
