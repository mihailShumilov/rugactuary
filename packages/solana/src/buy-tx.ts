/**
 * Capped buy pipeline (BUILD_SPEC §10.1 steps 3–4, §13 "Transactions"), I/O injected:
 *   Jupiter /build (capped lamports) → validate → assemble at max CU → simulate (sigVerify=false) →
 *   re-assemble at ceil(units × 1.2) → UNSIGNED base64 wire.
 * A failed simulation is an error explained to the user; nothing is returned that would fail on-chain as built.
 */
import type { Address, Rpc, SimulateTransactionApi } from "@solana/kit";
import type { JupiterBuildResponse, JupiterClient } from "./jupiter";
import { WSOL_MINT_ADDRESS } from "./jupiter";
import { safeJson } from "./memo-sender";
import {
  type AssembledBuy,
  assembleBuyTransaction,
  JUPITER_MAX_BYTES,
  SWAP_CU_LIMIT_MAX,
  swapComputeUnitLimit,
  validateSwapBuild,
} from "./swap-tx";

export type BuyRpc = Rpc<SimulateTransactionApi>;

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
};

export type CappedBuyResult = AssembledBuy & {
  build: JupiterBuildResponse;
  simulatedUnits: bigint | null;
};

/** Translate common simulation failures into user copy. Logs are untrusted: only matched, never echoed. */
export function explainSimulation(err: unknown, logs: readonly string[] | null): string {
  const text = `${safeJson(err)} ${(logs ?? []).join("\n")}`.toLowerCase();
  if (/insufficient (lamports|funds)|insufficientfundsforrent|accountnotfound/.test(text))
    return "Not enough SOL in this wallet for the capped amount plus fees and rent.";
  if (/slippage|0x1771|exceeded/.test(text))
    return "Price moved beyond the 3% slippage bound during simulation. Try again.";
  if (/blockhash/.test(text)) return "The quote expired. Try again.";
  return "The swap failed in simulation, so no transaction was returned. Try again later.";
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

  const probe = assembleBuyTransaction({ build, taker: x.taker, memo: x.memo, computeUnitLimit: SWAP_CU_LIMIT_MAX });
  const sim = await x.rpc
    .simulateTransaction(probe.wire, {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    })
    .send();
  if (sim.value.err !== null)
    throw new BuySimulationFailed("simulation failed", explainSimulation(sim.value.err, sim.value.logs ?? null));
  const units = sim.value.unitsConsumed ?? null;
  const tx = assembleBuyTransaction({
    build,
    taker: x.taker,
    memo: x.memo,
    computeUnitLimit: swapComputeUnitLimit(units),
  });
  return { ...tx, build, simulatedUnits: units };
}
