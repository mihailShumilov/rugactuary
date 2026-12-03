import {
  type Address,
  address,
  decompileTransactionMessage,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getU64Encoder,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  getSetComputeUnitLimitInstructionDataDecoder,
  getSetComputeUnitPriceInstructionDataDecoder,
} from "@solana-program/compute-budget";
import { MEMO_PROGRAM_ADDRESS } from "@solana-program/memo";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { buyMemo, parseBuyMemo } from "./buy-memo";
import {
  type BuyRpc,
  BuySimulationFailed,
  buildCappedBuy,
  explainSimulation,
  maxSpendLamports,
  rentExemptLamports,
  resolveLookupTables,
} from "./buy-tx";
import { JupiterBuildResponse, type JupiterInstruction } from "./jupiter";
import { assertAllowedSwapInstructions, TOKEN_2022_PROGRAM_ADDRESS, takerTokenAccounts } from "./swap-allowlist";
import {
  assembleBuyTransaction,
  BUY_PRIORITY_FEE_CAP_MICRO_LAMPORTS,
  InvalidSwapBuild,
  lookupTablesOf,
  SWAP_CU_LIMIT_MAX,
  swapComputeUnitLimit,
  validateSwapBuild,
} from "./swap-tx";
import {
  MOCK_MIN_OUT,
  mockBuyChain,
  mockJupiterBuild,
  mockSolanaRpc,
  TEST_PROGRAMS,
  testAddress,
  tokenAccountData,
} from "./testing";

const TAKER = address(testAddress(42));
const MINT = testAddress(77);
const LAMPORTS = 333_000_000n;
const MEMO = buyMemo({ mint: MINT, p: 0.4321, capUsd: 73.4, batchId: "c-20261203-1200" });

let BUILD: JupiterBuildResponse;
const fresh = () => structuredClone(BUILD);
const TABLES = () => lookupTablesOf(BUILD);
beforeAll(async () => {
  BUILD = await mockJupiterBuild({ taker: TAKER, mint: MINT, lamports: LAMPORTS });
});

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
  it("parses as a documented /build response", () => {
    expect(JupiterBuildResponse.safeParse(BUILD).success).toBe(true);
  });

  it("is v0, unsigned, fee payer = taker, memo last, ALTs used", () => {
    const out = assembleBuyTransaction({
      build: BUILD,
      taker: TAKER,
      memo: MEMO,
      computeUnitLimit: 250_000,
      lookupTables: TABLES(),
    });
    const { tx, compiled, message } = decode(out.wire, BUILD);
    expect(compiled.version).toBe(0);
    expect(message.feePayer.address).toBe(TAKER);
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
    // CU limit + price + 4 setup + swap + cleanup + memo
    expect(ixs).toHaveLength(9);
    expect(out.sizeBytes).toBeLessThanOrEqual(1232);
    expect(out.lastValidBlockHeight).toBe(300_000_123n);
  });

  it("clamps Jupiter's priority fee", async () => {
    const pricey = await mockJupiterBuild({ taker: TAKER, mint: MINT, lamports: LAMPORTS, microLamports: 10n ** 12n });
    const out = assembleBuyTransaction({
      build: pricey,
      taker: TAKER,
      memo: MEMO,
      computeUnitLimit: 200_000,
      lookupTables: TABLES(),
    });
    expect(out.microLamports).toBe(BUY_PRIORITY_FEE_CAP_MICRO_LAMPORTS);
  });
});

