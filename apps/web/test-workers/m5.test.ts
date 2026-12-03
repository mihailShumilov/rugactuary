// Runs inside workerd (vitest-pool-workers): Actions spec shape, RPC allowlist, and the full capped-buy assembly
// with Kit + mocked Jupiter/RPC in the Workers runtime.

import { exports } from "cloudflare:workers";
import { ActionGetResponse, ActionPostResponse, type BuyRpc } from "@rug-actuary/solana";
import { mockJupiterBuild, mockSolanaRpc, simulationResult, testAddress } from "@rug-actuary/solana/testing";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { actionsRoutes } from "../worker/actions";
import type { BuyBindings } from "../worker/buy-service";

// The fixture token pack's trained demo mint (fixtures/web/token-pack.json).
const MINT = "D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs";
const worker = exports.default as { fetch(req: string | Request, init?: RequestInit): Promise<Response> };

describe("web Worker in workerd (fixtures)", () => {
  it("serves a spec-valid Blink GET with Actions headers", async () => {
    const res = await worker.fetch(`http://web/api/actions/size/${MINT}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-action-version")).toBe("2.4");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(ActionGetResponse.safeParse(await res.json()).success).toBe(true);
  });

  it("refuses the fixtures POST with an ActionError", async () => {
    const res = await worker.fetch(`http://web/api/actions/size/${MINT}?budget=25`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: testAddress(42) }),
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { message: string }).message).toMatch(/^fixtures: no transaction/);
  });

  it("rejects RPC methods outside the allowlist", async () => {
    const res = await worker.fetch("http://web/api/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [] }),
    });
    expect(res.status).toBe(403);
  });

  it("assembles a capped, unsigned buy with Kit inside workerd", async () => {
    const account = testAddress(42);
    const h = new Hono<{ Bindings: BuyBindings }>();
    const { rpc } = mockSolanaRpc({ simulateTransaction: () => simulationResult(100_000) });
    h.route(
      "/",
      actionsRoutes({
        quotes: () => ({
          quote: async () => ({
            mint: MINT,
            symbol: "T",
            pool: null,
            scope: { in: true, reason: null },
            prediction: {
              h: 72,
              p: 0.3,
              lgd: 0.85,
              lgdP90: 0.95,
              survivorLoss: 0.1,
              t0: 1,
              batchId: null,
              modelHash: null,
            },
            market: { reserveT0Usd: 100_000, fee: 0.0025, feeAssumed: false },
            sizingBlock: null,
            synthetic: false,
          }),
        }),
        jupiter: () => ({
          build: async (p) => mockJupiterBuild({ taker: p.taker, mint: p.outputMint, lamports: p.amount }),
          solPriceUsd: async () => 150,
        }),
        rpc: () => rpc as unknown as BuyRpc,
        now: () => 2,
      }),
    );
    const res = await h.request(
      `/api/actions/size/${MINT}?budget=10`,
      { method: "POST", body: JSON.stringify({ account }) },
      { MODE: "live" },
    );
    expect(res.status).toBe(200);
    expect(ActionPostResponse.safeParse(await res.json()).success).toBe(true);
  });
});
