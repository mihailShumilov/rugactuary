/**
 * Solana Actions / Blink (BUILD_SPEC §10.1, Actions spec 2.4):
 *   GET  /actions.json                      rules mapping /t/* to /api/actions/size/*
 *   OPTIONS /actions.json, /api/actions/*   CORS preflight
 *   GET  /api/actions/size/:mint            metadata: P, S*, EL, Tail, max-loss buttons; disabled + error if no cap
 *   POST /api/actions/size/:mint?budget=T[&avg_loss=B]
 *                                           { account } → UNSIGNED v0 capped buy { type:"transaction", ... }
 * `budget` is T, "max I can lose if it dies" (ADR 005 rev. 2; the name is kept so old Blink links still work).
 * `avg_loss` is the optional B (EL ≤ B); empty or absent = not set.
 * Every response (errors included) carries the Actions CORS headers, X-Action-Version and X-Blockchain-Ids.
 * Errors are `ActionError` `{ message }` with 4xx/5xx.
 */
import {
  BLINK_BUDGETS_USD,
  BUY_BUDGET_MAX_USD,
  BUY_BUDGET_MIN_USD,
  BudgetUsd,
  type BuyDecision,
  type BuyLimits,
  blinkButtonLabel,
  buySummary,
  decideBuy,
  ESTIMATE_LABEL,
  formatPDeath,
  headLabel,
  NOT_ADVICE,
  NOT_VALIDATED_NOTE,
  shortAddress,
} from "@rug-actuary/core";
import {
  ACTIONS_CORS_HEADERS,
  type ActionGetResponse,
  ActionGetResponse as ActionGetResponseSchema,
  ActionPostRequest,
  ActionPostResponse,
  ActionsJson,
} from "@rug-actuary/solana";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  allowedByLimiter,
  type BuyBindings,
  type BuyDeps,
  BuyFailure,
  baseUrlOf,
  clientIp,
  defaultDeps,
  parseAccount,
  parseMint,
  prepareCappedBuy,
} from "./buy-service";
import { BodyTooLarge, readBodyCapped } from "./guards";

type Env = { Bindings: BuyBindings };
type C = Context<Env>;

/** Rate limit for tx building, shared with /api/buy/build; must match `ratelimits` in wrangler.jsonc. */
export const BUY_RATE_LIMIT = { limit: 10, periodS: 60 } as const;
/** Square per-token share card (Blink clients crop the icon to 1:1). */
export const blinkIconPath = (mint: string) => `/og/t/${mint}.square.png`;
const ATTRIBUTION = "Data provided by CoinGecko. On-chain data provided by GeckoTerminal.";

function withActionHeaders(c: C) {
  for (const [k, v] of Object.entries(ACTIONS_CORS_HEADERS)) c.header(k, v);
}

function actionError(c: C, status: ContentfulStatusCode, message: string) {
  withActionHeaders(c);
  c.header("cache-control", "no-store");
  return c.json({ message }, status);
}

/**
 * Blink clients may append their own query keys: only `budget` (T) and `avg_loss` (B) are read, anything else is
 * ignored (m8). An empty or unfilled `avg_loss` (the optional Blink field left blank) means B is not set.
 */
const LimitsQuery = z.object({
  budget: BudgetUsd,
  avg_loss: z.preprocess((v) => (v === "" || v === "{avg_loss}" ? undefined : v), BudgetUsd.optional()),
});
const limitsOf = (q: z.infer<typeof LimitsQuery>): BuyLimits => ({
  maxLossUsd: q.budget,
  avgLossUsd: q.avg_loss ?? null,
});
/** Blink POST body cap (m1): `{ "account": "<base58>" }` is < 100 bytes. */
export const BLINK_POST_MAX_BYTES = 4 * 1024;

function headline(d: BuyDecision): string | null {
  if (d.ok) return `${buySummary(d)}.`;
  return d.p === null || d.h === null ? null : `${headLabel(d.h)} ${formatPDeath(d.p)}.`;
}

