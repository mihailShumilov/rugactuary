/**
 * Read-only: fetch a committed transaction and extract its memos (verifier, status pages).
 * Decodes the base64 wire transaction with Kit codecs; memo programs are matched by
 * `getMemosFromInstructions` (all deployed Memo program addresses).
 */

import {
  type Address,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  decompileTransactionMessage,
  type GetSignaturesForAddressApi,
  type GetTransactionApi,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Instruction,
  isSolanaError,
  type Rpc,
  type RpcTransport,
  type Signature,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from "@solana/kit";
import { getMemosFromInstructions } from "@solana-program/memo";

export type ReadRpc = Rpc<GetTransactionApi & GetSignaturesForAddressApi>;

/** True for an HTTP 429 from the RPC transport. */
export function isRateLimited(e: unknown): boolean {
  return isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) && e.context.statusCode === 429;
}

/**
 * Wraps a transport so HTTP 429 answers are retried with exponential backoff (public RPCs rate-limit a full
 * `verify all` run). Other errors pass through unchanged.
 */
export function withRateLimitRetry(
  transport: RpcTransport,
  opts: { retries?: number; baseMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): RpcTransport {
  const retries = opts.retries ?? 8;
  const baseMs = opts.baseMs ?? 500;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return (async (config: Parameters<RpcTransport>[0]) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await transport(config);
      } catch (e) {
        if (!isRateLimited(e) || attempt >= retries) throw e;
        await sleep(Math.min(baseMs * 2 ** attempt, 15_000));
      }
    }
  }) as RpcTransport;
}

/** Read-only RPC for the verifier (any public RPC URL); retries rate-limited calls. */
export function createReadRpc(url: string): ReadRpc {
  return createSolanaRpcFromTransport(withRateLimitRetry(createDefaultRpcTransport({ url })));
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
