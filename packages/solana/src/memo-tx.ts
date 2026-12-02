/**
 * Pure Memo transaction assembly (BUILD_SPEC §9.3): v0 message, ComputeBudget limit + price,
 * one SPL Memo instruction, fee payer = committer. No network I/O in this module.
 */

import {
  appendTransactionMessageInstructions,
  type Base64EncodedWireTransaction,
  type Blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  type Signature,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type TransactionSigner,
} from "@solana/kit";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { getAddMemoInstruction } from "@solana-program/memo";
import { MEMO_MAX_BYTES, MemoTooLong } from "./memo";

/** BUILD_SPEC §9.3: ~20k CU. Raised (to MAX) only if simulation shows the memo needs more. */
export const MEMO_CU_LIMIT_DEFAULT = 20_000;
export const MEMO_CU_LIMIT_MAX = 60_000;
/** Headroom over simulated units. */
export const MEMO_CU_MARGIN = 1.2;

/** Priority fee bounds in micro-lamports per CU. Cap × MAX CU ≤ 0.00003 SOL. */
export const PRIORITY_FEE_FLOOR_MICRO_LAMPORTS = 1_000n;
export const PRIORITY_FEE_CAP_MICRO_LAMPORTS = 500_000n;

export class ComputeBudgetExceeded extends Error {
  override name = "ComputeBudgetExceeded";
}

export type BlockhashLifetime = { blockhash: Blockhash; lastValidBlockHeight: bigint };

export type MemoMessageInput = {
  feePayer: TransactionSigner;
  memo: string;
  lifetime: BlockhashLifetime;
  computeUnitLimit: number;
  microLamports: bigint;
};

export function assertMemoFits(memo: string): void {
  const bytes = new TextEncoder().encode(memo).length;
  if (bytes === 0 || bytes > MEMO_MAX_BYTES) throw new MemoTooLong(`Memo is ${bytes} bytes (1..${MEMO_MAX_BYTES})`);
}

/** Clamp a fee estimate into [floor, cap]; a missing or invalid estimate falls back to the floor. */
export function clampPriorityFee(
  estimate: number | null,
  floor = PRIORITY_FEE_FLOOR_MICRO_LAMPORTS,
  cap = PRIORITY_FEE_CAP_MICRO_LAMPORTS,
): bigint {
  if (estimate === null || !Number.isFinite(estimate) || estimate <= 0) return floor;
  const v = BigInt(Math.ceil(estimate));
  return v < floor ? floor : v > cap ? cap : v;
}

/** CU limit from simulated consumption: max(default, units × margin); throws above MAX. */
export function computeUnitLimitFor(unitsConsumed: bigint | number): number {
  const need = Math.ceil(Number(unitsConsumed) * MEMO_CU_MARGIN);
  if (need > MEMO_CU_LIMIT_MAX) throw new ComputeBudgetExceeded(`memo needs ~${need} CU (> ${MEMO_CU_LIMIT_MAX})`);
  return Math.max(MEMO_CU_LIMIT_DEFAULT, need);
}

export function buildMemoMessage(input: MemoMessageInput) {
  assertMemoFits(input.memo);
  if (!Number.isInteger(input.computeUnitLimit) || input.computeUnitLimit <= 0 || input.computeUnitLimit > 1_400_000)
    throw new RangeError("invalid compute unit limit");
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(input.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(input.lifetime, m),
    (m) =>
      appendTransactionMessageInstructions(
        [
          getSetComputeUnitLimitInstruction({ units: input.computeUnitLimit }),
          getSetComputeUnitPriceInstruction({ microLamports: input.microLamports }),
          getAddMemoInstruction({ memo: input.memo }),
        ],
        m,
      ),
  );
}

export type MemoMessage = ReturnType<typeof buildMemoMessage>;

/** Unsigned wire bytes for simulation (signatures are zero-filled; simulate with sigVerify=false). */
export function unsignedWire(message: MemoMessage): Base64EncodedWireTransaction {
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

export type SignedMemoTransaction = {
  signature: Signature;
  /** Base64 wire bytes. Never log this value. */
  wire: Base64EncodedWireTransaction;
  lastValidBlockHeight: bigint;
};

/** Signs with the embedded fee-payer signer. Ed25519 is deterministic: same message → same signature. */
export async function signMemoMessage(message: MemoMessage): Promise<SignedMemoTransaction> {
  const signed = await signTransactionMessageWithSigners(message);
  return {
    signature: getSignatureFromTransaction(signed),
    wire: getBase64EncodedWireTransaction(signed),
    lastValidBlockHeight: message.lifetimeConstraint.lastValidBlockHeight,
  };
}
