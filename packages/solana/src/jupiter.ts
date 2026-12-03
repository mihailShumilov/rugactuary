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
    /** Message safe to show users (Jupiter's own 400 text, e.g. "No routes found"). */
    readonly userMessage: string,
  ) {
    super(message);
  }
}

export type JupiterClient = {
  build(p: JupiterBuildParams): Promise<JupiterBuildResponse>;
  /** USD price of SOL (wSOL mint). */
  solPriceUsd(): Promise<number>;
};

const PriceResponse = z.record(z.string(), z.object({ usdPrice: z.number().positive() }).loose());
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
        "Jupiter is unreachable",
      );
    }
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const jup = ErrorBody.safeParse(body);
      const userMessage =
        res.status === 400 && jup.success
          ? `Jupiter: ${jup.data.error}`
          : res.status === 429
            ? "Jupiter is rate limiting us, try again in a few seconds"
            : "Jupiter could not build this swap";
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
          "Jupiter returned an unexpected response",
        );
      return parsed.data;
    },
    async solPriceUsd() {
      const parsed = PriceResponse.safeParse(await get("/price/v3", { ids: WSOL_MINT_ADDRESS }));
      const px = parsed.success ? parsed.data[WSOL_MINT_ADDRESS]?.usdPrice : undefined;
      if (px === undefined) throw new JupiterError("/price/v3: no SOL price", 200, "SOL price is unavailable");
      return px;
    },
  };
}
