import { assembleBuyTransaction, buyMemo, lookupTablesOf } from "@rug-actuary/solana";
import { mockJupiterBuild, mockSolanaRpc, simulationResult, testAddress } from "@rug-actuary/solana/testing";
import {
  address,
  generateKeyPairSigner,
  getBase64Encoder,
  getTransactionDecoder,
  type Signature,
  type TransactionSendingSigner,
} from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import {
  BuyFlowError,
  type BuyFlowRpc,
  confirm,
  decodeUnsigned,
  requestBuild,
  signWithWallet,
  simulate,
} from "./buy-flow";

const MINT = testAddress(77);

async function unsignedFor(taker: string) {
  const build = await mockJupiterBuild({ taker, mint: MINT, lamports: 100_000_000n });
  return assembleBuyTransaction({
    build,
    taker: address(taker),
    memo: buyMemo({ mint: MINT, p: 0.3, capUsd: 15, batchId: null }),
    computeUnitLimit: 200_000,
    lookupTables: lookupTablesOf(build),
  }).wire;
}

describe("requestBuild", () => {
  it("surfaces the server's error message", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: "sizing_unavailable", message: "Sizing available later" } }), {
          status: 422,
        }),
    );
    await expect(
      requestBuild(
        { mint: MINT, account: testAddress(1), maxLossUsd: 25, avgLossUsd: null },
        fetchFn as unknown as typeof fetch,
      ),
    ).rejects.toThrow("Sizing available later");
  });
});

describe("decodeUnsigned", () => {
  it("accepts an unsigned v0 tx paid by the account and rejects another fee payer", async () => {
    const signer = await generateKeyPairSigner();
    const wire = await unsignedFor(signer.address);
    const tx = await decodeUnsigned(wire, signer.address);
    expect(Object.keys(tx.signatures)).toEqual([signer.address]);
    await expect(decodeUnsigned(wire, address(testAddress(5)))).rejects.toBeInstanceOf(BuyFlowError);
  });
});

describe("signWithWallet", () => {
  it("signs with a partial signer and keeps the message bytes", async () => {
    const signer = await generateKeyPairSigner();
    const tx = await decodeUnsigned(await unsignedFor(signer.address), signer.address);
    const out = await signWithWallet(signer, tx);
    expect(out.kind).toBe("signed");
    if (out.kind !== "signed") return;
    const signed = getTransactionDecoder().decode(getBase64Encoder().encode(out.wire));
    expect(signed.signatures[signer.address]).not.toBeNull();
    expect(Buffer.from(signed.messageBytes)).toEqual(Buffer.from(tx.messageBytes));
  });

  it("falls back to sign-and-send wallets", async () => {
    const owner = await generateKeyPairSigner();
    const tx = await decodeUnsigned(await unsignedFor(owner.address), owner.address);
    const sending: TransactionSendingSigner = {
      address: owner.address,
      signAndSendTransactions: async () => [new Uint8Array(64).fill(7) as never],
    };
    const out = await signWithWallet(sending, tx);
    expect(out.kind).toBe("sent");
  });
});

describe("simulate and confirm through the proxy RPC", () => {
  it("reports simulation and polls statuses until confirmed", async () => {
    let polls = 0;
    const { rpc, calls } = mockSolanaRpc({
      simulateTransaction: () => simulationResult(123_456),
      getSignatureStatuses: () => ({
        context: { slot: 1 },
        value: [
          ++polls < 3
            ? null
            : { slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed", status: { Ok: null } },
        ],
      }),
    });
    const r = rpc as unknown as BuyFlowRpc;
    const signer = await generateKeyPairSigner();
    const sim = await simulate(r, await unsignedFor(signer.address));
    expect(sim).toEqual({ ok: true, unitsConsumed: 123_456, error: null });
    expect(calls[0]?.params[1]).toMatchObject({ sigVerify: false });
    const status = await confirm(r, "1".repeat(64) as Signature, { sleep: async () => {} });
    expect(status).toBe("confirmed");
    expect(polls).toBe(3);
  });
});
