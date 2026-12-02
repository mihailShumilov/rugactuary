/**
 * Helius `getPriorityFeeEstimate` (https://www.helius.dev/docs/api-reference/priority-fee/getpriorityfeeestimate).
 * Result is micro-lamports per CU. The RPC URL carries the API key: never log it.
 */
import { z } from "zod";

export type PriorityLevel = "Min" | "Low" | "Medium" | "High" | "VeryHigh" | "UnsafeMax";

const Response = z.object({
  result: z.object({ priorityFeeEstimate: z.number().nonnegative() }).optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

export class PriorityFeeUnavailable extends Error {
  override name = "PriorityFeeUnavailable";
}

export async function fetchHeliusPriorityFee(args: {
  rpcUrl: string;
  accountKeys: readonly string[];
  level?: PriorityLevel;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<number> {
  const f = args.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await f(args.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "ra-fee",
        method: "getPriorityFeeEstimate",
        params: [{ accountKeys: args.accountKeys, options: { priorityLevel: args.level ?? "Medium" } }],
      }),
      signal: AbortSignal.timeout(args.timeoutMs ?? 5_000),
    });
  } catch (e) {
    throw new PriorityFeeUnavailable(`request failed: ${e instanceof Error ? e.name : "unknown"}`);
  }
  if (!res.ok) throw new PriorityFeeUnavailable(`HTTP ${res.status}`);
  const parsed = Response.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new PriorityFeeUnavailable("unexpected response shape");
  if (parsed.data.error) throw new PriorityFeeUnavailable(`RPC error ${parsed.data.error.code}`);
  if (!parsed.data.result) throw new PriorityFeeUnavailable("missing result");
  return parsed.data.result.priorityFeeEstimate;
}