describe("validateSwapBuild", () => {
  const x = { taker: TAKER, outputMint: MINT, lamports: LAMPORTS, slippageBps: 300 };

  it("accepts the expected build", () => {
    expect(() => validateSwapBuild(fresh(), x)).not.toThrow();
  });

  it("rejects an amount above (or different from) the capped lamports", () => {
    expect(() => validateSwapBuild({ ...fresh(), inAmount: (LAMPORTS + 1n).toString() }, x)).toThrow(InvalidSwapBuild);
  });

  it("rejects a foreign signer, a tip, a wrong mint and looser slippage", () => {
    const foreign = fresh();
    foreign.swapInstruction.accounts.push({ pubkey: testAddress(5), isSigner: true, isWritable: false });
    expect(() => validateSwapBuild(foreign, x)).toThrow(/foreign signer/);
    expect(() => validateSwapBuild({ ...fresh(), tipInstruction: fresh().swapInstruction }, x)).toThrow(/tip/);
    expect(() => validateSwapBuild({ ...fresh(), outputMint: testAddress(78) }, x)).toThrow(/output mint/);
    expect(() => validateSwapBuild({ ...fresh(), slippageBps: 500 }, x)).toThrow(/slippage/);
  });

  it("M2: rejects a min out looser than the slippage bound", () => {
    const loose = { ...fresh(), otherAmountThreshold: (MOCK_MIN_OUT - 1n).toString() };
    expect(() => validateSwapBuild(loose, x)).toThrow(/slippage bound/);
    expect(() => validateSwapBuild({ ...fresh(), otherAmountThreshold: "0" }, x)).toThrow(/slippage bound/);
  });
});

describe("assertAllowedSwapInstructions (B1.1)", () => {
  const x = { taker: TAKER, outputMint: MINT, lamports: LAMPORTS };
  const b64d = getBase64Decoder();
  const data = (bytes: number[]) => b64d.decode(Uint8Array.from(bytes));
  const ro = (pubkey: string) => ({ pubkey, isSigner: false, isWritable: false });
  const rw = (pubkey: string) => ({ pubkey, isSigner: false, isWritable: true });
  const signer = { pubkey: TAKER, isSigner: true, isWritable: true };

  it("accepts the standard wrap / swap / unwrap shape", async () => {
    await expect(assertAllowedSwapInstructions(fresh(), x)).resolves.toBeUndefined();
  });

  it("rejects a swap instruction from another program", async () => {
    const b = fresh();
    b.swapInstruction.programId = testAddress(3);
    await expect(assertAllowedSwapInstructions(b, x)).rejects.toThrow(/Jupiter aggregator/);
  });

  it("rejects Approve, SetAuthority and token Transfer in setup/cleanup/other", async () => {
    const { wsol } = await takerTokenAccounts(TAKER, address(MINT));
    for (const d of [4, 6, 3]) {
      const b = fresh();
      b.otherInstructions = [
        {
          programId: TEST_PROGRAMS.token,
          accounts: [rw(wsol), ro(testAddress(9)), signer],
          data: data([d, 1, 0, 0, 0, 0, 0, 0, 0]),
        },
      ];
      await expect(assertAllowedSwapInstructions(b, x)).rejects.toThrow(/not allowed/);
    }
  });

  it("rejects an unknown program and a SOL transfer to a foreign account or above the cap", async () => {
    const b = fresh();
    b.setupInstructions.push({ programId: testAddress(8), accounts: [], data: data([0]) });
    await expect(assertAllowedSwapInstructions(b, x)).rejects.toThrow(/not allowed/);

    const leak = fresh();
    const transfer = leak.setupInstructions[2] as JupiterInstruction;
    transfer.accounts[1] = rw(testAddress(9));
    await expect(assertAllowedSwapInstructions(leak, x)).rejects.toThrow(/SOL transfer/);

    const more = fresh();
    (more.setupInstructions[2] as JupiterInstruction).data = data([
      2,
      0,
      0,
      0,
      ...getU64Encoder().encode(LAMPORTS + 1n),
    ]);
    await expect(assertAllowedSwapInstructions(more, x)).rejects.toThrow(/above the capped amount/);

    // n3: a wSOL top-up hidden in the cleanup instruction counts toward the cap too.
    const cleanupTopUp = fresh();
    cleanupTopUp.cleanupInstruction = { ...(cleanupTopUp.setupInstructions[2] as JupiterInstruction) };
    await expect(assertAllowedSwapInstructions(cleanupTopUp, x)).rejects.toThrow(/above the capped amount/);

    const twice = fresh();
    twice.otherInstructions.push(twice.setupInstructions[2] as JupiterInstruction);
    await expect(assertAllowedSwapInstructions(twice, x)).rejects.toThrow(/above the capped amount/);
  });

  it("rejects an ATA for another owner, payer or mint, and a CloseAccount to a foreign destination", async () => {
    const owner = fresh();
    (owner.setupInstructions[0] as JupiterInstruction).accounts[2] = ro(testAddress(9));
    await expect(assertAllowedSwapInstructions(owner, x)).rejects.toThrow(/ATA/);

    const mint = fresh();
    (mint.setupInstructions[0] as JupiterInstruction).accounts[3] = ro(testAddress(9));
    await expect(assertAllowedSwapInstructions(mint, x)).rejects.toThrow(/ATA/);

    const token2022 = fresh();
    (token2022.setupInstructions[0] as JupiterInstruction).accounts[5] = ro(TOKEN_2022_PROGRAM_ADDRESS);
    await expect(assertAllowedSwapInstructions(token2022, x)).rejects.toThrow(/ATA address mismatch/);

    const close = fresh();
    if (!close.cleanupInstruction) throw new Error("fixture");
    close.cleanupInstruction.accounts[1] = rw(testAddress(9));
    await expect(assertAllowedSwapInstructions(close, x)).rejects.toThrow(/CloseAccount/);
  });

  it("accepts an output ATA under Token-2022 when derived for it", async () => {
    const { out2022 } = await takerTokenAccounts(TAKER, address(MINT));
    const b = fresh();
    const create = b.setupInstructions[0] as JupiterInstruction;
    create.accounts[1] = rw(out2022);
    create.accounts[5] = ro(TOKEN_2022_PROGRAM_ADDRESS);
    await expect(assertAllowedSwapInstructions(b, x)).resolves.toBeUndefined();
  });
});

