/**
 * Capped buy pipeline (BUILD_SPEC §10.1 steps 3–4, §13 "Transactions", ADR 008), I/O injected:
 *   Jupiter /build (capped lamports) → validate amounts → program/instruction allowlist → lookup tables read
 *   on-chain and checked against Jupiter's map → taker balances before → assemble at max CU → simulate with the
 *   taker's post-state → balance-delta checks → re-assemble at ceil(units × 1.2) → UNSIGNED base64 wire.
 * Any failed check is an error; nothing is returned that would spend more than the cap or fail on-chain as built.
 */
import {
  type Address,
  type AddressesByLookupTableAddress,
  address,
  type GetMultipleAccountsApi,
  getAddressEncoder,
  getBase64Encoder,
  type Rpc,
  type SimulateTransactionApi,
} from "@solana/kit";
import { z } from "zod";
import type { JupiterBuildResponse, JupiterClient } from "./jupiter";

import { WSOL_MINT_ADDRESS } from "./jupiter";
import { safeJson } from "./memo-sender";
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
  assertAllowedSwapInstructions,
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_ACCOUNT_RENT_LAMPORTS,
  TOKEN_PROGRAM_ADDRESS,
  takerTokenAccounts,
} from "./swap-allowlist";

import {
  type AssembledBuy,
  assembleBuyTransaction,
  BUY_PRIORITY_FEE_CAP_MICRO_LAMPORTS,
  InvalidSwapBuild,
  JUPITER_MAX_BYTES,
  lookupTablesOf,
  SWAP_CU_LIMIT_MAX,
  swapComputeUnitLimit,
  validateSwapBuild,
} from "./swap-tx";

export type BuyRpc = Rpc<SimulateTransactionApi & GetMultipleAccountsApi>;

/** Base fee per signature (lamports); the buy has exactly one signature (the taker's). */
export const BASE_FEE_LAMPORTS_PER_SIGNATURE = 5_000n;
/** An ALT that is not being deactivated reports u64::MAX as its deactivation slot. */
const ALT_ACTIVE_SLOT = "18446744073709551615";

/** `getMultipleAccounts(…, { encoding: "jsonParsed" })` entry for an address lookup table. */
const OnChainLookupTable = z.object({
  owner: z.string(),
  data: z.object({
    program: z.literal("address-lookup-table"),
    parsed: z.object({
      type: z.literal("lookupTable"),
      info: z.object({
        addresses: z.array(z.string()).max(256),
        deactivationSlot: z.union([z.string(), z.bigint()]).transform(String),
      }),
    }),
  }),
});

export class BuySimulationFailed extends Error {
  override name = "BuySimulationFailed";
  constructor(
    message: string,
    /** Plain-language reason for the user. */
    readonly userMessage: string,
  ) {
    super(message);
  }
}

export type CappedBuyInput = {
  jupiter: Pick<JupiterClient, "build">;
  rpc: BuyRpc;
  taker: Address;
  mint: string;
  lamports: bigint;
  slippageBps: number;
  memo: string;
  /**
   * Extra check on Jupiter's validated route, before any further RPC work (e.g. the live-price drift check, ADR 008).
   * Throw to refuse the build.
   */
  checkBuild?: (build: JupiterBuildResponse) => void | Promise<void>;
};

export type CappedBuyResult = AssembledBuy & {
  build: JupiterBuildResponse;
  simulatedUnits: bigint | null;
  /** SOL the simulation took from the taker, and the most the checks allow. */
  simulatedSpendLamports: bigint;
  maxSpendLamports: bigint;
  /** Output tokens the simulation delivered (raw units). */
  simulatedOut: bigint;
};

