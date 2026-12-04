/**
 * A minimal Solana Actions client (spec v2.4, solana-developers/solana-actions `packages/actions-spec`), used by the
 * first-party Blink preview at /blink/:mint. It behaves like any third-party Blink client: it reads only the public
 * Action endpoints (GET metadata, POST { account }) and never calls app internals.
 *
 * The schemas here are the CLIENT side: lenient (unknown keys are dropped, optional fields stay optional) so a newer
 * server response still parses. The server's own strict output schemas live in @rug-actuary/solana (actions-spec.ts).
 * Pure and framework-free; `fetchFn` is injectable for tests.
 */
import { z } from "zod";

export const LINKED_ACTION_TYPES = ["transaction", "message", "post", "external-link"] as const;
export const PARAMETER_TYPES = [
  "text",
  "email",
  "url",
  "number",
  "date",
  "datetime-local",
  "textarea",
  "select",
  "radio",
  "checkbox",
] as const;

export const ActionErrorBody = z.object({ message: z.string().min(1) });

const ParameterOption = z.object({ label: z.string(), value: z.string(), selected: z.boolean().optional() });

export const ActionParameter = z.object({
  type: z.enum(PARAMETER_TYPES).optional(),
  name: z.string().min(1),
  label: z.string().optional(),
  required: z.boolean().optional(),
  pattern: z.string().optional(),
  patternDescription: z.string().optional(),
  min: z.union([z.number(), z.string()]).optional(),
  max: z.union([z.number(), z.string()]).optional(),
  options: z.array(ParameterOption).optional(),
});
export type ActionParameter = z.infer<typeof ActionParameter>;

/** `type` is required since spec 2.4; older servers omitted it and meant a transaction. */
export const LinkedAction = z.object({
  type: z.enum(LINKED_ACTION_TYPES).default("transaction"),
  href: z.string().min(1),
  label: z.string().min(1),
  parameters: z.array(ActionParameter).optional(),
});
export type LinkedAction = z.infer<typeof LinkedAction>;

export const ActionGetResponse = z.object({
  type: z.literal("action").optional(),
  icon: z.url({ protocol: /^https?$/ }),
  title: z.string().min(1),
  description: z.string().min(1),
  label: z.string().min(1),
  disabled: z.boolean().optional(),
  links: z.object({ actions: z.array(LinkedAction) }).optional(),
  error: ActionErrorBody.optional(),
});
export type ActionGetResponse = z.infer<typeof ActionGetResponse>;

/** Transaction response. `links.next` (action chaining) is accepted but not followed by this client. */
export const ActionPostResponse = z.object({
  type: z.literal("transaction"),
  transaction: z.string().min(1),
  message: z.string().optional(),
  links: z.object({ next: z.unknown() }).optional(),
});
export type ActionPostResponse = z.infer<typeof ActionPostResponse>;

