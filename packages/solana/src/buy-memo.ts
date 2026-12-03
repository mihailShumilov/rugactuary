/**
 * Buy memo (BUILD_SPEC §10.1): `RA1|buy|<mint>|p=<p>|cap=<S*>|b=<latest_batch_id>`.
 * Written into the user's capped buy so the cap and the estimate it came from are on-chain with the swap.
 */
import { BatchId } from "@rug-actuary/core";
import { MEMO_MAX_BYTES, MemoTooLong } from "./memo";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type BuyMemoInput = {
  mint: string;
  /** P(death) of the head the cap was sized on, in [0, 1]. */
  p: number;
  /** S* in USD. */
  capUsd: number;
  /** Latest committed batch for the pool, or null when none. */
  batchId: string | null;
};

export function buyMemo(a: BuyMemoInput): string {
  if (!B58.test(a.mint)) throw new TypeError("mint must be a base58 address");
  if (!Number.isFinite(a.p) || a.p < 0 || a.p > 1) throw new RangeError("p must be in [0, 1]");
  if (!Number.isFinite(a.capUsd) || a.capUsd <= 0) throw new RangeError("cap must be > 0");
  if (a.batchId !== null && !BatchId.safeParse(a.batchId).success) throw new TypeError("invalid batch id");
  const memo = [
    "RA1",
    "buy",
    a.mint,
    `p=${a.p.toFixed(4)}`,
    `cap=${a.capUsd.toFixed(2)}`,
    `b=${a.batchId ?? "none"}`,
  ].join("|");
  const bytes = new TextEncoder().encode(memo).length;
  if (bytes > MEMO_MAX_BYTES) throw new MemoTooLong(`Memo is ${bytes} bytes (max ${MEMO_MAX_BYTES})`);
  return memo;
}

export type ParsedBuyMemo = { mint: string; p: number; capUsd: number; batchId: string | null };

export function parseBuyMemo(memo: string): ParsedBuyMemo | null {
  const m = /^RA1\|buy\|([1-9A-HJ-NP-Za-km-z]{32,44})\|p=(\d\.\d{4})\|cap=(\d+\.\d{2})\|b=([^|]+)$/.exec(memo);
  if (!m) return null;
  const [, mint, p, cap, b] = m as unknown as [string, string, string, string, string];
  if (b !== "none" && !BatchId.safeParse(b).success) return null;
  return { mint, p: Number(p), capUsd: Number(cap), batchId: b === "none" ? null : b };
}
