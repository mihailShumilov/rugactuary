/**
 * Solana Actions spec types as Zod (solana-developers/solana-actions `packages/actions-spec`, spec 2.4).
 * Implemented directly; `@solana/actions` is not a dependency (BUILD_SPEC §2).
 */
import { z } from "zod";

export const ACTIONS_SPEC_VERSION = "2.4";
/** CAIP-2 chain id for Solana mainnet (X-Blockchain-Ids). */
export const SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

/** Headers for every Actions response (GET, POST, OPTIONS, errors) and actions.json. */
export const ACTIONS_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "Access-Control-Expose-Headers": "X-Action-Version, X-Blockchain-Ids",
  "X-Action-Version": ACTIONS_SPEC_VERSION,
  "X-Blockchain-Ids": SOLANA_MAINNET_CAIP2,
};

export const ActionError = z.strictObject({ message: z.string().min(1) });
export type ActionError = z.infer<typeof ActionError>;

export const ActionParameter = z.strictObject({
  type: z.enum(["text", "email", "url", "number", "date", "datetime-local", "textarea"]).optional(),
  name: z.string().min(1),
  label: z.string().optional(),
  required: z.boolean().optional(),
  pattern: z.string().optional(),
  patternDescription: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});

export const LinkedAction = z.strictObject({
  type: z.enum(["transaction", "message", "post", "external-link"]),
  href: z.string().min(1),
  label: z.string().min(1),
  parameters: z.array(ActionParameter).optional(),
});

export const ActionGetResponse = z.strictObject({
  type: z.literal("action").optional(),
  icon: z.url(),
  title: z.string().min(1),
  description: z.string().min(1),
  label: z.string().min(1),
  disabled: z.boolean().optional(),
  links: z.strictObject({ actions: z.array(LinkedAction) }).optional(),
  error: ActionError.optional(),
});
export type ActionGetResponse = z.infer<typeof ActionGetResponse>;

export const ActionPostRequest = z.object({
  type: z.enum(["transaction", "message", "post", "external-link"]).optional(),
  account: z.string(),
  data: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
});

export const ActionPostResponse = z.strictObject({
  type: z.literal("transaction"),
  transaction: z.string().min(1),
  message: z.string().optional(),
});
export type ActionPostResponse = z.infer<typeof ActionPostResponse>;

export const ActionsJson = z.strictObject({
  rules: z.array(z.strictObject({ pathPattern: z.string(), apiPath: z.string() })),
});
