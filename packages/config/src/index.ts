import { z } from "zod";

export const Mode = z.enum(["live", "replay", "fixtures"]);
export type Mode = z.infer<typeof Mode>;

const intString = (fallback: number) => z.coerce.number().int().positive().default(fallback);

/** Non-secret vars shared by both Workers (BUILD_SPEC §5.1). */
export const PublicEnv = z.object({
  MODE: Mode.default("live"),
  PUBLIC_BASE_URL: z.url().optional(),
  MODEL_HASH: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

/** Engine env: vars + secrets. Secrets are optional so `fixtures` mode runs without keys. */
export const EngineEnv = PublicEnv.extend({
  PROTOCOL_HASH: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  CG_RPM_LIMIT: intString(450),
  CG_CREDIT_HARD_CAP: intString(400_000),
  CG_DAILY_SOFT_CAP: intString(30_000),
  COINGECKO_API_KEY: z.string().min(1).optional(),
  HELIUS_RPC_URL: z.url().optional(),
  COMMITTER_SECRET_KEY: z.string().min(1).optional(),
  ADMIN_TOKEN: z.string().min(32).optional(),
});
export type EngineEnv = z.infer<typeof EngineEnv>;

export const WebEnv = PublicEnv.extend({
  HELIUS_RPC_URL: z.url().optional(),
  JUPITER_API_KEY: z.string().min(1).optional(),
  ADMIN_TOKEN: z.string().min(32).optional(),
});
export type WebEnv = z.infer<typeof WebEnv>;

/** Parse env without ever echoing secret values in the error. */
export function parseEnv<T extends z.ZodType>(schema: T, raw: Record<string, unknown>): z.infer<T> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const fields = result.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid environment: ${fields}`);
  }
  return result.data;
}
