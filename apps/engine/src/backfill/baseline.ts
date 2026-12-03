/**
 * Megafilter-loss baseline (ADR 001 §3 follow-up, ADR 007): the pools megafilter listed on 2026-12-02 15:43Z with
 * creation times in [09:40Z, 13:40Z), per DEX. A `baseline_diff` probe re-lists those creation hours and counts
 * the baseline pools megafilter no longer returns. The file is frozen (never edited); bundled at build time.
 */
import { z } from "zod";
import data from "../../../../docs/decisions/data/001-recent-window-pools.json";
import { HOUR } from "./params";

const Row = z.tuple([z.string().min(32).max(44), z.iso.datetime(), z.number(), z.string()]);
const Baseline = z.object({
  captured_at: z.iso.datetime(),
  pumpswap: z.array(Row),
  "meteora-damm-v2": z.array(Row),
});

const parsed = Baseline.parse(data);
const toS = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** Creation window the baseline covers: [from, to). */
export const BASELINE_WINDOW = { from: toS("2026-12-02T09:40:00Z"), to: toS("2026-12-02T13:40:00Z") } as const;
export const BASELINE_CAPTURED_AT = toS(parsed.captured_at);

const byDex: Record<string, Array<{ pool: string; created: number }>> = {
  pumpswap: parsed.pumpswap.map((r) => ({ pool: r[0], created: toS(r[1]) })),
  "meteora-damm-v2": parsed["meteora-damm-v2"].map((r) => ({ pool: r[0], created: toS(r[1]) })),
};

/** Creation-hour slice starts that overlap the baseline window. */
export function baselineHours(): number[] {
  const out: number[] = [];
  for (let t = Math.floor(BASELINE_WINDOW.from / HOUR) * HOUR; t < BASELINE_WINDOW.to; t += HOUR) out.push(t);
  return out;
}

/** Baseline pools of a DEX created inside the slice hour (and inside the baseline window). */
export function baselinePools(dex: string, sliceStart: number): string[] {
  const lo = Math.max(sliceStart, BASELINE_WINDOW.from);
  const hi = Math.min(sliceStart + HOUR, BASELINE_WINDOW.to);
  return (byDex[dex] ?? []).filter((r) => r.created >= lo && r.created < hi).map((r) => r.pool);
}