/** GET metadata from a quote. Pure given the decisions; exported for tests. */
export function blinkMetadata(a: {
  base: string;
  mint: string;
  symbol: string | null;
  synthetic: boolean;
  decisions: ReadonlyArray<{ budget: number; decision: BuyDecision }>;
}): ActionGetResponse {
  const href = (q: string) => `${a.base}/api/actions/size/${a.mint}?budget=${q}`;
  const ref = a.decisions.find((x) => x.budget === 50) ?? a.decisions.at(-1);
  const refDecision = ref?.decision;
  const lines = [
    refDecision ? headline(refDecision) : null,
    `${ESTIMATE_LABEL}, ${NOT_ADVICE}.`,
    refDecision?.h === 168 ? `7-day head: ${NOT_VALIDATED_NOTE.toLowerCase()}.` : null,
    a.synthetic ? "synthetic fixture data (offline demo)." : ATTRIBUTION,
  ].filter((x): x is string => x !== null);
  // The ticker is deployer-set (a copycat can call itself USDC): the address always rides along.
  const who = a.symbol ? `$${a.symbol} · ${shortAddress(a.mint)}` : shortAddress(a.mint);
  const title = `Rug Actuary · ${who}${a.synthetic ? " (fixtures)" : ""}`;
  const meta: ActionGetResponse = {
    type: "action",
    icon: `${a.base}${blinkIconPath(a.mint)}`,
    title,
    description: lines.join(" "),
    label: "ape (capped)",
  };
  // A refusal that holds for every budget (no S* at all) disables the whole action.
  const blocking = refDecision && !refDecision.ok && refDecision.code !== "no_size" ? refDecision : null;
  if (blocking) return { ...meta, disabled: true, error: { message: blocking.message } };
  const buttons = a.decisions.flatMap(({ budget, decision }) =>
    decision.ok
      ? [
          {
            type: "transaction" as const,
            label: blinkButtonLabel(decision),
            href: href(String(budget)),
          },
        ]
      : [],
  );
  return {
    ...meta,
    links: {
      actions: [
        ...buttons,
        {
          type: "transaction",
          label: "ape (capped)",
          href: href("{budget}&avg_loss={avg_loss}"),
          parameters: [
            {
              type: "number",
              name: "budget",
              label: `max I can lose if it dies, usd (${BUY_BUDGET_MIN_USD}–${BUY_BUDGET_MAX_USD})`,
              required: true,
              min: BUY_BUDGET_MIN_USD,
              max: BUY_BUDGET_MAX_USD,
            },
            {
              type: "number",
              name: "avg_loss",
              label: "average loss I'm ok with, usd (optional)",
              required: false,
              min: BUY_BUDGET_MIN_USD,
              max: BUY_BUDGET_MAX_USD,
            },
          ],
        },
      ],
    },
  };
}

export function actionsRoutes(deps: BuyDeps = defaultDeps) {
  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof BuyFailure) return actionError(c, err.status, err.message);
    console.error(JSON.stringify({ level: "error", event: "actions.error", error: err.name }));
    return actionError(c, 500, "internal error.");
  });

  const preflight = (c: C) => {
    withActionHeaders(c);
    return c.body(null, 204);
  };
  app.options("/actions.json", preflight);
  app.options("/api/actions/*", preflight);

  app.get("/actions.json", (c) => {
    withActionHeaders(c);
    c.header("cache-control", "public, max-age=3600");
    return c.json(
      ActionsJson.parse({
        rules: [
          { pathPattern: "/t/*", apiPath: "/api/actions/size/*" },
          { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" },
        ],
      }),
    );
  });

  app.get("/api/actions/size/:mint", async (c) => {
    const mint = parseMint(c.req.param("mint"));
    const quote = await deps.quotes(c.env).quote(mint, deps.now());
    const decisions = BLINK_BUDGETS_USD.map((budget) => ({
      budget,
      decision: decideBuy(quote, { maxLossUsd: budget, avgLossUsd: null }),
    }));
    const body = ActionGetResponseSchema.parse(
      blinkMetadata({
        base: baseUrlOf(c.env, c.req.url),
        mint,
        symbol: quote.symbol,
        synthetic: quote.synthetic,
        decisions,
      }),
    );
    withActionHeaders(c);
    c.header("cache-control", "public, max-age=60");
    return c.json(body);
  });

  app.post("/api/actions/size/:mint", async (c) => {
    if (!(await allowedByLimiter(c.env, c.env.BUY_LIMITER, `buy:${clientIp((n) => c.req.header(n))}`))) {
      c.header("retry-after", String(BUY_RATE_LIMIT.periodS));
      return actionError(c, 429, `too many requests: ${BUY_RATE_LIMIT.limit} per ${BUY_RATE_LIMIT.periodS} s.`);
    }
    const mint = parseMint(c.req.param("mint"));
    const q = LimitsQuery.safeParse(c.req.query());
    if (!q.success)
      return actionError(
        c,
        400,
        `max loss (budget) and average loss (avg_loss) must be numbers from ${BUY_BUDGET_MIN_USD} to ${BUY_BUDGET_MAX_USD} (usd).`,
      );
    let raw: unknown = null;
    try {
      raw = JSON.parse(new TextDecoder().decode(await readBodyCapped(c.req.raw, BLINK_POST_MAX_BYTES)));
    } catch (e) {
      if (e instanceof BodyTooLarge) return actionError(c, 413, "body too large.");
    }
    const body = ActionPostRequest.safeParse(raw);
    if (!body.success) return actionError(c, 400, "body must be json { account }.");
    const account = parseAccount(body.data.account);
    const out = await prepareCappedBuy(c.env, deps, {
      mint,
      account,
      limits: limitsOf(q.data),
      clientIp: clientIp((n) => c.req.header(n)),
    });
    const res = ActionPostResponse.parse({ type: "transaction", transaction: out.transaction, message: out.message });
    withActionHeaders(c);
    c.header("cache-control", "no-store");
    return c.json(res);
  });

  return app;
}
