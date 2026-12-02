import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";

export const BackfillParams = z.object({
  from: z.number().int().positive(), // unix seconds, pool creation range start
  to: z.number().int().positive(),
  dexes: z.array(z.string().min(1)).min(1),
  sliceHours: z.number().int().positive().default(6),
});
export type BackfillParams = z.infer<typeof BackfillParams>;

/** Durable historical backfill (BUILD_SPEC §6.6 C). Stub: plans slices only. */
export class BackfillWorkflow extends WorkflowEntrypoint<Env, BackfillParams> {
  override async run(event: WorkflowEvent<BackfillParams>, step: WorkflowStep) {
    const params = BackfillParams.parse(event.payload);
    const slices = await step.do("plan slices", async () => {
      const keys: string[] = [];
      for (let t = params.from; t < params.to; t += params.sliceHours * 3600) keys.push(`${t}-${params.sliceHours}h`);
      return keys;
    });
    // M3: per slice → megafilterPools → insert pools → enqueue PoolJob { mode: "backfill" }.
    return { slices: slices.length };
  }
}
