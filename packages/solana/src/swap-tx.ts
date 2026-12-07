/**
 * Pure assembly of a capped buy (BUILD_SPEC §10.1 step 4): Jupiter `/build` instructions → v0 message with
 *   [CU limit (ours), CU price (Jupiter's, clamped), setup…, swap, cleanup?, other…, Memo]
 * lookup tables read on-chain (checked against Jupiter's `addressesByLookupTableAddress`), blockhash from `blockhashWithMetadata`, fee payer = taker.
 * The result is UNSIGNED: the server never signs a user transaction (BUILD_SPEC §16.2 rule 5).
 *
 * Jupiter's response is untrusted input and is validated before use: mints, ExactIn amount equal to our capped
 * lamports, slippage not above ours, min out within that slippage, no signer other than the taker, no tip
 * instruction. The program / instruction allowlist is in `swap-allowlist.ts`.

 */
import {
  AccountRole,
  type Address,
  type AddressesByLookupTableAddress,
  address,
  appendTransactionMessageInstructions,
  type Base64EncodedWireTransaction,
  type Blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionSize,
  type Instruction,
  LEGACY_TRANSACTION_SIZE_LIMIT,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
  getSetComputeUnitPriceInstructionDataDecoder,
  SET_COMPUTE_UNIT_PRICE_DISCRIMINATOR,
} from "@solana-program/compute-budget";
import { getAddMemoInstruction } from "@solana-program/memo";
import { type JupiterBuildResponse, type JupiterInstruction, WSOL_MINT_ADDRESS } from "./jupiter";
import { assertMemoFits } from "./memo-tx";

export const SWAP_CU_LIMIT_MAX = 1_400_000;
/** Headroom over simulated units (Jupiter's documented factor). */
export const SWAP_CU_MARGIN = 1.2;
/** Priority fee cap for user buys: 1 lamport per CU → at most 0.0014 SOL at the max CU limit. */
export const BUY_PRIORITY_FEE_CAP_MICRO_LAMPORTS = 1_000_000n;
/** Byte budget asked of Jupiter, leaving room for our CU limit and Memo in a 1232-byte v0 transaction. */
export const JUPITER_MAX_BYTES = 1_050;

export class InvalidSwapBuild extends Error {
  override name = "InvalidSwapBuild";
}
export class TransactionTooLarge extends Error {
  override name = "TransactionTooLarge";
}

export type SwapExpectation = {
  taker: Address;
  outputMint: string;
  /** Capped input amount in lamports (ExactIn). */
  lamports: bigint;
  /** Max slippage we asked for. */
  slippageBps: number;
};

/** Reject a Jupiter build that does not match what we asked for, or that needs any signer but the taker. */
export function validateSwapBuild(b: JupiterBuildResponse, x: SwapExpectation): void {
  if (b.inputMint !== WSOL_MINT_ADDRESS) throw new InvalidSwapBuild("input mint is not wSOL");
  if (b.outputMint !== x.outputMint) throw new InvalidSwapBuild("output mint mismatch");
  if (b.swapMode !== "ExactIn") throw new InvalidSwapBuild(`unexpected swap mode ${b.swapMode}`);
  if (BigInt(b.inAmount) !== x.lamports) throw new InvalidSwapBuild("input amount differs from the capped amount");
  if (b.slippageBps > x.slippageBps) throw new InvalidSwapBuild("slippage above the requested bound");
  const out = BigInt(b.outAmount);
  const minOut = BigInt(b.otherAmountThreshold);
  if (out <= 0n) throw new InvalidSwapBuild("quoted output is zero");
  if (minOut > out) throw new InvalidSwapBuild("min out above quoted out");
  // The on-chain min-out must honour our slippage bound: minOut × 10000 ≥ out × (10000 − bps).
  if (minOut * 10_000n < out * BigInt(10_000 - x.slippageBps))
    throw new InvalidSwapBuild("min out below the slippage bound");
  if (b.tipInstruction) throw new InvalidSwapBuild("tip instruction not requested");
  for (const ix of allJupiterInstructions(b))
    for (const a of ix.accounts)
      if (a.isSigner && a.pubkey !== x.taker) throw new InvalidSwapBuild("an instruction requires a foreign signer");
}

function allJupiterInstructions(b: JupiterBuildResponse): JupiterInstruction[] {
  return [
    ...b.computeBudgetInstructions,
    ...b.setupInstructions,
    b.swapInstruction,
    ...(b.cleanupInstruction ? [b.cleanupInstruction] : []),
    ...b.otherInstructions,
  ];
}

const b64 = getBase64Encoder();

