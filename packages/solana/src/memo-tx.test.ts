import {
  type Blockhash,
  createKeyPairSignerFromBytes,
  createSolanaRpcFromTransport,
  decompileTransactionMessage,
  getBase58Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Instruction,
  type RpcTransport,
  type Signature,
} from "@solana/kit";
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from "@solana-program/compute-budget";
import { MEMO_PROGRAM_ADDRESS } from "@solana-program/memo";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { generateExportableKeypair, secretKeyToBase58 } from "./keypair";
import { commitMemo, MemoTooLong } from "./memo";
import { ForeignTransaction, fetchMemoTransaction } from "./memo-read";
import {
  committerSignerFromBase58,
  getMemoStatus,
  InvalidSecretKey,
  type MemoRpc,
  prepareMemoTransaction,
  SimulationFailed,
  sendPreparedMemo,
  waitForMemo,
} from "./memo-sender";
import {
  buildMemoMessage,
  ComputeBudgetExceeded,
  clampPriorityFee,
  computeUnitLimitFor,
  MEMO_CU_LIMIT_DEFAULT,
  signMemoMessage,
} from "./memo-tx";
import { fetchHeliusPriorityFee, PriorityFeeUnavailable } from "./priority-fee";

const BLOCKHASH = getBase58Decoder().decode(new Uint8Array(32).fill(7)) as Blockhash;
const MEMO = commitMemo({
  batchId: "c-2026-12-03T10:15Z",
  root: "a".repeat(64),
  n: 42,
  modelHash: "b".repeat(64),
  protocolSha256: "c".repeat(64),
});

type Handler = (params: unknown[]) => unknown;
/** Mocked JSON-RPC transport: records calls and answers from per-method handlers. */
function mockRpc(handlers: Record<string, Handler>) {
  const calls: { method: string; params: unknown[] }[] = [];
  const transport = (async ({ payload }: { payload: unknown }) => {
    const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
    calls.push({ method, params });
    const h = handlers[method] ?? (method === "getBlockHeight" ? () => 0 : undefined);
    if (!h) throw new Error(`unexpected RPC method ${method}`);
    return { jsonrpc: "2.0", id, result: h(params) };
  }) as RpcTransport;
  return { rpc: createSolanaRpcFromTransport(transport) as MemoRpc, calls };
}

let signer: Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>;
let secretB58: string;
beforeAll(async () => {
  const kp = await generateExportableKeypair();
  secretB58 = secretKeyToBase58(kp.secretKey);
  signer = await createKeyPairSignerFromBytes(kp.secretKey);
});

function decodeWire(b64: string) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  return { tx, compiled, message: decompileTransactionMessage(compiled) };
}

describe("pure assembly", () => {
  it("builds a v0 message: CU limit, CU price, memo; fee payer = committer", async () => {
    const msg = buildMemoMessage({
      feePayer: signer,
      memo: MEMO,
      lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 1000n },
      computeUnitLimit: 20_000,
      microLamports: 5_000n,
    });
    expect(msg.version).toBe(0);
    const signed = await signMemoMessage(msg);
    const { compiled, message } = decodeWire(signed.wire);
    expect(compiled.version).toBe(0);
    expect(message.feePayer.address).toBe(signer.address);
    const ixs: readonly Instruction[] = message.instructions;
    expect(ixs.map((i) => i.programAddress)).toEqual([
      COMPUTE_BUDGET_PROGRAM_ADDRESS,
      COMPUTE_BUDGET_PROGRAM_ADDRESS,
      MEMO_PROGRAM_ADDRESS,
    ]);
    expect(new TextDecoder().decode(new Uint8Array(ixs[2]?.data ?? []))).toBe(MEMO);
    expect(signed.lastValidBlockHeight).toBe(1000n);
    // Ed25519 is deterministic: rebuilding the same message yields the same signature.
    expect((await signMemoMessage(msg)).signature).toBe(signed.signature);
  });

  it("rejects empty and oversize memos", () => {
    const base = {
      feePayer: signer,
      lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 1n },
      computeUnitLimit: 20_000,
      microLamports: 1n,
    };
    expect(() => buildMemoMessage({ ...base, memo: "" })).toThrow(MemoTooLong);
    expect(() => buildMemoMessage({ ...base, memo: "x".repeat(501) })).toThrow(MemoTooLong);
  });

  it("property: priority fee is always clamped into [floor, cap]", () => {
    fc.assert(
      fc.property(fc.option(fc.double({ noNaN: false })), (x) => {
        const v = clampPriorityFee(x);
        return v >= 1_000n && v <= 500_000n;
      }),
    );
    expect(clampPriorityFee(null)).toBe(1_000n);
    expect(clampPriorityFee(12_345.2)).toBe(12_346n);
    expect(clampPriorityFee(9e12)).toBe(500_000n);
  });

  it("sizes the CU limit from simulation with headroom", () => {
    expect(computeUnitLimitFor(5_000n)).toBe(MEMO_CU_LIMIT_DEFAULT);
    expect(computeUnitLimitFor(30_000n)).toBe(36_000);
    expect(() => computeUnitLimitFor(55_000n)).toThrow(ComputeBudgetExceeded);
  });
});