describe("resolveLookupTables (B1.2)", () => {
  const alt = () => Object.keys(BUILD.addressesByLookupTableAddress ?? {})[0] ?? "";

  it("uses the on-chain table when Jupiter's list is a prefix of it", async () => {
    const onChain = [...(TABLES()[alt() as Address] ?? []), testAddress(55)];
    const handlers = await mockBuyChain({ taker: TAKER, mint: MINT, lamports: LAMPORTS, tables: { [alt()]: onChain } });
    const { rpc } = mockSolanaRpc(handlers);
    expect(await resolveLookupTables(rpc as unknown as BuyRpc, BUILD)).toEqual({ [alt()]: onChain });
  });

  it("rejects a table that differs, is missing, is deactivated or is not owned by the ALT program", async () => {
    const theirs = TABLES()[alt() as Address] ?? [];
    const cases = [
      { tables: { [alt()]: [testAddress(56), ...theirs.slice(1)] }, err: /differs/ },
      { tables: {}, err: /not found/ },
      { tables: { [alt()]: theirs }, deactivationSlot: "123", err: /deactivated/ },
      { tables: { [alt()]: theirs }, altOwner: testAddress(57), err: /not owned/ },
    ];
    for (const c of cases) {
      const { err, ...rest } = c;
      const { rpc } = mockSolanaRpc(await mockBuyChain({ taker: TAKER, mint: MINT, lamports: LAMPORTS, ...rest }));
      await expect(resolveLookupTables(rpc as unknown as BuyRpc, BUILD)).rejects.toThrow(err);
    }
  });
});

