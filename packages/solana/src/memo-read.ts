/**
 * Read-only: fetch a committed transaction and extract its memos (verifier, status pages).
 * Decodes the base64 wire transaction with Kit codecs; memo programs are matched by
 * `getMemosFromInstructions` (all deployed Memo program addresses).
 */

import {
  type Address,
  createSolanaRpc,
  decompileTransactionMessage,
  type GetSignaturesForAddressApi,
  type GetTransactionApi,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Instruction,
  type Rpc,
  type Signature,
} from "@solana/kit";
import { getMemosFromInstructions } from "@solana-program/memo";

export type ReadRpc = Rpc<GetTransactionApi & GetSignaturesForAddressApi>;

/** Read-only RPC for the verifier (any public RPC URL). */
export function createReadRpc(url: string): ReadRpc {
  return createSolanaRpc(url);
}

export class TransactionNotFound extends Error {
  override name = "TransactionNotFound";
}
export class UnsupportedTransaction extends Error {
  override name = "UnsupportedTransaction";
}

export type MemoTransaction = {
  signature: Signature;
  slot: bigint;
  blockTime: number | null;
  /** Fee payer (first static account). */
  feePayer: Address;
  succeeded: boolean;
  memos: string[];
};

/** The tx was not paid by the expected fee payer (checked before any decompilation). */
export class ForeignTransaction extends Error {
  override name = "ForeignTransaction";
  constructor(
    readonly signature: string,
    readonly feePayer: string | null,
  ) {
    super(`transaction ${signature} is not paid by the expected fee payer`);
  }
}

export async function fetchMemoTransaction(
  rpc: Rpc<GetTransactionApi>,
  signature: Signature,
  opts: { expectedFeePayer?: string } = {},
): Promise<MemoTransaction> {
  const tx = await rpc
    .getTransaction(signature, { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" })
    .send();
  if (tx === null) throw new TransactionNotFound(`transaction ${signature} not found`);
  const wire = getBase64Encoder().encode(tx.transaction[0]);
  const decoded = getTransactionDecoder().decode(wire);
  const compiled = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
  // Fee payer is always the first static account, in every message version.
  const payer = compiled.staticAccounts[0] ?? null;
  if (opts.expectedFeePayer !== undefined && payer !== opts.expectedFeePayer)
    throw new ForeignTransaction(signature, payer);
  let message: ReturnType<typeof decompileTransactionMessage>;
  try {
    // Committer memos never use address lookup tables, so no lookup data is needed.
    message = decompileTransactionMessage(compiled);
  } catch {
    throw new UnsupportedTransaction(`transaction ${signature} cannot be decompiled without lookup tables`);
  }
  const feePayer = message.feePayer.address;
  const instructions: readonly Instruction[] = message.instructions;
  return {
    signature,
    slot: tx.slot,
    blockTime: tx.blockTime === null ? null : Number(tx.blockTime),
    feePayer,
    succeeded: tx.meta !== null && tx.meta.err === null,
    memos: getMemosFromInstructions(instructions).map((m) => m.memo),
  };
}
