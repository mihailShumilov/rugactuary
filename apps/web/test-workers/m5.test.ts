// Runs inside workerd (vitest-pool-workers): Actions spec shape, RPC allowlist, and the full capped-buy assembly
// with Kit + mocked Jupiter/RPC in the Workers runtime.

import { exports } from "cloudflare:workers";
import { ActionGetResponse, ActionPostResponse, lookupTablesOf } from "@rug-actuary/solana";
import {
  mintAccountData,
  mockBuyChain,
  mockJupiterBuild,
  mockSolanaRpc,
  testAddress,
} from "@rug-actuary/solana/testing";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { actionsRoutes } from "../worker/actions";
import type { BuyBindings, ServerBuyRpc } from "../worker/buy-service";
import { allowAll, fakeD1 } from "../worker/test-helpers";

// The fixture token pack's trained demo mint (fixtures/web/token-pack.json).
const MINT = "D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs";
// vitest-pool-workers resolves the "browser" build of @solana/assertions, which requires globalThis.isSecureContext
// before WebCrypto use (PDA derivation). The production Worker bundle uses its "workerd" build (no such check), and a
// Worker is a secure context, so mark it here instead of skipping the assembly test.
(globalThis as { isSecureContext?: boolean }).isSecureContext ??= true;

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
      headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [] }),
    });
    expect(res.status).toBe(403);
  });

  it("assembles a capped, unsigned buy with Kit inside workerd", async () => {
    const account = testAddress(42);
    const h = new Hono<{ Bindings: BuyBindings }>();
    const sample = await mockJupiterBuild({ taker: account, mint: MINT, lamports: 1n });
    const chain = await mockBuyChain({
      taker: account,
      mint: MINT,
      lamports: 1n,
      tables: lookupTablesOf(sample),
      // The token's mint (6 decimals), read by the live drift check (ADR 008).
      accounts: {
        [MINT]: {
          lamports: 1_461_600n,
          owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          data: mintAccountData(6),
        },
      },
    });
    const { rpc } = mockSolanaRpc({
      ...chain,
      getEpochInfo: () => ({
        absoluteSlot: 380_000_000,
        blockHeight: 360_000_000,
        epoch: 1,
        slotIndex: 1,
        slotsInEpoch: 432_000,
        transactionCount: null,
      }),
    });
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
            market: { reserveT0Usd: 100_000, priceT0Usd: 0.01, fee: 0.0025, feeAssumed: false },
            sizingBlock: null,
            synthetic: false,
            asOf: 2,
          }),
        }),
        jupiter: () => ({
          build: async (p) => mockJupiterBuild({ taker: p.taker, mint: p.outputMint, lamports: p.amount }),
          solPrice: async () => ({ usdPrice: 150, blockId: 380_000_000 }),
        }),
        rpc: () => rpc as unknown as ServerBuyRpc,
        referencePrice: async () => ({ usd: 150, observedAt: 1 }),
        now: () => 2,
      }),
    );
    const res = await h.request(
      `/api/actions/size/${MINT}?budget=10`,
      { method: "POST", body: JSON.stringify({ account }) },
      { MODE: "live", DB: fakeD1(), BUY_LIMITER: allowAll() },
    );
    expect(res.status).toBe(200);
    expect(ActionPostResponse.safeParse(await res.json()).success).toBe(true);
  });
});
