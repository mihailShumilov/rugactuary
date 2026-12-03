/**
 * POST /api/buy/build (BUILD_SPEC §10.2, §12): the in-app capped buy. Same pipeline as the Blink POST.
 * Body: BuyBuildRequest (strict). Response: BuyBuildResponse with the UNSIGNED base64 v0 transaction and a summary
 * the UI shows before asking the wallet to sign. Errors: `{ error: { code, message } }`. Same-origin only (no CORS).
 */
import { BuyBuildRequest, BuyBuildResponse } from "@rug-actuary/core";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { BUY_RATE_LIMIT } from "./actions";
import {
  allowedByLimiter,
  type BuyBindings,
  type BuyDeps,
  BuyFailure,
  clientIp,
  defaultDeps,
  parseAccount,
  parseMint,
  prepareCappedBuy,
} from "./buy-service";
import { BodyTooLarge, readBodyCapped } from "./guards";

type Env = { Bindings: BuyBindings };

const MAX_BODY_BYTES = 4 * 1024;

function fail(c: Context<Env>, status: ContentfulStatusCode, code: string, message: string) {
  c.header("cache-control", "no-store");
  return c.json({ error: { code, message } }, status);
}

export function buyRoutes(deps: BuyDeps = defaultDeps) {
  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof BuyFailure) return fail(c, err.status, err.code, err.message);
    console.error(JSON.stringify({ level: "error", event: "buy.error", error: err.name }));
    return fail(c, 500, "internal", "internal error.");
  });

  app.post("/api/buy/build", async (c) => {
    if (!(await allowedByLimiter(c.env, c.env.BUY_LIMITER, `buy:${clientIp((n) => c.req.header(n))}`))) {
      c.header("retry-after", String(BUY_RATE_LIMIT.periodS));
      return fail(
        c,
        429,
        "rate_limited",
        `too many requests: ${BUY_RATE_LIMIT.limit} per ${BUY_RATE_LIMIT.periodS} s.`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(await readBodyCapped(c.req.raw, MAX_BODY_BYTES)));
    } catch (e) {
      if (e instanceof BodyTooLarge) return fail(c, 413, "too_large", "body too large.");
      return fail(c, 400, "bad_request", "body must be json.");
    }
    const parsed = BuyBuildRequest.safeParse(raw);
    if (!parsed.success) return fail(c, 400, "bad_request", `invalid request: ${z.prettifyError(parsed.error)}`);

    const req = parsed.data;
    const out = await prepareCappedBuy(c.env, deps, {
      mint: parseMint(req.mint),
      account: parseAccount(req.account),
      limits: { maxLossUsd: req.max_loss_usd, avgLossUsd: req.avg_loss_usd ?? null },
      clientIp: clientIp((n) => c.req.header(n)),
      ...(req.amount_usd === undefined ? {} : { amountUsd: req.amount_usd }),
    });
    const body = BuyBuildResponse.parse({
      transaction: out.transaction,
      message: out.message,
      summary: {
        mint: req.mint,
        fee_payer: req.account,
        max_loss_usd: out.decision.maxLossUsd,
        avg_loss_usd: out.decision.avgLossUsd,
        binding: out.decision.binding,
        s_star_usd: out.decision.sStar,
        amount_usd: out.amountUsd,
        in_lamports: out.lamports.toString(),
        sol_price_usd: out.solPriceUsd,
        expected_out: out.build.outAmount,
        min_out: out.build.otherAmountThreshold,
        slippage_bps: out.build.slippageBps,
        p_death: out.decision.p,
        el_usd: out.decision.el,
        tail_usd: out.decision.tail,
        memo: out.memo,
        compute_unit_limit: out.computeUnitLimit,
        simulated_units: out.simulatedUnits === null ? null : Number(out.simulatedUnits),
        last_valid_block_height: out.lastValidBlockHeight.toString(),
      },
    });
    c.header("cache-control", "no-store");
    return c.json(body);
  });

  return app;
}