export class BlinkError extends Error {
  override name = "BlinkError";
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

/** The public Action GET/POST URL for a token (same origin as the page). */
export const actionUrlOf = (origin: string, mint: string) => `${origin}/api/actions/size/${mint}`;

/** `solana-action:<url>`; the URL is percent-encoded when it carries a query string (spec: Action URL scheme). */
export function solanaActionUri(actionUrl: string): string {
  return `solana-action:${actionUrl.includes("?") ? encodeURIComponent(actionUrl) : actionUrl}`;
}

/** Replace every `{name}` placeholder with the URL-encoded value (missing values become empty). */
export function fillHref(href: string, values: Readonly<Record<string, string>>): string {
  return href.replace(/\{([^{}]+)\}/g, (_, name: string) => encodeURIComponent(values[name] ?? ""));
}

/**
 * Resolve an href (absolute or relative to the Action URL) and require `allowedOrigin`. The page's CSP allows
 * connect-src 'self' only, so a link to another origin could not be fetched anyway; refuse it with a clear message.
 */
export function resolveHref(href: string, actionUrl: string, allowedOrigin: string): URL {
  let url: URL;
  try {
    url = new URL(href, actionUrl);
  } catch {
    throw new BlinkError("the action link is not a valid url.");
  }
  if (url.origin !== allowedOrigin)
    throw new BlinkError(`this preview only follows actions served by ${allowedOrigin}; the link points elsewhere.`);
  // Same path as the Action itself (only the query may differ): a `..` in an href or a filled-in value cannot
  // steer the POST to another endpoint on this origin (security review, 4 Dec).
  if (url.pathname !== new URL(actionUrl).pathname)
    throw new BlinkError("this preview only posts to the action it was opened with; the link points elsewhere.");
  return url;
}

/** Same check for the icon: other origins are blocked by img-src 'self', so they are not rendered. */
export function sameOriginUrl(raw: string, origin: string): boolean {
  try {
    return new URL(raw).origin === origin;
  } catch {
    return false;
  }
}

/** Parameter types this preview can render as a form control. */
export const isRenderableParameter = (p: ActionParameter) => p.type !== "checkbox";

/** Validate one user value against its parameter. Returns a message, or null when the value is fine. */
export function validateParameter(p: ActionParameter, raw: string): string | null {
  const value = raw.trim();
  const name = p.label ?? p.name;
  if (value === "") return p.required ? `${name}: required.` : null;
  if (p.type === "number") {
    const n = Number(value);
    if (!Number.isFinite(n)) return `${name}: enter a number.`;
    if (typeof p.min === "number" && n < p.min) return `${name}: at least ${p.min}.`;
    if (typeof p.max === "number" && n > p.max) return `${name}: at most ${p.max}.`;
  }
  if ((p.type === "select" || p.type === "radio") && !(p.options ?? []).some((o) => o.value === value))
    return `${name}: pick one of the options.`;
  // Server-supplied pattern: bounded length (no pathological regex); the server validates the value again anyway.
  if (p.pattern !== undefined && p.pattern.length <= 200) {
    let re: RegExp;
    try {
      re = new RegExp(`^(?:${p.pattern})$`);
    } catch {
      return null; // a malformed pattern from the server is not the user's fault; the server validates again
    }
    if (!re.test(value)) return `${name}: ${p.patternDescription ?? "does not match the expected format."}`;
  }
  return null;
}

/** All parameter errors for an action, keyed by parameter name. Empty object = ready to post. */
export function validateParameters(
  params: ReadonlyArray<ActionParameter>,
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of params) {
    const err = validateParameter(p, values[p.name] ?? "");
    if (err) out[p.name] = err;
  }
  return out;
}

/**
 * The buttons a client shows: `links.actions`, or, when there are none, one transaction button with the root
 * `label` that posts to the Action URL itself (spec: "If no links.actions are provided, the client renders a single
 * button using the root label").
 */
export function buttonsOf(meta: ActionGetResponse, actionUrl: string): LinkedAction[] {
  const linked = meta.links?.actions ?? [];
  return linked.length > 0 ? linked : [{ type: "transaction", href: actionUrl, label: meta.label }];
}

async function errorOf(res: Response, what: string): Promise<BlinkError> {
  const body: unknown = await res.json().catch(() => null);
  const parsed = ActionErrorBody.safeParse(body);
  return new BlinkError(parsed.success ? parsed.data.message : `${what} failed (${res.status}).`, res.status);
}

const ACCEPT_HEADERS = {
  accept: "application/json",
  "x-accept-action-version": "2.4",
  "x-accept-blockchain-ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
} as const;

/** GET the Action metadata. An ActionError body on 4xx/5xx becomes a BlinkError with its message. */
export async function fetchActionGet(actionUrl: string, fetchFn: typeof fetch = fetch): Promise<ActionGetResponse> {
  const res = await fetchFn(actionUrl, { headers: ACCEPT_HEADERS });
  if (!res.ok) throw await errorOf(res, "loading the action");
  const parsed = ActionGetResponse.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new BlinkError("the action returned metadata that does not follow the Actions spec.");
  return parsed.data;
}

/** POST { account } to a resolved href. Returns the unsigned transaction and the server's message. */
export async function postAction(
  url: URL,
  account: string,
  fetchFn: typeof fetch = fetch,
): Promise<ActionPostResponse> {
  const res = await fetchFn(url.toString(), {
    method: "POST",
    headers: { ...ACCEPT_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ account }),
  });
  if (!res.ok) throw await errorOf(res, "the action");
  const parsed = ActionPostResponse.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new BlinkError("the action returned a response that does not follow the Actions spec.");
  return parsed.data;
}
