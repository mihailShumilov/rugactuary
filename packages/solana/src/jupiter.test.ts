import { describe, expect, it, vi } from "vitest";
import { createJupiterClient, JupiterError, jupiterUserMessage, WSOL_MINT_ADDRESS } from "./jupiter";
import { mockJupiterBuild, testAddress } from "./testing";

const KEY = "test-key-not-real";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("jupiter client", () => {
  it("calls /swap/v2/build with the documented params and x-api-key", async () => {
    const taker = testAddress(1);
    const mint = testAddress(2);
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      json(await mockJupiterBuild({ taker, mint, lamports: 5n })),
    );
    const c = createJupiterClient({ apiKey: KEY, fetchFn: fetchFn as unknown as typeof fetch });
    const b = await c.build({ inputMint: WSOL_MINT_ADDRESS, outputMint: mint, amount: 5n, taker, slippageBps: 300 });
    expect(b.inAmount).toBe("5");
    const url = new URL(String(fetchFn.mock.calls[0]?.[0]));
    expect(url.origin + url.pathname).toBe("https://api.jup.ag/swap/v2/build");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      inputMint: WSOL_MINT_ADDRESS,
      outputMint: mint,
      amount: "5",
      taker,
      slippageBps: "300",
    });
    expect(((fetchFn.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>)["x-api-key"]).toBe(KEY);
  });

  it("maps Jupiter 400 to a user message and never echoes the key", async () => {
    const c = createJupiterClient({
      apiKey: KEY,
      fetchFn: (async () => json({ error: "No routes found" }, 400)) as unknown as typeof fetch,
    });
    const err = await c
      .build({
        inputMint: WSOL_MINT_ADDRESS,
        outputMint: testAddress(2),
        amount: 1n,
        taker: testAddress(1),
        slippageBps: 300,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JupiterError);
    expect((err as JupiterError).userMessage).toBe("jupiter found no route for this token right now.");
    expect(JSON.stringify({ m: (err as Error).message, u: (err as JupiterError).userMessage })).not.toContain(KEY);
  });

  it("m7: never echoes Jupiter's error text, only a fixed message", () => {
    expect(jupiterUserMessage(400, "<script>alert(1)</script> visit evil.example")).toBe(
      "jupiter could not build this swap.",
    );
    expect(jupiterUserMessage(400, "Token not tradable")).toBe("this token is not tradable on jupiter.");
    expect(jupiterUserMessage(429, null)).toMatch(/rate limiting/);
    expect(jupiterUserMessage(500, "internal detail")).toBe("jupiter could not build this swap.");
  });

  it("reads the SOL price from /price/v3", async () => {
    const c = createJupiterClient({
      apiKey: KEY,
      fetchFn: (async () =>
        json({ [WSOL_MINT_ADDRESS]: { usdPrice: 151.5, blockId: 1, decimals: 9 } })) as unknown as typeof fetch,
    });
    expect(await c.solPrice()).toEqual({ usdPrice: 151.5, blockId: 1 });
  });
});