describe("buildCappedBuy", () => {
  const run = async (chain: Partial<Parameters<typeof mockBuyChain>[0]> = {}) => {
    const build = vi.fn(async (p: { amount: bigint; taker: string; outputMint: string }) =>
      mockJupiterBuild({ taker: p.taker, mint: p.outputMint, lamports: p.amount }),
    );
    const handlers = await mockBuyChain({ taker: TAKER, mint: MINT, lamports: LAMPORTS, tables: TABLES(), ...chain });
    const { rpc, calls } = mockSolanaRpc(handlers);
    const out = buildCappedBuy({
      jupiter: { build },
      rpc: rpc as unknown as BuyRpc,
      taker: TAKER as Address,
      mint: MINT,
      lamports: LAMPORTS,
      slippageBps: 300,
      memo: MEMO,
    });
    return { out, build, calls };
  };

  it("asks Jupiter for exactly the capped lamports, checks ALTs and balances, sizes CU from the simulation", async () => {
    const { out: pending, build, calls } = await run({ units: 180_000 });
    const out = await pending;
    expect(build).toHaveBeenCalledOnce();
    expect(build.mock.calls[0]?.[0]).toMatchObject({ amount: LAMPORTS, taker: TAKER, slippageBps: 300 });
    // ALTs (jsonParsed), swap writable accounts (B1-r), balances before, then the simulation.
    expect(calls.map((c) => c.method)).toEqual([
      "getMultipleAccounts",
      "getMultipleAccounts",
      "getMultipleAccounts",
      "simulateTransaction",
    ]);
    const sim = calls[3]?.params[1] as { accounts: { addresses: string[]; encoding: string } };
    expect(sim).toMatchObject({ sigVerify: false, replaceRecentBlockhash: true, encoding: "base64" });
    expect(sim.accounts.encoding).toBe("base64");
    expect(sim.accounts.addresses[0]).toBe(TAKER);
    const { wsol } = await takerTokenAccounts(TAKER, address(MINT));
    expect(sim.accounts.addresses[1]).toBe(wsol);
    expect(out.computeUnitLimit).toBe(216_000);
    expect(out.simulatedUnits).toBe(180_000n);
    expect(out.simulatedOut).toBe(MOCK_MIN_OUT);
    expect(out.simulatedSpendLamports).toBeLessThanOrEqual(out.maxSpendLamports);
    const { tx, message } = decode(out.wire, out.build);
    expect(message.feePayer.address).toBe(TAKER);
    expect(tx.signatures[TAKER]).toBeNull();
  });

  it("B1.3: refuses when the simulation spends more SOL than the cap allows", async () => {
    const { out } = await run({ spend: maxSpendLamports(LAMPORTS) + 1n });
    await expect(out).rejects.toThrow(/spend/);
  });

  it("B1-r attack 1: refuses spending pre-existing wSOL beyond the cap (SOL delta of the taker alone looks fine)", async () => {
    // The taker already holds 5 SOL as wSOL. The route takes 2 SOL more than the cap from it, then CloseAccount
    // refunds the rest to the system account, so the system account alone loses only ≈ the cap.
    const extra = 2_000_000_000n;
    const wsolBefore = 2_039_280n + 5_000_000_000n;
    const { out } = await run({
      wsolBefore,
      wsolAfter: null,
      // Net change of the system account: −fee − cap − extra + wsolBefore refunded on close; the pot (system +
      // wSOL) loses cap + extra + fee, above the bound.
      spend: 5_000n + LAMPORTS + extra - wsolBefore,
    });
    await expect(out).rejects.toThrow(/spend/);
  });

  it("B1-r: the same route without the extra wSOL draw passes", async () => {
    const wsolBefore = 2_039_280n + 5_000_000_000n;
    const { out } = await run({ wsolBefore, wsolAfter: null, spend: 5_000n - wsolBefore + LAMPORTS });
    await expect(out).resolves.toMatchObject({ simulatedOut: MOCK_MIN_OUT });
  });

  it("B1-r attack 2: refuses a swap that writes another token account the taker owns (e.g. USDC)", async () => {
    const usdcAta = testAddress(123);
    const handlers = await mockBuyChain({
      taker: TAKER,
      mint: MINT,
      lamports: LAMPORTS,
      tables: TABLES(),
      accounts: {
        [usdcAta]: {
          lamports: 2_039_280n,
          owner: TOKEN_2022_PROGRAM_ADDRESS,
          data: tokenAccountData(testAddress(124), TAKER, 1_000_000_000n),
        },
      },
    });
    const { rpc, calls } = mockSolanaRpc(handlers);
    await expect(
      buildCappedBuy({
        jupiter: {
          build: async (p) => {
            const b = await mockJupiterBuild({ taker: p.taker, mint: p.outputMint, lamports: p.amount });
            b.swapInstruction.accounts.push({ pubkey: usdcAta, isSigner: false, isWritable: true });
            return b;
          },
        },
        rpc: rpc as unknown as BuyRpc,
        taker: TAKER,
        mint: MINT,
        lamports: LAMPORTS,
        slippageBps: 300,
        memo: MEMO,
      }),
    ).rejects.toThrow(/another token account of the taker/);
    expect(calls.map((c) => c.method)).not.toContain("simulateTransaction");
  });

  it("B1-r: a writable token account owned by someone else (a pool vault) is fine", async () => {
    const vault = testAddress(12); // in the mock route, writable
    const { out } = await run({
      accounts: {
        [vault]: {
          lamports: 2_039_280n,
          owner: TEST_PROGRAMS.token,
          data: tokenAccountData(MINT, testAddress(125), 9_000_000_000n),
        },
      },
    });
    await expect(out).resolves.toBeDefined();
  });

  it("n5: the rent bound follows the simulated size of a new output ATA", () => {
    expect(rentExemptLamports(165)).toBe(2_039_280n);
    expect(rentExemptLamports(170)).toBe(2_074_080n); // Token-2022 ATA with ImmutableOwner
  });

  it("B1.3: refuses when the simulation delivers fewer tokens than min out", async () => {
    const { out } = await run({ out: MOCK_MIN_OUT - 1n });
    await expect(out).rejects.toBeInstanceOf(BuySimulationFailed);
  });

  it("refuses to return a transaction that fails simulation", async () => {
    const { out } = await run({
      simErr: { InstructionError: [2, { Custom: 1 }] },
      logs: ["Transfer: insufficient lamports 1, need 2"],
    });
    await expect(out).rejects.toBeInstanceOf(BuySimulationFailed);
  });

  it("refuses an instruction outside the allowlist before any RPC call", async () => {
    const handlers = await mockBuyChain({ taker: TAKER, mint: MINT, lamports: LAMPORTS, tables: TABLES() });
    const { rpc, calls } = mockSolanaRpc(handlers);
    await expect(
      buildCappedBuy({
        jupiter: {
          build: async (p) => {
            const b = await mockJupiterBuild({ taker: p.taker, mint: p.outputMint, lamports: p.amount });
            b.swapInstruction.programId = testAddress(3);
            return b;
          },
        },
        rpc: rpc as unknown as BuyRpc,
        taker: TAKER,
        mint: MINT,
        lamports: LAMPORTS,
        slippageBps: 300,
        memo: MEMO,
      }),
    ).rejects.toBeInstanceOf(InvalidSwapBuild);
    expect(calls).toEqual([]);
  });
});

describe("helpers", () => {
  it("sizes CU with a 1.2 margin, capped", () => {
    expect(swapComputeUnitLimit(100_000)).toBe(120_000);
    expect(swapComputeUnitLimit(null)).toBe(SWAP_CU_LIMIT_MAX);
    expect(swapComputeUnitLimit(5_000_000n)).toBe(SWAP_CU_LIMIT_MAX);
  });
  it("bounds the spend: cap + new output ATA rent + base fee + priority cap at max CU", () => {
    expect(maxSpendLamports(1_000n, 2_039_280n)).toBe(1_000n + 2_039_280n + 5_000n + 1_400_000n);
    expect(maxSpendLamports(1_000n, 0n)).toBe(1_000n + 5_000n + 1_400_000n);
  });
  it("explains common simulation failures without echoing logs", () => {
    expect(explainSimulation({ InstructionError: [0, "InsufficientFundsForRent"] }, null)).toMatch(/not enough SOL/);
    expect(explainSimulation("x", ["Program log: secret-looking text"])).not.toContain("secret");
  });
});
