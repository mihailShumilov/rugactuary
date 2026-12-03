import {
  type Address,
  address,
  decompileTransactionMessage,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  getSetComputeUnitLimitInstructionDataDecoder,
  getSetComputeUnitPriceInstructionDataDecoder,
} from "@solana-program/compute-budget";
import { MEMO_PROGRAM_ADDRESS } from "@solana-program/memo";
import { describe, expect, it, vi } from "vitest";
import { buyMemo, parseBuyMemo } from "./buy-memo";
import { type BuyRpc, BuySimulationFailed, buildCappedBuy, explainSimulation } from "./buy-tx";
import { JupiterBuildResponse } from "./jupiter";
import {
  assembleBuyTransaction,
  BUY_PRIORITY_FEE_CAP_MICRO_LAMPORTS,
  InvalidSwapBuild,
  lookupTablesOf,
  SWAP_CU_LIMIT_MAX,
  swapComputeUnitLimit,
  validateSwapBuild,
} from "./swap-tx";
import { mockJupiterBuild, mockSolanaRpc, simulationResult, testAddress } from "./testing";

const TAKER = address(testAddress(42));
const MINT = testAddress(77);
const LAMPORTS = 333_000_000n;
const MEMO = buyMemo({ mint: MINT, p: 0.4321, capUsd: 73.4, batchId: "c-20261203-1200" });

function decode(wire: string, build: JupiterBuildResponse) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const message = decompileTransactionMessage(compiled, { addressesByLookupTableAddress: lookupTablesOf(build) });
  return { tx, compiled, message };
}

describe("buy memo", () => {
  it("formats and parses RA1|buy", () => {
    expect(MEMO).toBe(`RA1|buy|${MINT}|p=0.4321|cap=73.40|b=c-20261203-1200`);
    expect(parseBuyMemo(MEMO)).toEqual({ mint: MINT, p: 0.4321, capUsd: 73.4, batchId: "c-20261203-1200" });
    expect(buyMemo({ mint: MINT, p: 0.5, capUsd: 1, batchId: null })).toMatch(/\|b=none$/);
    expect(() => buyMemo({ mint: MINT, p: 1.2, capUsd: 1, batchId: null })).toThrow();
  });
});

describe("assembleBuyTransaction", () => {
  const build = mockJupiterBuild({ taker: TAKER, mint: MINT, lamports: LAMPORTS });

  it("parses as a documented /build response", () => {
    expect(JupiterBuildResponse.safeParse(build).success).toBe(true);
  });

  it("is v0, unsigned, fee payer = taker, memo last, ALTs used", () => {
    const out = assembleBuyTransaction({ build, taker: TAKER, memo: MEMO, computeUnitLimit: 250_000 });
    const { tx, compiled, message } = decode(out.wire, build);
    expect(compiled.version).toBe(0);
    expect(message.feePayer.address).toBe(TAKER);
    // Unsigned: exactly one required signature (the taker), left empty.
    expect(Object.keys(tx.signatures)).toEqual([TAKER]);
    expect(tx.signatures[TAKER]).toBeNull();
    expect("addressTableLookups" in compiled ? compiled.addressTableLookups?.length : 0).toBe(1);
    const ixs = message.instructions;
    expect(ixs[0]?.programAddress).toBe(COMPUTE_BUDGET_PROGRAM_ADDRESS);
    expect(getSetComputeUnitLimitInstructionDataDecoder().decode(ixs[0]?.data ?? new Uint8Array()).units).toBe(250_000);
    expect(getSetComputeUnitPriceInstructionDataDecoder().decode(ixs[1]?.data ?? new Uint8Array()).microLamports).toBe(
      50_000n,
    );
    const last = ixs.at(-1);
    expect(last?.programAddress).toBe(MEMO_PROGRAM_ADDRESS);
    expect(new TextDecoder().decode(new Uint8Array(last?.data ?? []))).toBe(MEMO);
    // CU limit + price + 2 setup + swap + cleanup + memo
    expect(ixs).toHaveLength(7);
    expect(out.sizeBytes).toBeLessThanOrEqual(1232);
    expect(out.lastValidBlockHeight).toBe(300_000_123n);
  });

  it("clamps Jupiter's priority fee", () => {
    const pricey = mockJupiterBuild({ taker: TAKER, mint: MINT, lamports: LAMPORTS, microLamports: 10n ** 12n });
    const out = assembleBuyTransaction({ build: pricey, taker: TAKER, memo: MEMO, computeUnitLimit: 200_000 });
    expect(out.microLamports).toBe(BUY_PRIORITY_FEE_CAP_MICRO_LAMPORTS);
  });
});

