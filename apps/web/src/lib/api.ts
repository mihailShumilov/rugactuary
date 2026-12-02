import { z } from "zod";

export const Health = z.object({ ok: z.boolean(), mode: z.enum(["live", "replay", "fixtures"]) });
export type Health = z.infer<typeof Health>;

export async function fetchHealth(): Promise<Health> {
  const res = await fetch("/api/health");
  if (!res.ok) throw new Error(`Health check failed (${res.status})`);
  return Health.parse(await res.json());
}
