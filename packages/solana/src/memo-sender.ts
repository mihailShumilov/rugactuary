/**
 * Memo send/confirm over an injected Kit RPC (BUILD_SPEC §9.3). The RPC is created by the caller
 * (`createSolanaRpc(HELIUS_RPC_URL)` in the engine, a mocked transport in tests).
 * Flow: blockhash → priority fee → simulate (sigVerify=false) → size CU → sign → send → poll status.
 */
import {
  type Address,
  type Commitment,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  type GetBalanceApi,
  type GetBlockHeightApi,
  type GetBlockTimeApi,
  type GetLatestBlockhashApi,
  type GetSignatureStatusesApi,
  getBase58Encoder,
  type KeyPairSigner,
  type Rpc,
  type SendTransactionApi,
  type Signature,
  type SimulateTransactionApi,
} from "@solana/kit";
import {
  buildMemoMessage,
  clampPriorityFee,
  computeUnitLimitFor,
  MEMO_CU_LIMIT_MAX,
  type SignedMemoTransaction,
  signMemoMessage,
  unsignedWire,
} from "./memo-tx";

export type MemoRpc = Rpc<
  GetLatestBlockhashApi &
    SimulateTransactionApi &
    SendTransactionApi &
    GetSignatureStatusesApi &
    GetBlockTimeApi &
    GetBlockHeightApi &
    GetBalanceApi
>;

/** Committer balance in lamports at `confirmed`. */
export async function getCommitterBalance(rpc: MemoRpc, address: Address): Promise<bigint> {
  const { value } = await rpc.getBalance(address, { commitment: "confirmed" }).send();
  return value;
}

/** JSON for RPC error payloads, which may contain bigint (Kit upcasts numbers). */
export function safeJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x));
}

/** Kit RPC for memo commits (e.g. HELIUS_RPC_URL). The URL carries an API key: never log it. */
export function createMemoRpc(url: string): MemoRpc {
  return createSolanaRpc(url);
}

export class SimulationFailed extends Error {
  override name = "SimulationFailed";
}
export class InvalidSecretKey extends Error {
  override name = "InvalidSecretKey";
}

/** Committer signer from the base58 64-byte secret. Error messages never include the input. */
export async function committerSignerFromBase58(secret: string): Promise<KeyPairSigner> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(getBase58Encoder().encode(secret.trim()));
  } catch {
    throw new InvalidSecretKey("COMMITTER_SECRET_KEY is not valid base58");
  }
  if (bytes.length !== 64) throw new InvalidSecretKey("COMMITTER_SECRET_KEY must decode to 64 bytes");
  try {
    return await createKeyPairSignerFromBytes(bytes);
  } catch {
    throw new InvalidSecretKey("COMMITTER_SECRET_KEY is not a valid Ed25519 keypair");
  } finally {
    bytes.fill(0);
  }
}

export type PreparedMemo = SignedMemoTransaction & {
  computeUnitLimit: number;
  microLamports: bigint;
  unitsConsumed: bigint | null;
};

/**
 * Build, simulate and sign. `priorityFee` returns micro-lamports/CU (e.g. Helius "Medium");
 * a failure there falls back to the floor (memo commits must not stall on a fee oracle).
 */
export async function prepareMemoTransaction(args: {
  rpc: MemoRpc;
  signer: KeyPairSigner;
  memo: string;
  priorityFee: () => Promise<number>;
  onFeeError?: (e: unknown) => void;
}): Promise<PreparedMemo> {
  const { value: lifetime } = await args.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  let estimate: number | null = null;
  try {
    estimate = await args.priorityFee();
  } catch (e) {
    args.onFeeError?.(e);
  }
  const microLamports = clampPriorityFee(estimate);

  const probe = buildMemoMessage({
    feePayer: args.signer,
    memo: args.memo,
    lifetime,
    computeUnitLimit: MEMO_CU_LIMIT_MAX,
    microLamports,
  });
  const sim = await args.rpc
    .simulateTransaction(unsignedWire(probe), {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    })
    .send();
  if (sim.value.err !== null) throw new SimulationFailed(`simulation error: ${safeJson(sim.value.err)}`);
  const unitsConsumed = sim.value.unitsConsumed ?? null;
  const computeUnitLimit = unitsConsumed === null ? MEMO_CU_LIMIT_MAX : computeUnitLimitFor(unitsConsumed);

  const signed = await signMemoMessage(
    buildMemoMessage({ feePayer: args.signer, memo: args.memo, lifetime, computeUnitLimit, microLamports }),
  );
  return { ...signed, computeUnitLimit, microLamports, unitsConsumed };
}

/** Submit already-simulated wire bytes; returns the signature reported by the node. */
export async function sendPreparedMemo(rpc: MemoRpc, prepared: SignedMemoTransaction): Promise<Signature> {
  return rpc
    .sendTransaction(prepared.wire, {
      encoding: "base64",
      skipPreflight: true, // simulated in prepareMemoTransaction
      maxRetries: 5n,
    })
    .send();
}

export type CommitStatus =
  | { state: "confirmed"; signature: Signature; slot: bigint; blockTime: number }
  | { state: "failed"; signature: Signature; error: string }
  | { state: "pending"; signature: Signature }
  | { state: "expired"; signature: Signature };

const LANDED: readonly (Commitment | null)[] = ["confirmed", "finalized"];

/**
 * Blocks past `lastValidBlockHeight` before an unknown signature counts as expired. Covers RPC nodes
 * whose signature index lags their block height (load-balanced providers).
 */
export const EXPIRY_MARGIN_BLOCKS = 32n;

/**
 * Status of a sent memo. `expired` means it can never land, so a re-send is safe. The block height
 * is read BEFORE the signature status: if the height already shows expiry and the status lookup that
 * follows still knows nothing, the tx did not land (a landed tx is indexed before the chain advances
 * past it on the same node). An extra margin of EXPIRY_MARGIN_BLOCKS absorbs node lag.
 */
export async function getMemoStatus(
  rpc: MemoRpc,
  signature: Signature,
  lastValidBlockHeight: bigint,
): Promise<CommitStatus> {
  const height = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
  const { value } = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send();
  const st = value[0] ?? null;
  if (st !== null && st.err !== null) return { state: "failed", signature, error: safeJson(st.err) };
  if (st !== null && LANDED.includes(st.confirmationStatus)) {
    const blockTime = await rpc.getBlockTime(st.slot).send();
    if (blockTime === null) return { state: "pending", signature };
    return { state: "confirmed", signature, slot: st.slot, blockTime: Number(blockTime) };
  }
  if (st !== null) return { state: "pending", signature };
  return height > lastValidBlockHeight + EXPIRY_MARGIN_BLOCKS
    ? { state: "expired", signature }
    : { state: "pending", signature };
}

/** Poll until confirmed / failed / expired, or until `timeoutMs` (then `pending`). */
export async function waitForMemo(args: {
  rpc: MemoRpc;
  signature: Signature;
  lastValidBlockHeight: bigint;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<CommitStatus> {
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = args.now ?? Date.now;
  const deadline = now() + (args.timeoutMs ?? 90_000);
  for (;;) {
    const st = await getMemoStatus(args.rpc, args.signature, args.lastValidBlockHeight);
    if (st.state !== "pending" || now() >= deadline) return st;
    await sleep(args.pollMs ?? 2_000);
  }
}
