/**
 * Test helpers (not for production code): a synthetic Jupiter `/build` response shaped like the documented one
 * (wSOL wrap via ATA + transfer + SyncNative, Jupiter swap, CloseAccount), a mocked JSON-RPC transport and a
 * mocked chain for the capped-buy checks. Import from `@rug-actuary/solana/testing`.
 */
import {
  type Address,
  address,
  createSolanaRpcFromTransport,
  getAddressEncoder,
  getBase58Decoder,
  getBase64Decoder,
  getU64Encoder,
  type RpcTransport,
} from "@solana/kit";
import type { JupiterBuildResponse, JupiterInstruction } from "./jupiter";
import { WSOL_MINT_ADDRESS } from "./jupiter";
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  associatedTokenAddress,
  JUPITER_AGGREGATOR_PROGRAM_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
} from "./swap-allowlist";

const b58 = getBase58Decoder();
const b64 = getBase64Decoder();
const addrEnc = getAddressEncoder();

/** Deterministic valid 32-byte address from a seed byte. */
export function testAddress(seed: number): string {
  const bytes = new Uint8Array(32);
  bytes.fill(seed & 0xff);
  bytes[0] = 1 + (seed % 200);
  return b58.decode(bytes);
}

export const TEST_PROGRAMS = {
  system: SYSTEM_PROGRAM_ADDRESS,
  token: TOKEN_PROGRAM_ADDRESS,
  ata: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  jupiter: JUPITER_AGGREGATOR_PROGRAM_ADDRESS,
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

export const MOCK_OUT_AMOUNT = 123_456_789n;
/** ceil(out × 0.97): the min out Jupiter would return for 300 bps. */
export const MOCK_MIN_OUT = 119_753_086n;

/** A `/build` response for an ExactIn wSOL → mint swap of `lamports` by `taker`, with one lookup table. */
export async function mockJupiterBuild(a: {
  taker: string;
  mint: string;
  lamports: bigint;
  slippageBps?: number;
  microLamports?: bigint;
}): Promise<JupiterBuildResponse> {
  const pool = [testAddress(11), testAddress(12), testAddress(13), testAddress(14), testAddress(15), testAddress(16)];
  const alt = testAddress(99);
  const taker = address(a.taker);
  const takerWsol = await associatedTokenAddress(taker, address(WSOL_MINT_ADDRESS), TOKEN_PROGRAM_ADDRESS);
  const takerOut = await associatedTokenAddress(taker, address(a.mint), TOKEN_PROGRAM_ADDRESS);
  const signer = { pubkey: a.taker, isSigner: true, isWritable: true };
  const ro = (pubkey: string) => ({ pubkey, isSigner: false, isWritable: false });
  const rw = (pubkey: string) => ({ pubkey, isSigner: false, isWritable: true });
  const createAta = (ata: string, mint: string): JupiterInstruction => ({
    programId: TEST_PROGRAMS.ata,
    accounts: [signer, rw(ata), ro(a.taker), ro(mint), ro(TEST_PROGRAMS.system), ro(TEST_PROGRAMS.token)],
    data: data([1]),
  });
  return {
    inputMint: WSOL_MINT_ADDRESS,
    outputMint: a.mint,
    inAmount: a.lamports.toString(),
    outAmount: MOCK_OUT_AMOUNT.toString(),
    otherAmountThreshold: MOCK_MIN_OUT.toString(),
    swapMode: "ExactIn",
    slippageBps: a.slippageBps ?? 300,
    priceImpactPct: "0.0123",
    computeBudgetInstructions: [priceIx(a.microLamports ?? 50_000n)],
    setupInstructions: [
      createAta(takerOut, a.mint),
      createAta(takerWsol, WSOL_MINT_ADDRESS),
      {
        programId: TEST_PROGRAMS.system,
        accounts: [signer, rw(takerWsol)],
        data: data([2, 0, 0, 0, ...getU64Encoder().encode(a.lamports)]),
      },
      { programId: TEST_PROGRAMS.token, accounts: [rw(takerWsol)], data: data([17]) },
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
      accounts: [rw(takerWsol), rw(a.taker), signer],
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
export function simulationResult(units: number, err: unknown = null, logs: string[] = [], accounts: unknown = null) {
  return {
    context: { slot: 1 },
    value: { err, logs, accounts, unitsConsumed: units, returnData: null },
  };
}

/** Base64 `[data, "base64"]` of a 165-byte SPL token account (mint, owner, amount). */
export function tokenAccountData(mint: string, owner: string, amount: bigint): [string, "base64"] {
  const bytes = new Uint8Array(165);
  bytes.set(addrEnc.encode(address(mint)), 0);
  bytes.set(addrEnc.encode(address(owner)), 32);
  bytes.set(getU64Encoder().encode(amount), 64);
  bytes[108] = 1; // state = initialized
  return [b64.decode(bytes), "base64"];
}

/** Base64 `[data, "base64"]` of an 82-byte SPL mint with `decimals` (initialized, no authorities). */
export function mintAccountData(decimals: number, supply = 1_000_000_000_000n): [string, "base64"] {
  const bytes = new Uint8Array(82);
  bytes.set(getU64Encoder().encode(supply), 36);
  bytes[44] = decimals;
  bytes[45] = 1; // is_initialized
  return [b64.decode(bytes), "base64"];
}

const account = (lamports: bigint, owner: string, d: [string, "base64"] = ["", "base64"]) => ({
  lamports: Number(lamports),
  owner,
  data: d,
  executable: false,
  rentEpoch: 0,
  space: 0,
});

/**
 * RPC handlers for the capped-buy checks: lookup tables (jsonParsed), the taker's balances before, and a
 * simulation that spends `spend` lamports and delivers `out` tokens (defaults: the capped amount + rent + fees, min out).
 */
export async function mockBuyChain(a: {
  taker: string;
  mint: string;
  lamports: bigint;
  tables: Record<string, readonly string[]>;
  preLamports?: bigint;
  spend?: bigint;
  out?: bigint;
  units?: number;
  simErr?: unknown;
  logs?: string[];
  altOwner?: string;
  deactivationSlot?: string;
  /** Extra existing accounts (e.g. another token account of the taker) returned by base64 lookups. */
  accounts?: Record<string, { lamports: bigint; owner: string; data: [string, "base64"] }>;
  /** The taker's wSOL ATA before / after the simulation (null = does not exist). */
  wsolBefore?: bigint | null;
  wsolAfter?: bigint | null;
}) {
  const pre = a.preLamports ?? 10_000_000_000n;
  const spend = a.spend ?? a.lamports + 2_039_280n + 5_000n;
  const out = a.out ?? MOCK_MIN_OUT;
  const outAta: Address = await associatedTokenAddress(address(a.taker), address(a.mint), TOKEN_PROGRAM_ADDRESS);
  const wsolAta: Address = await associatedTokenAddress(
    address(a.taker),
    address(WSOL_MINT_ADDRESS),
    TOKEN_PROGRAM_ADDRESS,
  );
  const wsolAccount = (lamports: bigint | null | undefined) =>
    lamports === null || lamports === undefined
      ? null
      : account(lamports, TOKEN_PROGRAM_ADDRESS, tokenAccountData(WSOL_MINT_ADDRESS, a.taker, lamports - 2_039_280n));
  const handlers: Record<string, Handler> = {
    getMultipleAccounts: (params) => {
      const [keys, cfg] = params as [string[], { encoding: string }];
      if (cfg.encoding === "jsonParsed")
        return {
          context: { slot: 1 },
          value: keys.map((k) => {
            const list = a.tables[k];
            if (!list) return null;
            return {
              lamports: 1_000_000,
              owner: a.altOwner ?? ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
              executable: false,
              rentEpoch: 0,
              space: 56 + 32 * list.length,
              data: {
                program: "address-lookup-table",
                parsed: {
                  type: "lookupTable",
                  info: {
                    addresses: list,
                    deactivationSlot: a.deactivationSlot ?? "18446744073709551615",
                    lastExtendedSlot: "1",
                    lastExtendedSlotStartIndex: 0,
                  },
                },
                space: 56 + 32 * list.length,
              },
            };
          }),
        };
      return {
        context: { slot: 1 },
        value: keys.map((k) => {
          if (k === a.taker) return account(pre, SYSTEM_PROGRAM_ADDRESS);
          if (k === wsolAta) return wsolAccount(a.wsolBefore);
          const extra = a.accounts?.[k];
          return extra ? account(extra.lamports, extra.owner, extra.data) : null;
        }),
      };
    },
    simulateTransaction: (params) => {
      const cfg = params[1] as { accounts?: { addresses: string[] } };
      const keys = cfg.accounts?.addresses ?? [];
      const accounts = keys.map((k) =>
        k === a.taker
          ? account(pre - spend, SYSTEM_PROGRAM_ADDRESS)
          : k === outAta
            ? account(2_039_280n, TOKEN_PROGRAM_ADDRESS, tokenAccountData(a.mint, a.taker, out))
            : k === wsolAta
              ? wsolAccount(a.wsolAfter)
              : null,
      );

      return simulationResult(a.units ?? 150_000, a.simErr ?? null, a.logs ?? [], a.simErr ? null : accounts);
    },
  };
  return handlers;
}