/** Translate common simulation failures into user copy. Logs are untrusted: only matched, never echoed. */
export function explainSimulation(err: unknown, logs: readonly string[] | null): string {
  const text = `${safeJson(err)} ${(logs ?? []).join("\n")}`.toLowerCase();
  if (/insufficient (lamports|funds)|insufficientfundsforrent|accountnotfound/.test(text))
    return "not enough SOL in this wallet for the capped amount plus fees and rent.";
  if (/slippage|0x1771|exceeded/.test(text))
    return "price moved beyond the 3% slippage bound in simulation. try again.";
  if (/blockhash/.test(text)) return "the quote expired. try again.";
  return "the swap failed in simulation, so no transaction was returned. try again later.";
}

/**
 * Lookup tables for the transaction, read on-chain (B1.2): each table must be owned by the ALT program, active,
 * and Jupiter's list for it must be a prefix of the on-chain list (tables only grow). The on-chain lists are used.
 */
export async function resolveLookupTables(
  rpc: BuyRpc,
  b: JupiterBuildResponse,
): Promise<AddressesByLookupTableAddress> {
  const claimed = lookupTablesOf(b);
  const keys = Object.keys(claimed) as Address[];
  if (keys.length === 0) return {};
  if (keys.length > 8) throw new InvalidSwapBuild("too many lookup tables");
  const res = await rpc.getMultipleAccounts(keys, { encoding: "jsonParsed", commitment: "confirmed" }).send();
  if (res.value.length !== keys.length) throw new InvalidSwapBuild("lookup table lookup failed");
  const out: AddressesByLookupTableAddress = {};
  for (const [i, raw] of res.value.entries()) {
    const key = keys[i];
    if (!key || !raw) throw new InvalidSwapBuild("lookup table not found on-chain");
    const acc = OnChainLookupTable.safeParse(raw);
    if (!acc.success || acc.data.owner !== ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS)
      throw new InvalidSwapBuild("lookup table not owned by the lookup-table program");
    const info = acc.data.data.parsed.info;
    if (info.deactivationSlot !== ALT_ACTIVE_SLOT) throw new InvalidSwapBuild("lookup table deactivated");
    const onChain = info.addresses.map((a) => address(a));
    const theirs = claimed[key] ?? [];
    if (theirs.length > onChain.length || theirs.some((a, j) => a !== onChain[j]))
      throw new InvalidSwapBuild("lookup table differs from the on-chain table");
    out[key] = onChain;
  }
  return out;
}

const b64 = getBase64Encoder();
const addrEnc = getAddressEncoder();

type RawAccount = { lamports: bigint | number; data: readonly [string, string] | string[] } | null;

/** SPL token account (Token or Token-2022 base layout): mint 0..32, owner 32..64, amount u64 LE at 64. */
function tokenAmountFor(acc: RawAccount, mint: Address, owner: Address): bigint | null {
  if (!acc) return null;
  const raw = acc.data[0];
  if (typeof raw !== "string") return null;
  const bytes = new Uint8Array(b64.encode(raw));
  if (bytes.length < 72) return null;
  const enc = (a: Address) => new Uint8Array(addrEnc.encode(a));
  const same = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((v, i) => v === y[i]);
  if (!same(bytes.subarray(0, 32), enc(mint)) || !same(bytes.subarray(32, 64), enc(owner))) return null;
  return new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(64, true);
}

/** SPL mint (Token or Token-2022 base layout): decimals u8 at offset 44; owner must be a token program. */
export async function readMintDecimals(rpc: BuyRpc, mint: string): Promise<number | null> {
  const res = await rpc.getMultipleAccounts([address(mint)], { encoding: "base64", commitment: "confirmed" }).send();
  const acc = (res.value as unknown as readonly (RawAccount & { owner?: string })[])[0];
  if (!acc) return null;
  if (acc.owner !== TOKEN_PROGRAM_ADDRESS && acc.owner !== TOKEN_2022_PROGRAM_ADDRESS) return null;
  const raw = acc.data[0];
  if (typeof raw !== "string") return null;
  const bytes = new Uint8Array(b64.encode(raw));
  if (bytes.length < 82) return null;
  const decimals = bytes[44];
  return decimals === undefined || decimals > 18 ? null : decimals;
}

