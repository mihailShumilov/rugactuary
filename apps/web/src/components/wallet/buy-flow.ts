/**
 * Client side of the in-app capped buy (BUILD_SPEC §10.2). Framework-free so it can be unit tested:
 *   build (POST /api/buy/build) → decode + check (v0, fee payer = connected account, unsigned)
 *   → simulate through /api/rpc → wallet signs (Wallet Standard via kit-plugin-wallet) → send through /api/rpc
 *   → poll getSignatureStatuses.
 * The browser never sees an RPC key: every RPC call goes to the same-origin /api/rpc proxy.
 */
import { BuyBuildResponse, BuyErrorBody } from "@rug-actuary/core";
import {
  type Address,
  assertIsTransactionWithinSizeLimit,
  type Base64EncodedWireTransaction,
  type GetSignatureStatusesApi,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionLifetimeConstraintFromCompiledTransactionMessage,
  isTransactionModifyingSigner,
  isTransactionPartialSigner,
  isTransactionSendingSigner,
  type Rpc,
  type SendTransactionApi,
  type Signature,
  type SimulateTransactionApi,
  type Transaction,
  type TransactionSigner,
  type TransactionWithinSizeLimit,
  type TransactionWithLifetime,
} from "@solana/kit";

export type BuyFlowRpc = Rpc<SimulateTransactionApi & SendTransactionApi & GetSignatureStatusesApi>;
/** T = max loss if it dies; B = optional average loss (null = not set). ADR 005 rev. 2. */
export type BuildInput = { mint: string; account: string; maxLossUsd: number; avgLossUsd: number | null };
export type Built = BuyBuildResponse;
export type ReadyTx = Transaction & TransactionWithinSizeLimit & TransactionWithLifetime;

export class BuyFlowError extends Error {
  override name = "BuyFlowError";
}

/** POST /api/buy/build; server errors become a readable BuyFlowError. */
export async function requestBuild(input: BuildInput, fetchFn: typeof fetch = fetch): Promise<Built> {
  const res = await fetchFn("/api/buy/build", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mint: input.mint,
      account: input.account,
      max_loss_usd: input.maxLossUsd,
      ...(input.avgLossUsd === null ? {} : { avg_loss_usd: input.avgLossUsd }),
    }),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const err = BuyErrorBody.safeParse(body);
    throw new BuyFlowError(err.success ? err.data.error.message : `could not build the buy (${res.status}).`);
  }
  const parsed = BuyBuildResponse.safeParse(body);
  if (!parsed.success) throw new BuyFlowError("the server returned an unexpected response.");
  return parsed.data;
}

/** Decode the server's base64 tx and check it is v0, unsigned and paid by the connected account. */
export async function decodeUnsigned(b64: string, account: Address): Promise<ReadyTx> {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (compiled.version !== 0) throw new BuyFlowError("expected a v0 transaction.");
  if (compiled.staticAccounts[0] !== account) throw new BuyFlowError("the fee payer is not your wallet.");
  const signers = Object.keys(tx.signatures);
  if (signers.length !== 1 || signers[0] !== account) throw new BuyFlowError("only your wallet may sign this buy.");
  if (Object.values(tx.signatures).some((s) => s !== null)) throw new BuyFlowError("transaction is already signed.");
  const lifetimeConstraint = await getTransactionLifetimeConstraintFromCompiledTransactionMessage(compiled);
  const ready = { ...tx, lifetimeConstraint } as Transaction & TransactionWithLifetime;
  assertIsTransactionWithinSizeLimit(ready);
  return ready;
}

export type SimulationView = { ok: boolean; unitsConsumed: number | null; error: string | null };

/** Simulate the unsigned tx (sigVerify=false) through /api/rpc. */
export async function simulate(rpc: BuyFlowRpc, wire: Base64EncodedWireTransaction): Promise<SimulationView> {
  const { value } = await rpc
    .simulateTransaction(wire, {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    })
    .send();
  return {
    ok: value.err === null,
    unitsConsumed: value.unitsConsumed === undefined ? null : Number(value.unitsConsumed),
    error: value.err === null ? null : "the swap fails in simulation. nothing was signed.",
  };
}

export type SignOutcome =
  | { kind: "signed"; wire: Base64EncodedWireTransaction; signature: Signature }
  | { kind: "sent"; signature: Signature };

/** Ask the wallet to sign. Prefers sign-only (then we send via /api/rpc); falls back to the wallet's sign-and-send. */
export async function signWithWallet(
  signer: TransactionSigner,
  tx: ReadyTx,
  abortSignal?: AbortSignal,
): Promise<SignOutcome> {
  const config = abortSignal ? { abortSignal } : {};
  if (isTransactionModifyingSigner(signer)) {
    const [signed] = await signer.modifyAndSignTransactions([tx], config);
    if (!signed) throw new BuyFlowError("the wallet returned no transaction.");
    return {
      kind: "signed",
      wire: getBase64EncodedWireTransaction(signed),
      signature: getSignatureFromTransaction(signed),
    };
  }
  if (isTransactionPartialSigner(signer)) {
    const [sigs] = await signer.signTransactions([tx], config);
    if (!sigs) throw new BuyFlowError("the wallet returned no signature.");
    const signed = { ...tx, signatures: { ...tx.signatures, ...sigs } };
    return {
      kind: "signed",
      wire: getBase64EncodedWireTransaction(signed),
      signature: getSignatureFromTransaction(signed),
    };
  }
  if (isTransactionSendingSigner(signer)) {
    const [sig] = await signer.signAndSendTransactions([tx], config);
    if (!sig) throw new BuyFlowError("the wallet returned no signature.");
    return { kind: "sent", signature: getBase58Decoder().decode(sig) as Signature };
  }
  throw new BuyFlowError("this wallet cannot sign transactions.");
}

export async function send(rpc: BuyFlowRpc, wire: Base64EncodedWireTransaction): Promise<Signature> {
  return rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3n }).send();
}

export type Confirmation = "confirmed" | "failed" | "timeout";

/** Poll getSignatureStatuses until confirmed/finalized, an error, or the timeout. */
export async function confirm(
  rpc: BuyFlowRpc,
  signature: Signature,
  opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Confirmation> {
  const timeoutMs = opts.timeoutMs ?? 75_000;
  const intervalMs = opts.intervalMs ?? 2_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let waited = 0; waited <= timeoutMs; waited += intervalMs) {
    if (opts.signal?.aborted) return "timeout";
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const st = value[0];
    if (st?.err) return "failed";
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return "confirmed";
    await sleep(intervalMs);
  }
  return "timeout";
}

/**
 * Sign with the connected wallet, send through /api/rpc (or let the wallet send), then poll. Shared by the capped
 * buy panel and the Blink preview so both use one path to the wallet.
 */
export async function signSendConfirm(
  rpc: BuyFlowRpc,
  signer: TransactionSigner,
  tx: ReadyTx,
  signal?: AbortSignal,
): Promise<{ signature: Signature; status: Confirmation }> {
  const signed = await signWithWallet(signer, tx, signal);
  const signature = signed.kind === "signed" ? await send(rpc, signed.wire) : signed.signature;
  const status = await confirm(rpc, signature, signal ? { signal } : {});
  return { signature, status };
}