const okHandlers = (over: Partial<Record<string, Handler>> = {}): Record<string, Handler> => ({
  getLatestBlockhash: () => ({ context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 1150 } }),
  simulateTransaction: () => ({
    context: { slot: 1 },
    value: { err: null, logs: [], accounts: null, unitsConsumed: 6_100, returnData: null },
  }),
  sendTransaction: () => "SIG",
  ...over,
});

describe("prepare + send with a mocked RPC", () => {
  it("simulates without sig verification, then signs with the sized limit and capped fee", async () => {
    const { rpc, calls } = mockRpc(okHandlers());
    const prepared = await prepareMemoTransaction({ rpc, signer, memo: MEMO, priorityFee: async () => 9e9 });
    expect(prepared.microLamports).toBe(500_000n);
    expect(prepared.computeUnitLimit).toBe(20_000);
    expect(prepared.unitsConsumed).toBe(6_100n);
    const sim = calls.find((c) => c.method === "simulateTransaction");
    expect(sim?.params[1]).toMatchObject({ encoding: "base64", sigVerify: false, replaceRecentBlockhash: true });
    const { message } = decodeWire(prepared.wire);
    expect(message.feePayer.address).toBe(signer.address);

    const sent = mockRpc(okHandlers({ sendTransaction: () => prepared.signature }));
    expect(await sendPreparedMemo(sent.rpc, prepared)).toBe(prepared.signature);
    expect(sent.calls[0]?.params[1]).toMatchObject({ encoding: "base64" });
  });

  it("falls back to the fee floor when the estimate fails, and reports it", async () => {
    const { rpc } = mockRpc(okHandlers());
    const errors: unknown[] = [];
    const prepared = await prepareMemoTransaction({
      rpc,
      signer,
      memo: MEMO,
      priorityFee: () => Promise.reject(new PriorityFeeUnavailable("down")),
      onFeeError: (e) => errors.push(e),
    });
    expect(prepared.microLamports).toBe(1_000n);
    expect(errors).toHaveLength(1);
  });

  it("throws SimulationFailed when the simulation errors (e.g. unfunded committer)", async () => {
    const { rpc } = mockRpc(
      okHandlers({
        simulateTransaction: () => ({
          context: { slot: 1 },
          value: { err: "AccountNotFound", logs: [], accounts: null, unitsConsumed: 0, returnData: null },
        }),
      }),
    );
    await expect(prepareMemoTransaction({ rpc, signer, memo: MEMO, priorityFee: async () => 1 })).rejects.toThrow(
      SimulationFailed,
    );
  });
});