/** Output-token balance over the two candidate ATAs (Token, Token-2022); 0 when neither exists. */
function outBalance(accs: readonly RawAccount[], mint: Address, owner: Address): bigint {
  let sum = 0n;
  for (const a of accs) sum += tokenAmountFor(a, mint, owner) ?? 0n;
  return sum;
}

/** Rent-exempt minimum for `dataLen` bytes: (dataLen + 128) × 3480 lamports/byte-year × 2 years. */
export function rentExemptLamports(dataLen: number): bigint {
  return (BigInt(dataLen) + 128n) * 3_480n * 2n;
}

/**
 * Upper bound on SOL the taker (system account + wSOL ATA together) may lose (B1.3, review n5): the capped
 * lamports, the rent of a newly created output ATA (from its simulated size, so Token-2022 extensions are covered),
 * the base fee and the priority fee at our cap and the max CU limit. The wSOL ATA is inside the accounting, so its
 * rent is not a loss (refunded on close, or still the taker's if left open).
 */
export function maxSpendLamports(lamports: bigint, newOutAtaRent = TOKEN_ACCOUNT_RENT_LAMPORTS): bigint {
  const priority = (BigInt(SWAP_CU_LIMIT_MAX) * BUY_PRIORITY_FEE_CAP_MICRO_LAMPORTS + 999_999n) / 1_000_000n;
  return lamports + newOutAtaRent + BASE_FEE_LAMPORTS_PER_SIGNATURE + priority;
}

const TOKEN_PROGRAMS: ReadonlySet<string> = new Set([TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM_ADDRESS]);
const MAX_ACCOUNTS_PER_CALL = 100;

function bytesOfAccount(acc: RawAccount): Uint8Array | null {
  const raw = acc?.data[0];
  return typeof raw === "string" ? new Uint8Array(b64.encode(raw)) : null;
}

/**
 * Review B1-r: the swap instruction's writable accounts are not otherwise checked, and the taker signs it, so it is
 * the transfer authority of every token account the taker owns. Any existing writable account owned by Token or
 * Token-2022 whose owner field (bytes 32..64) is the taker must be one of the buy's own ATAs (wSOL, output under
 * either program); otherwise another holding (e.g. USDC) could be moved. Accounts that do not exist yet are new
 * (created in setup) and cannot hold the taker's funds.
 */
export async function assertSwapTouchesOnlyBuyAccounts(
  rpc: BuyRpc,
  b: JupiterBuildResponse,
  taker: Address,
  allowed: ReadonlySet<string>,
): Promise<void> {
  const writable = [
    ...new Set(b.swapInstruction.accounts.filter((a) => a.isWritable && !a.isSigner).map((a) => a.pubkey)),
  ].map((a) => address(a));
  const takerBytes = addrEnc.encode(taker);
  for (let i = 0; i < writable.length; i += MAX_ACCOUNTS_PER_CALL) {
    const chunk = writable.slice(i, i + MAX_ACCOUNTS_PER_CALL);
    const res = await rpc.getMultipleAccounts(chunk, { encoding: "base64", commitment: "confirmed" }).send();
    const accs = res.value as unknown as readonly ({ owner: string } & NonNullable<RawAccount>)[];
    if (accs.length !== chunk.length) throw new InvalidSwapBuild("account lookup failed");
    for (const [j, acc] of accs.entries()) {
      if (!acc || !TOKEN_PROGRAMS.has(acc.owner)) continue;
      const bytes = bytesOfAccount(acc);
      if (!bytes || bytes.length < 64) continue; // mints and other short token-program accounts have no owner field
      const ownedByTaker = takerBytes.every((v, k) => bytes[32 + k] === v);
      if (ownedByTaker && !allowed.has(chunk[j] ?? ""))
        throw new InvalidSwapBuild("the swap touches another token account of the taker");
    }
  }
}

