import type { OutcomeRecord } from "@rug-actuary/core";

export type Settlement = "YES" | "NO" | "VOID";

/** The feed's settlement rule (MARKET_SETTLEMENT): died true → YES, died false → NO, unresolvable → VOID. */
export function settle(o: Pick<OutcomeRecord, "status" | "died">): Settlement {
  if (o.status === "unresolvable" || o.died === null) return "VOID";
  return o.died ? "YES" : "NO";
}