describe("status / confirmation", () => {
  const sig = "5".repeat(88) as Signature;
  const status = (s: unknown) => () => ({ context: { slot: 200 }, value: [s] });

  it("confirmed → slot + blockTime", async () => {
    const { rpc } = mockRpc({
      getSignatureStatuses: status({ slot: 123, confirmations: 3, err: null, confirmationStatus: "confirmed" }),
      getBlockTime: () => 1796293000,
    });
    expect(await getMemoStatus(rpc, sig, 100n)).toEqual({
      state: "confirmed",
      signature: sig,
      slot: 123n,
      blockTime: 1796293000,
    });
  });

  it("failed, processed (pending), unknown-but-valid (pending), unknown-and-expired", async () => {
    const failed = mockRpc({
      getSignatureStatuses: status({
        slot: 1,
        confirmations: 0,
        err: { InstructionError: [2, "Custom"] },
        confirmationStatus: "confirmed",
      }),
    });
    expect((await getMemoStatus(failed.rpc, sig, 100n)).state).toBe("failed");
    const processed = mockRpc({
      getSignatureStatuses: status({ slot: 1, confirmations: 0, err: null, confirmationStatus: "processed" }),
    });
    expect((await getMemoStatus(processed.rpc, sig, 100n)).state).toBe("pending");
    const unknown = (height: number) => mockRpc({ getSignatureStatuses: status(null), getBlockHeight: () => height });
    expect((await getMemoStatus(unknown(100).rpc, sig, 100n)).state).toBe("pending");
    // Within the lag margin an unknown signature is still pending, not expired.
    expect((await getMemoStatus(unknown(132).rpc, sig, 100n)).state).toBe("pending");
    expect((await getMemoStatus(unknown(133).rpc, sig, 100n)).state).toBe("expired");
  });

  it("reads block height before the signature status (a lagging index cannot fake expiry)", async () => {
    const { rpc, calls } = mockRpc({ getSignatureStatuses: status(null), getBlockHeight: () => 500 });
    await getMemoStatus(rpc, sig, 100n);
    expect(calls.map((c) => c.method)).toEqual(["getBlockHeight", "getSignatureStatuses"]);
  });

  it("waitForMemo polls until a terminal state", async () => {
    let n = 0;
    const { rpc } = mockRpc({
      getSignatureStatuses: () => ({
        context: { slot: 1 },
        value: [++n < 3 ? null : { slot: 9, confirmations: 1, err: null, confirmationStatus: "finalized" }],
      }),
      getBlockHeight: () => 50,
      getBlockTime: () => 1796293001,
    });
    const st = await waitForMemo({ rpc, signature: sig, lastValidBlockHeight: 100n, sleep: async () => {} });
    expect(st).toMatchObject({ state: "confirmed", slot: 9n });
    expect(n).toBe(3);
  });

  it("waitForMemo returns pending at the deadline", async () => {
    let t = 0;
    const { rpc } = mockRpc({ getSignatureStatuses: status(null), getBlockHeight: () => 1 });
    const st = await waitForMemo({
      rpc,
      signature: sig,
      lastValidBlockHeight: 100n,
      timeoutMs: 5,
      sleep: async () => {
        t += 10;
      },
      now: () => t,
    });
    expect(st.state).toBe("pending");
  });
});

describe("read back", () => {
  it("fetchMemoTransaction extracts memo, fee payer and success", async () => {
    const signed = await signMemoMessage(
      buildMemoMessage({
        feePayer: signer,
        memo: MEMO,
        lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 1n },
        computeUnitLimit: 20_000,
        microLamports: 1_000n,
      }),
    );
    const { rpc } = mockRpc({
      getTransaction: () => ({
        slot: 77,
        blockTime: 1796293002,
        meta: { err: null, fee: 5000, logMessages: [], preBalances: [], postBalances: [] },
        transaction: [signed.wire, "base64"],
        version: 0,
      }),
    });
    const tx = await fetchMemoTransaction(rpc as never, signed.signature);
    expect(tx).toMatchObject({ slot: 77n, blockTime: 1796293002, feePayer: signer.address, succeeded: true });
    expect(tx.memos).toEqual([MEMO]);
    await expect(
      fetchMemoTransaction(rpc as never, signed.signature, {
        expectedFeePayer: "Other1111111111111111111111111111111111111",
      }),
    ).rejects.toThrow(ForeignTransaction);
    const own = await fetchMemoTransaction(rpc as never, signed.signature, { expectedFeePayer: signer.address });
    expect(own.feePayer).toBe(signer.address);
  });
});

describe("keys and fee oracle", () => {
  it("loads the committer signer from base58 and never echoes bad input", async () => {
    expect((await committerSignerFromBase58(secretB58)).address).toBe(signer.address);
    await expect(committerSignerFromBase58("0OIl-not-base58")).rejects.toThrow(InvalidSecretKey);
    const short = secretB58.slice(0, 40);
    const err = await committerSignerFromBase58(short).catch((e: Error) => e);
    expect(err).toBeInstanceOf(InvalidSecretKey);
    expect((err as Error).message).not.toContain(short);
  });

  it("Helius getPriorityFeeEstimate: request shape, parse, errors", async () => {
    let body: unknown;
    const fetchFn = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: "ra-fee", result: { priorityFeeEstimate: 10082 } }));
    }) as typeof fetch;
    expect(await fetchHeliusPriorityFee({ rpcUrl: "https://rpc.example", accountKeys: ["A"], fetchFn })).toBe(10082);
    expect(body).toMatchObject({
      method: "getPriorityFeeEstimate",
      params: [{ accountKeys: ["A"], options: { priorityLevel: "Medium" } }],
    });
    const bad = (async () => new Response("nope", { status: 500 })) as typeof fetch;
    await expect(fetchHeliusPriorityFee({ rpcUrl: "x", accountKeys: [], fetchFn: bad })).rejects.toThrow(
      PriorityFeeUnavailable,
    );
    const rpcErr = (async () =>
      new Response(JSON.stringify({ error: { code: -32602, message: "bad" } }))) as typeof fetch;
    await expect(fetchHeliusPriorityFee({ rpcUrl: "x", accountKeys: [], fetchFn: rpcErr })).rejects.toThrow(/-32602/);
  });
});