describe("validateSwapBuild", () => {
  const x = { taker: TAKER, outputMint: MINT, lamports: LAMPORTS, slippageBps: 300 };
  const ok = () => mockJupiterBuild({ taker: TAKER, mint: MINT, lamports: LAMPORTS });

  it("accepts the expected build", () => {
    expect(() => validateSwapBuild(ok(), x)).not.toThrow();
  });

  it("rejects an amount above (or different from) the capped lamports", () => {
    const b = { ...ok(), inAmount: (LAMPORTS + 1n).toString() };
    expect(() => validateSwapBuild(b, x)).toThrow(InvalidSwapBuild);
  });

  it("rejects a foreign signer, a tip, a wrong mint and looser slippage", () => {
    const foreign = ok();
    foreign.swapInstruction.accounts.push({ pubkey: testAddress(5), isSigner: true, isWritable: false });
    expect(() => validateSwapBuild(foreign, x)).toThrow(/foreign signer/);
    expect(() => validateSwapBuild({ ...ok(), tipInstruction: ok().swapInstruction }, x)).toThrow(/tip/);
    expect(() => validateSwapBuild({ ...ok(), outputMint: testAddress(78) }, x)).toThrow(/output mint/);
    expect(() => validateSwapBuild({ ...ok(), slippageBps: 500 }, x)).toThrow(/slippage/);
  });
});

describe("buildCappedBuy", () => {
  it("asks Jupiter for exactly the capped lamports, simulates, sizes CU from the simulation", async () => {
    const build = vi.fn(async (p: { amount: bigint; taker: string; outputMint: string }) =>
      mockJupiterBuild({ taker: p.taker, mint: p.outputMint, lamports: p.amount }),
    );
    const { rpc, calls } = mockSolanaRpc({ simulateTransaction: () => simulationResult(180_000) });
    const out = await buildCappedBuy({
      jupiter: { build },
      rpc: rpc as unknown as BuyRpc,
      taker: TAKER as Address,
      mint: MINT,
      lamports: LAMPORTS,
      slippageBps: 300,
      memo: MEMO,
    });
    expect(build).toHaveBeenCalledOnce();
    expect(build.mock.calls[0]?.[0]).toMatchObject({ amount: LAMPORTS, taker: TAKER, slippageBps: 300 });
    expect(calls.map((c) => c.method)).toEqual(["simulateTransaction"]);
    expect(calls[0]?.params[1]).toMatchObject({ sigVerify: false, replaceRecentBlockhash: true, encoding: "base64" });
    expect(out.computeUnitLimit).toBe(216_000);
    expect(out.simulatedUnits).toBe(180_000n);
    const { tx, message } = decode(out.wire, out.build);
    expect(message.feePayer.address).toBe(TAKER);
    expect(tx.signatures[TAKER]).toBeNull();
  });

  it("refuses to return a transaction that fails simulation", async () => {
    const { rpc } = mockSolanaRpc({
      simulateTransaction: () =>
        simulationResult(5_000, { InstructionError: [2, { Custom: 1 }] }, [
          "Transfer: insufficient lamports 1, need 2",
        ]),
    });
    await expect(
      buildCappedBuy({
        jupiter: { build: async (p) => mockJupiterBuild({ taker: p.taker, mint: p.outputMint, lamports: p.amount }) },
        rpc: rpc as unknown as BuyRpc,
        taker: TAKER,
        mint: MINT,
        lamports: LAMPORTS,
        slippageBps: 300,
        memo: MEMO,
      }),
    ).rejects.toBeInstanceOf(BuySimulationFailed);
  });
});

describe("helpers", () => {
  it("sizes CU with a 1.2 margin, capped", () => {
    expect(swapComputeUnitLimit(100_000)).toBe(120_000);
    expect(swapComputeUnitLimit(null)).toBe(SWAP_CU_LIMIT_MAX);
    expect(swapComputeUnitLimit(5_000_000n)).toBe(SWAP_CU_LIMIT_MAX);
  });
  it("explains common simulation failures without echoing logs", () => {
    expect(explainSimulation({ InstructionError: [0, "InsufficientFundsForRent"] }, null)).toMatch(/Not enough SOL/);
    expect(explainSimulation("x", ["Program log: secret-looking text"])).not.toContain("secret");
  });
});