export async function buildCappedBuy(x: CappedBuyInput): Promise<CappedBuyResult> {
  if (x.lamports <= 0n) throw new RangeError("lamports must be > 0");
  const build = await x.jupiter.build({
    inputMint: WSOL_MINT_ADDRESS,
    outputMint: x.mint,
    amount: x.lamports,
    taker: x.taker,
    slippageBps: x.slippageBps,
    maxBytes: JUPITER_MAX_BYTES,
  });
  validateSwapBuild(build, { taker: x.taker, outputMint: x.mint, lamports: x.lamports, slippageBps: x.slippageBps });
  if (x.checkBuild) await x.checkBuild(build);
  await assertAllowedSwapInstructions(build, { taker: x.taker, outputMint: x.mint, lamports: x.lamports });
  const lookupTables = await resolveLookupTables(x.rpc, build);

  const mint = address(x.mint);
  const { wsol, outToken, out2022 } = await takerTokenAccounts(x.taker, mint);
  await assertSwapTouchesOnlyBuyAccounts(x.rpc, build, x.taker, new Set([wsol, outToken, out2022]));
  // Taker system account + wSOL ATA are one SOL pot (B1-r): spending pre-existing wSOL counts as spend.
  const watched = [x.taker, wsol, outToken, out2022];
  const before = await x.rpc.getMultipleAccounts(watched, { encoding: "base64", commitment: "confirmed" }).send();
  const pre = before.value as unknown as readonly RawAccount[];
  if (pre.length !== watched.length) throw new InvalidSwapBuild("account lookup failed");
  const lamportsOf = (a: RawAccount | undefined) => (a ? BigInt(a.lamports) : 0n);
  const preLamports = lamportsOf(pre[0]) + lamportsOf(pre[1]);
  const preOut = outBalance(pre.slice(2), mint, x.taker);

  const probe = assembleBuyTransaction({
    build,
    taker: x.taker,
    memo: x.memo,
    computeUnitLimit: SWAP_CU_LIMIT_MAX,
    lookupTables,
  });
  const sim = await x.rpc
    .simulateTransaction(probe.wire, {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
      accounts: { addresses: watched, encoding: "base64" },
    })
    .send();
  if (sim.value.err !== null)
    throw new BuySimulationFailed("simulation failed", explainSimulation(sim.value.err, sim.value.logs ?? null));

  const post = (sim.value.accounts ?? []) as unknown as readonly RawAccount[];
  if (post.length !== watched.length || !post[0])
    throw new BuySimulationFailed("simulation returned no account state", "could not verify the swap. try again.");
  const spent = preLamports - (lamportsOf(post[0]) + lamportsOf(post[1]));
  // Rent of an output ATA created by this transaction, from its simulated size (Token-2022 extensions included).
  let newOutAtaRent = 0n;
  for (const k of [2, 3]) {
    const bytes = bytesOfAccount(post[k] ?? null);
    if (!pre[k] && bytes) newOutAtaRent += rentExemptLamports(bytes.length);
  }
  const maxSpend = maxSpendLamports(x.lamports, newOutAtaRent);
  if (spent > maxSpend)
    throw new BuySimulationFailed(
      `simulated spend ${spent} > bound ${maxSpend}`,
      "the simulated swap spends more SOL than the cap allows, so no transaction was returned.",
    );
  const received = outBalance(post.slice(1), mint, x.taker) - preOut;
  if (received < BigInt(build.otherAmountThreshold))
    throw new BuySimulationFailed(
      `simulated out ${received} < min out ${build.otherAmountThreshold}`,
      "the simulated swap delivers fewer tokens than the slippage bound, so no transaction was returned.",
    );

  const units = sim.value.unitsConsumed ?? null;
  const tx = assembleBuyTransaction({
    build,
    taker: x.taker,
    memo: x.memo,
    computeUnitLimit: swapComputeUnitLimit(units),
    lookupTables,
  });
  return {
    ...tx,
    build,
    simulatedUnits: units,
    simulatedSpendLamports: spent,
    maxSpendLamports: maxSpend,
    simulatedOut: received,
  };
}
