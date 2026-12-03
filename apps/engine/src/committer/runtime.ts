/** Wires Worker env → committer deps. Secrets stay here; nothing secret reaches logs or responses. */
import {
  committerSignerFromBase58,
  createMemoRpc,
  fetchHeliusPriorityFee,
  getCommitterBalance,
  getMemoStatus,
  MEMO_PROGRAM_ADDRESS,
  prepareMemoTransaction,
  sendPreparedMemo,
  waitForMemo,
} from "@rug-actuary/solana";
import { D1CommitterStore } from "./d1-store";
import { type Chain, CommitterConfigError, type CommitterDeps, type Log, type PublicFiles } from "./ports";
import { redact } from "./redact";

const HEX64 = /^[0-9a-f]{64}$/;

/** Structured JSON logs. Values are redacted if they look like a Helius URL or API key. */
export const jsonLog: Log = (level, event, fields = {}) => {
  const safe = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === "string" ? redact(v) : v]));
  const line = JSON.stringify({ level, event, ...safe });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
};

export { redact };

export function r2PublicFiles(bucket: R2Bucket): PublicFiles {
  return {
    async put(key, body, contentType) {
      await bucket.put(key, body, { httpMetadata: { contentType } });
    },
    async exists(key) {
      return (await bucket.head(key)) !== null;
    },
  };
}

export async function kitChain(rpcUrl: string, secretKeyB58: string, log: Log): Promise<Chain> {
  const rpc = createMemoRpc(rpcUrl);
  const signer = await committerSignerFromBase58(secretKeyB58);
  return {
    address: signer.address,
    prepare: (memo) =>
      prepareMemoTransaction({
        rpc,
        signer,
        memo,
        priorityFee: () =>
          fetchHeliusPriorityFee({ rpcUrl, accountKeys: [signer.address, MEMO_PROGRAM_ADDRESS], level: "Medium" }),
        onFeeError: (e) =>
          log("warn", "committer.fee_estimate_failed", { error: e instanceof Error ? e.message : "unknown" }),
      }),
    send: (prepared) => sendPreparedMemo(rpc, prepared),
    status: (sig, lvbh) => getMemoStatus(rpc, sig, lvbh),
    wait: (sig, lvbh) => waitForMemo({ rpc, signature: sig, lastValidBlockHeight: lvbh, timeoutMs: 90_000 }),
    balance: () => getCommitterBalance(rpc, signer.address),
  };
}

export type CommitterEnv = Pick<Env, "DB" | "PUBLIC"> & {
  HELIUS_RPC_URL?: string;
  COMMITTER_SECRET_KEY?: string;
  PROTOCOL_HASH?: string;
  PUBLIC_BASE_URL?: string;
};

/** True when both committer secrets are present (values are not inspected further here). */
export function committerConfigured(env: CommitterEnv): boolean {
  return Boolean(env.HELIUS_RPC_URL && env.COMMITTER_SECRET_KEY);
}

/** Throws CommitterConfigError (never echoing values) when a secret is missing or malformed. */
export async function committerDeps(env: CommitterEnv, log: Log = jsonLog): Promise<CommitterDeps> {
  if (!env.HELIUS_RPC_URL) throw new CommitterConfigError("HELIUS_RPC_URL is not set");
  if (!/^https:\/\/\S+$/.test(env.HELIUS_RPC_URL) || !URL.canParse(env.HELIUS_RPC_URL))
    throw new CommitterConfigError("HELIUS_RPC_URL must be a full https:// URL (value not shown)");
  if (!env.COMMITTER_SECRET_KEY) throw new CommitterConfigError("COMMITTER_SECRET_KEY is not set");
  if (env.PROTOCOL_HASH !== undefined && !HEX64.test(env.PROTOCOL_HASH))
    throw new CommitterConfigError("PROTOCOL_HASH must be 64 lowercase hex chars");
  return {
    store: new D1CommitterStore(env.DB),
    files: r2PublicFiles(env.PUBLIC),
    chain: await kitChain(env.HELIUS_RPC_URL, env.COMMITTER_SECRET_KEY, log),
    now: () => Math.floor(Date.now() / 1000),
    log,
    protocolHash: env.PROTOCOL_HASH ?? null,
    publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/+$/, "") ?? null,
  };
}