/** Jupiter instruction → Kit instruction (role from isSigner/isWritable, base64 data). */
export function toKitInstruction(ix: JupiterInstruction): Instruction {
  return {
    programAddress: address(ix.programId),
    accounts: ix.accounts.map((a) => ({
      address: address(a.pubkey),
      role:
        a.isSigner && a.isWritable
          ? AccountRole.WRITABLE_SIGNER
          : a.isSigner
            ? AccountRole.READONLY_SIGNER
            : a.isWritable
              ? AccountRole.WRITABLE
              : AccountRole.READONLY,
    })),
    data: new Uint8Array(b64.encode(ix.data)),
  };
}

/** Jupiter's CU price (max over its compute-budget instructions), clamped to the cap; null if none. */
export function jupiterComputeUnitPrice(b: JupiterBuildResponse): bigint | null {
  let price: bigint | null = null;
  for (const ix of b.computeBudgetInstructions) {
    if (ix.programId !== COMPUTE_BUDGET_PROGRAM_ADDRESS) throw new InvalidSwapBuild("non compute-budget instruction");
    const data = new Uint8Array(b64.encode(ix.data));
    if (data[0] !== SET_COMPUTE_UNIT_PRICE_DISCRIMINATOR) continue; // the CU limit is ours
    const v = getSetComputeUnitPriceInstructionDataDecoder().decode(data).microLamports;
    price = price === null || v > price ? v : price;
  }
  if (price === null) return null;
  return price > BUY_PRIORITY_FEE_CAP_MICRO_LAMPORTS ? BUY_PRIORITY_FEE_CAP_MICRO_LAMPORTS : price;
}

/** Jupiter's lookup-table map (untrusted; compared with the on-chain tables before use). */
export function lookupTablesOf(b: JupiterBuildResponse): AddressesByLookupTableAddress {
  const raw = b.addressesByLookupTableAddress ?? {};
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [address(k), v.map((a) => address(a))]));
}

export function lifetimeOf(b: JupiterBuildResponse): { blockhash: Blockhash; lastValidBlockHeight: bigint } {
  return {
    blockhash: getBase58Decoder().decode(Uint8Array.from(b.blockhashWithMetadata.blockhash)) as Blockhash,
    lastValidBlockHeight: BigInt(b.blockhashWithMetadata.lastValidBlockHeight),
  };
}

export type AssembledBuy = {
  /** Base64 wire bytes with an all-zero fee-payer signature slot. */
  wire: Base64EncodedWireTransaction;
  sizeBytes: number;
  computeUnitLimit: number;
  microLamports: bigint | null;
  lastValidBlockHeight: bigint;
};

/** Assemble the UNSIGNED v0 buy transaction. Validate the build first (`validateSwapBuild`). */
export function assembleBuyTransaction(a: {
  build: JupiterBuildResponse;
  taker: Address;
  memo: string;
  computeUnitLimit: number;
  /** Lookup tables as read on-chain (`resolveLookupTables`), never Jupiter's map directly. */
  lookupTables: AddressesByLookupTableAddress;
}): AssembledBuy {
  assertMemoFits(a.memo);
  if (!Number.isInteger(a.computeUnitLimit) || a.computeUnitLimit <= 0 || a.computeUnitLimit > SWAP_CU_LIMIT_MAX)
    throw new RangeError("invalid compute unit limit");
  const b = a.build;
  const microLamports = jupiterComputeUnitPrice(b);
  const instructions: Instruction[] = [
    getSetComputeUnitLimitInstruction({ units: a.computeUnitLimit }),
    ...(microLamports === null ? [] : [getSetComputeUnitPriceInstruction({ microLamports })]),
    ...b.setupInstructions.map(toKitInstruction),
    toKitInstruction(b.swapInstruction),
    ...(b.cleanupInstruction ? [toKitInstruction(b.cleanupInstruction)] : []),
    ...b.otherInstructions.map(toKitInstruction),
    getAddMemoInstruction({ memo: a.memo }),
  ];
  const lifetime = lifetimeOf(b);
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(a.taker, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, a.lookupTables),
  );
  const tx = compileTransaction(message);
  const sizeBytes = getTransactionSize(tx);
  if (sizeBytes > LEGACY_TRANSACTION_SIZE_LIMIT)
    throw new TransactionTooLarge(`transaction is ${sizeBytes} bytes (max ${LEGACY_TRANSACTION_SIZE_LIMIT})`);
  return {
    wire: getBase64EncodedWireTransaction(tx),
    sizeBytes,
    computeUnitLimit: a.computeUnitLimit,
    microLamports,
    lastValidBlockHeight: lifetime.lastValidBlockHeight,
  };
}

/** CU limit from simulated units: ceil(units × 1.2), capped at the max; the max when unknown. */
export function swapComputeUnitLimit(unitsConsumed: bigint | number | null | undefined): number {
  if (unitsConsumed === null || unitsConsumed === undefined) return SWAP_CU_LIMIT_MAX;
  return Math.min(SWAP_CU_LIMIT_MAX, Math.max(1, Math.ceil(Number(unitsConsumed) * SWAP_CU_MARGIN)));
}
