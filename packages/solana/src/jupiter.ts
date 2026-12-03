/**
 * Jupiter Swap API v2 `/build` and Price API v3 (verified against developers.jup.ag on 3 Dec 2026).
 * - GET https://api.jup.ag/swap/v2/build?inputMint&outputMint&amount&taker&slippageBps[&maxBytes] with `x-api-key`.
 *   Returns instructions (base64 data), `addressesByLookupTableAddress` and `blockhashWithMetadata` (byte array).
 *   `computeBudgetInstructions` holds the CU price only; the CU limit is ours (simulated).
 * - GET https://api.jup.ag/price/v3?ids=<mints> → `{ [mint]: { usdPrice, ... } }`; unpriced mints are omitted.
 * The API key is a secret: never log it, never echo it in errors.
 */
import { z } from "zod";

export const JUPITER_BASE_URL = "https://api.jup.ag";
export const WSOL_MINT_ADDRESS = "So11111111111111111111111111111111111111112";

const B58 = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const UInt = z.string().regex(/^\d+$/);

export const JupiterInstruction = z.object({
  programId: B58,
  accounts: z.array(z.object({ pubkey: B58, isSigner: z.boolean(), isWritable: z.boolean() })).max(256),
  data: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, "base64"),
});
export type JupiterInstruction = z.infer<typeof JupiterInstruction>;

export const JupiterBuildResponse = z.object({
  inputMint: B58,
  outputMint: B58,
  inAmount: UInt,
  outAmount: UInt,
  otherAmountThreshold: UInt,
  swapMode: z.string(),
  slippageBps: z.number().int().nonnegative(),
  priceImpactPct: z.union([z.string(), z.number()]).optional(),
  computeBudgetInstructions: z.array(JupiterInstruction),
  setupInstructions: z.array(JupiterInstruction),
  swapInstruction: JupiterInstruction,
  cleanupInstruction: JupiterInstruction.nullable().optional(),
  otherInstructions: z.array(JupiterInstruction).default([]),
  tipInstruction: JupiterInstruction.nullable().optional(),
  addressesByLookupTableAddress: z.record(B58, z.array(B58)).nullable(),
  blockhashWithMetadata: z.object({
    blockhash: z.array(z.number().int().min(0).max(255)).length(32),
    lastValidBlockHeight: z.number().int().nonnegative(),
  }),
});
export type JupiterBuildResponse = z.infer<typeof JupiterBuildResponse>;

export type JupiterBuildParams = {
  inputMint: string;
  outputMint: string;
  amount: bigint;
  taker: string;
  slippageBps: number;
  /** Byte budget for Jupiter's part of the tx, leaving room for our CU limit and Memo. */
  maxBytes?: number;
};

export class JupiterError extends Error {
  override name = "JupiterError";
  constructor(
    message: string,
    readonly status: number | null,
    /** Message safe to show users: one of a fixed set, never Jupiter's raw text (`jupiterUserMessage`). */
    readonly userMessage: string,
  ) {
    super(message);
  }
}

export type SolPrice = {
  usdPrice: number;
  /** Solana block at which Jupiter computed the price (Price API v3 `blockId`); null if absent. */
  blockId: number | null;
};

export type JupiterClient = {
  build(p: JupiterBuildParams): Promise<JupiterBuildResponse>;
  /** USD price of SOL (wSOL mint) with Jupiter's recency marker. */
  solPrice(): Promise<SolPrice>;
};

/** Map Jupiter's HTTP error to a fixed user message (security review m7: never echo upstream text). */
export function jupiterUserMessage(status: number, error: string | null): string {
  if (status === 429) return "jupiter is rate limiting us. try again in a few seconds.";
  if (status === 400 && error !== null) {
    if (/no route|could not find any route|route not found/i.test(error))
      return "jupiter found no route for this token right now.";
    if (/not tradable|not tradeable|tradable/i.test(error)) return "this token is not tradable on jupiter.";
    if (/amount|too small|minimum/i.test(error)) return "the capped amount is too small for jupiter to route.";
  }
  return "jupiter could not build this swap.";
}

const PriceResponse = z.record(
  z.string(),
  z.object({ usdPrice: z.number().positive().finite(), blockId: z.number().int().nonnegative().optional() }).loose(),
);
const ErrorBody = z.object({ error: z.string().max(300) });

export function createJupiterClient(opts: {
  apiKey: string;
  fetchFn?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}): JupiterClient {
  const f = opts.fetchFn ?? fetch;
  const base = opts.baseUrl ?? JUPITER_BASE_URL;
  const timeoutMs = opts.timeoutMs ?? 8_000;

  async function get(path: string, query: Record<string, string>): Promise<unknown> {
    const url = `${base}${path}?${new URLSearchParams(query).toString()}`;
    let res: Response;
    try {
      res = await f(url, { headers: { "x-api-key": opts.apiKey }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new JupiterError(
        `${path}: request failed (${e instanceof Error ? e.name : "unknown"})`,
        null,
        "jupiter is unreachable. try again shortly.",
      );
    }
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const jup = ErrorBody.safeParse(body);
      const userMessage = jupiterUserMessage(res.status, jup.success ? jup.data.error : null);
      throw new JupiterError(`${path}: HTTP ${res.status}`, res.status, userMessage);
    }
    return body;
  }

  return {
    async build(p) {
      const query: Record<string, string> = {
        inputMint: p.inputMint,
        outputMint: p.outputMint,
        amount: p.amount.toString(),
        taker: p.taker,
        slippageBps: String(p.slippageBps),
      };
      if (p.maxBytes !== undefined) query.maxBytes = String(p.maxBytes);
      const parsed = JupiterBuildResponse.safeParse(await get("/swap/v2/build", query));
      if (!parsed.success)
        throw new JupiterError(
          "/swap/v2/build: unexpected response shape",
          200,
          "jupiter returned an unexpected response.",
        );
      return parsed.data;
    },
    async solPrice() {
      const parsed = PriceResponse.safeParse(await get("/price/v3", { ids: WSOL_MINT_ADDRESS }));
      const row = parsed.success ? parsed.data[WSOL_MINT_ADDRESS] : undefined;
      if (row === undefined) throw new JupiterError("/price/v3: no SOL price", 200, "the SOL price is unavailable.");
      return { usdPrice: row.usdPrice, blockId: row.blockId ?? null };
    },
  };
}
