/**
 * Test helpers (not for production code): a synthetic Jupiter `/build` response shaped like the documented one,
 * and a mocked JSON-RPC transport. Import from `@rug-actuary/solana/testing`.
 */
import {
  createSolanaRpcFromTransport,
  getBase58Decoder,
  getBase64Decoder,
  getU64Encoder,
  type RpcTransport,
} from "@solana/kit";
import type { JupiterBuildResponse, JupiterInstruction } from "./jupiter";
import { WSOL_MINT_ADDRESS } from "./jupiter";

const b58 = getBase58Decoder();
const b64 = getBase64Decoder();

/** Deterministic valid 32-byte address from a seed byte. */
export function testAddress(seed: number): string {
  const bytes = new Uint8Array(32);
  bytes.fill(seed & 0xff);
  bytes[0] = 1 + (seed % 200);
  return b58.decode(bytes);
}

export const TEST_PROGRAMS = {
  system: "11111111111111111111111111111111",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  ata: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  jupiter: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  computeBudget: "ComputeBudget111111111111111111111111111111",
} as const;

const data = (bytes: number[]) => b64.decode(Uint8Array.from(bytes));

export function priceIx(microLamports: bigint): JupiterInstruction {
  return {
    programId: TEST_PROGRAMS.computeBudget,
    accounts: [],
    data: data([3, ...getU64Encoder().encode(microLamports)]),
  };
}

/** A `/build` response for an ExactIn wSOL → mint swap of `lamports` by `taker`, with one lookup table. */
export function mockJupiterBuild(a: {
  taker: string;
  mint: string;
  lamports: bigint;
  slippageBps?: number;
  microLamports?: bigint;
}): JupiterBuildResponse {
  const pool = [testAddress(11), testAddress(12), testAddress(13), testAddress(14), testAddress(15), testAddress(16)];
  const alt = testAddress(99);
  const takerWsol = testAddress(21);
  const takerOut = testAddress(22);
  const signer = { pubkey: a.taker, isSigner: true, isWritable: true };
  const ro = (pubkey: string) => ({ pubkey, isSigner: false, isWritable: false });
  const rw = (pubkey: string) => ({ pubkey, isSigner: false, isWritable: true });
  return {
    inputMint: WSOL_MINT_ADDRESS,
    outputMint: a.mint,
    inAmount: a.lamports.toString(),
    outAmount: "123456789",
    otherAmountThreshold: "119753085",
    swapMode: "ExactIn",
    slippageBps: a.slippageBps ?? 300,
    priceImpactPct: "0.0123",
    computeBudgetInstructions: [priceIx(a.microLamports ?? 50_000n)],
    setupInstructions: [
      {
        programId: TEST_PROGRAMS.ata,
        accounts: [signer, rw(takerOut), ro(a.taker), ro(a.mint), ro(TEST_PROGRAMS.system), ro(TEST_PROGRAMS.token)],
        data: data([1]),
      },
      {
        programId: TEST_PROGRAMS.system,
        accounts: [signer, rw(takerWsol)],
        data: data([2, 0, 0, 0, ...getU64Encoder().encode(a.lamports)]),
      },
    ],
    swapInstruction: {
      programId: TEST_PROGRAMS.jupiter,
      accounts: [
        ro(TEST_PROGRAMS.token),
        signer,
        rw(takerWsol),
        rw(takerOut),
        ...pool.map((p, i) => (i % 2 ? rw(p) : ro(p))),
      ],
      data: data([229, 23, 203, 151, 122, 227, 173, 42, 1, 2, 3, 4]),
    },
    cleanupInstruction: {
      programId: TEST_PROGRAMS.token,
      accounts: [rw(takerWsol), signer, signer],
      data: data([9]),
    },
    otherInstructions: [],
    tipInstruction: null,
    addressesByLookupTableAddress: { [alt]: pool },
    blockhashWithMetadata: {
      blockhash: Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff),
      lastValidBlockHeight: 300_000_123,
    },
  };
}

type Handler = (params: unknown[]) => unknown;

/** Mocked JSON-RPC transport recording calls; unknown methods throw. */
export function mockSolanaRpc(handlers: Record<string, Handler>) {
  const calls: { method: string; params: unknown[] }[] = [];
  const transport = (async ({ payload }: { payload: unknown }) => {
    const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
    calls.push({ method, params });
    const h = handlers[method];
    if (!h) throw new Error(`unexpected RPC method ${method}`);
    return { jsonrpc: "2.0", id, result: h(params) };
  }) as RpcTransport;
  return { rpc: createSolanaRpcFromTransport(transport), calls };
}

/** simulateTransaction result in the RPC's JSON shape. */
export function simulationResult(units: number, err: unknown = null, logs: string[] = []) {
  return {
    context: { slot: 1 },
    value: { err, logs, accounts: null, unitsConsumed: units, returnData: null },
  };
}
