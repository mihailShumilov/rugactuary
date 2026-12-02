import { DECISION_OFFSETS_H } from "@rug-actuary/core";
import { z } from "zod";

export const PoolJob = z.object({
  pool: z.string().min(32).max(44),
  offset_h: z.union(DECISION_OFFSETS_H.map((h) => z.literal(h))),
  mode: z.enum(["forward", "backfill"]),
});
export type PoolJob = z.infer<typeof PoolJob>;

/** Per-pool job processing (BUILD_SPEC §6.6 A.3). Stub: validates and acks. */
export async function handlePoolJobs(batch: MessageBatch<unknown>, _env: Env): Promise<void> {
  for (const msg of batch.messages) {
    const parsed = PoolJob.safeParse(msg.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ level: "error", event: "pool_job.invalid", id: msg.id }));
      msg.ack(); // invalid messages never become valid; do not retry
      continue;
    }
    console.log(
      JSON.stringify({ level: "info", event: "pool_job.stub", pool: parsed.data.pool, mode: parsed.data.mode }),
    );
    msg.ack();
  }
}
