import { type BuyQuote, usdToLamports } from "@rug-actuary/core";
import {
  ActionGetResponse,
  ActionPostResponse,
  type BuyRpc,
  type JupiterClient,
  MEMO_PROGRAM_ADDRESS,
  parseBuyMemo,
} from "@rug-actuary/solana";
import { mockJupiterBuild, mockSolanaRpc, simulationResult, testAddress } from "@rug-actuary/solana/testing";
import {
  decompileTransactionMessage,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { actionsRoutes } from "./actions";
import { app } from "./app";
import { buyRoutes } from "./buy";
import type { BuyBindings, BuyDeps } from "./buy-service";
import { RPC_MAX_BODY_BYTES, rpcProxyRoutes } from "./rpc-proxy";

const MINT = testAddress(77);
const ACCOUNT = testAddress(42);
// Fixture token pack demo mints (fixtures/web/token-pack.json): a trained model, the M0 base-rate model, an
// out-of-scope pool and a pool without a committed forecast.
const DEMO = {
  trained: "D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs",
  baserate: "J4apmk1DXYE2YY631fW1T1mD4We5wPPsAb625kvwaTtD",
  outOfScope: "6ntwLhJZgz4DEASGDw3T2DzjdJFths6G7MWP1vEDQUte",
  late: "D3wGFjf4mk1uYzDorkLqzgGu9JsG5kv554bjgqApensW",
} as const;
const SOL_PX = 150;
const LIVE: BuyBindings = { MODE: "live", PUBLIC_BASE_URL: "https://ra.example" };
const FIX: BuyBindings = { MODE: "fixtures" };

const trained = (over: Partial<NonNullable<BuyQuote["prediction"]>> = {}): BuyQuote => ({
  mint: MINT,
  symbol: "TEST",
  pool: testAddress(3),
  scope: { in: true, reason: null },
  prediction: {
    h: 72,
    p: 0.4,
    lgd: 0.85,
    lgdP90: 0.97,
    survivorLoss: 0.1,
    t0: 1_765_000_000,
    batchId: "c-20261203-1200",
    modelHash: null,
    ...over,
  },
  market: { reserveT0Usd: 150_000, fee: 0.0025, feeAssumed: false },
  sizingBlock: null,
  synthetic: false,
});

function liveDeps(quote: BuyQuote, simErr: unknown = null) {
  const build = vi.fn<JupiterClient["build"]>(async (p) =>
    mockJupiterBuild({ taker: p.taker, mint: p.outputMint, lamports: p.amount }),
  );
  const { rpc, calls } = mockSolanaRpc({ simulateTransaction: () => simulationResult(150_000, simErr) });
  const deps: BuyDeps = {
    quotes: () => ({ quote: async () => quote }),
    jupiter: () => ({ build, solPriceUsd: async () => SOL_PX }),
    rpc: () => rpc as unknown as BuyRpc,
    now: () => 1_765_000_600,
  };
  return { deps, build, calls };
}

function mount(deps: BuyDeps) {
  const h = new Hono<{ Bindings: BuyBindings }>();
  h.route("/", actionsRoutes(deps));
  h.route("/", buyRoutes(deps));
  return h;
}

const post = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

function expectActionHeaders(res: Response) {
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  expect(res.headers.get("access-control-allow-methods")).toBe("GET,POST,PUT,OPTIONS");
  expect(res.headers.get("x-action-version")).toBe("2.4");
  expect(res.headers.get("x-blockchain-ids")).toBe("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
}

function decodeTx(b64: string) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  return { tx, compiled };
}

describe("actions.json and preflight", () => {
  it("maps /t/* to the size action with CORS *", async () => {
    const res = await app.request("/actions.json", {}, FIX);
    expect(res.status).toBe(200);
    expectActionHeaders(res);
    expect(await res.json()).toEqual({
      rules: [
        { pathPattern: "/t/*", apiPath: "/api/actions/size/*" },
        { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" },
      ],
    });
  });

  it("answers OPTIONS with the Actions CORS headers", async () => {
    const res = await app.request(`/api/actions/size/${MINT}`, { method: "OPTIONS" }, FIX);
    expect(res.status).toBe(204);
    expectActionHeaders(res);
    expect(res.headers.get("access-control-allow-headers")).toContain("Content-Type");
  });
});

describe("GET /api/actions/size/:mint", () => {
  it("fixtures: spec-valid metadata with P, S*, EL, Tail, estimate label and budget buttons", async () => {
    const res = await app.request(`/api/actions/size/${DEMO.trained}`, {}, FIX);
    expect(res.status).toBe(200);
    expectActionHeaders(res);
    expect(res.headers.get("x-rug-actuary-mode")).toBe("fixtures");
    const body = ActionGetResponse.parse(await res.json());
    expect(body.icon).toBe("http://localhost/blink-icon.png");
    expect(body.title).toBe("Rug Actuary · D1Lw…ouYs (fixtures)");
    expect(body.description).toMatch(/P\(dead at hour 72\) \d+%/);
    expect(body.description).toContain("expected loss");
    expect(body.description).toContain("if it dies");
    expect(body.description).toContain("Rug Actuary estimate, not financial advice");
    expect(body.description).toContain("Synthetic fixture data");
    expect(body.disabled).toBeUndefined();
    const actions = body.links?.actions ?? [];
    expect(actions.length).toBeGreaterThanOrEqual(2);
    expect(actions.every((a) => a.type === "transaction")).toBe(true);
    const param = actions.at(-1);
    expect(param?.href).toBe(`http://localhost/api/actions/size/${DEMO.trained}?budget={budget}`);
    expect(param?.parameters?.[0]).toMatchObject({ name: "budget", required: true, min: 1, max: 1000 });
    for (const a of actions.slice(0, -1)) expect(a.label).toMatch(/^\$\d+ risk · ape \$[\d,.]+ \(capped\)$/);
  });

  it("disables the action for an out-of-scope (major) token", async () => {
    const res = await app.request(`/api/actions/size/${DEMO.outOfScope}`, {}, FIX);
    const body = ActionGetResponse.parse(await res.json());
    expect(body.disabled).toBe(true);
    expect(body.error?.message).toMatch(/^Outside model scope/);
    expect(body.links).toBeUndefined();
  });

  it("disables the action when the model has no LGD_p90 (M0): sizing unavailable, no buy offered", async () => {
    const { deps } = liveDeps(trained({ lgdP90: null }));
    const res = await mount(deps).request(`/api/actions/size/${MINT}`, {}, LIVE);
    const body = ActionGetResponse.parse(await res.json());
    expect(body.disabled).toBe(true);
    expect(body.error?.message).toContain("Sizing available with the first trained model");
    expect(body.links).toBeUndefined();
    expect(body.icon).toBe("https://ra.example/blink-icon.png");
    expect(body.description).toContain("Data provided by CoinGecko. On-chain data provided by GeckoTerminal.");
  });

  it("disables the action at p ≥ 0.95", async () => {
    const { deps } = liveDeps(trained({ p: 0.96 }));
    const body = ActionGetResponse.parse(
      await (await mount(deps).request(`/api/actions/size/${MINT}`, {}, LIVE)).json(),
    );
    expect(body.disabled).toBe(true);
    expect(body.description).toContain("P(dead at hour 72) 96%");
  });

  it("rejects an invalid mint and unknown query params with ActionError + CORS", async () => {
    const bad = await app.request("/api/actions/size/not-a-mint", {}, FIX);
    expect(bad.status).toBe(400);
    expectActionHeaders(bad);
    expect(await bad.json()).toEqual({ message: expect.stringContaining("mint") });
    const q = await app.request(`/api/actions/size/${MINT}?x=1`, {}, FIX);
    expect(q.status).toBe(400);
  });
});

describe("POST /api/actions/size/:mint", () => {
  it("fixtures: clear error, no transaction", async () => {
    const res = await app.request(`/api/actions/size/${DEMO.trained}?budget=25`, post({ account: ACCOUNT }), FIX);
    expect(res.status).toBe(422);
    expectActionHeaders(res);
    expect(((await res.json()) as { message: string }).message).toMatch(/^fixtures: no transaction/);
  });

  it("live (mocked): UNSIGNED v0 tx, fee payer = account, memo with cap, lamports capped at S*", async () => {
    const quote = trained();
    const { deps, build, calls } = liveDeps(quote);
    const res = await mount(deps).request(`/api/actions/size/${MINT}?budget=25`, post({ account: ACCOUNT }), LIVE);
    expect(res.status).toBe(200);
    expectActionHeaders(res);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = ActionPostResponse.parse(await res.json());
    expect(body.message).toMatch(/^Capped at \$[\d,.]+ for a \$25 risk budget\. Expected loss .* if it dies ≈/);

    const { tx, compiled } = decodeTx(body.transaction);
    expect(compiled.version).toBe(0);
    expect(compiled.staticAccounts[0]).toBe(ACCOUNT); // fee payer
    expect(Object.keys(tx.signatures)).toEqual([ACCOUNT]);
    expect(tx.signatures[ACCOUNT as keyof typeof tx.signatures]).toBeNull(); // unsigned
    const reqBuild = build.mock.calls[0]?.[0];
    const memoIx = decompileTransactionMessage(compiled, {
      addressesByLookupTableAddress: Object.fromEntries(
        Object.entries(
          mockJupiterBuild({ taker: ACCOUNT, mint: MINT, lamports: 1n }).addressesByLookupTableAddress ?? {},
        ),
      ) as never,
    }).instructions.at(-1);
    expect(memoIx?.programAddress).toBe(MEMO_PROGRAM_ADDRESS);
    const memo = parseBuyMemo(new TextDecoder().decode(new Uint8Array(memoIx?.data ?? [])));
    expect(memo).toMatchObject({ mint: MINT, p: 0.4, batchId: "c-20261203-1200" });
    // Cap: Jupiter was asked for exactly floor(S* / price) lamports, worth ≤ S*.
    expect(reqBuild?.amount).toBe(usdToLamports(memo?.capUsd ?? 0, SOL_PX));
    expect((Number(reqBuild?.amount) / 1e9) * SOL_PX).toBeLessThanOrEqual(memo?.capUsd ?? 0);
    expect(reqBuild?.slippageBps).toBe(300);
    expect(calls.map((c) => c.method)).toEqual(["simulateTransaction"]);
  });

  it("refuses when sizing is unavailable or too risky, without calling Jupiter", async () => {
    for (const q of [trained({ lgdP90: null }), trained({ p: 0.97 })]) {
      const { deps, build } = liveDeps(q);
      const res = await mount(deps).request(`/api/actions/size/${MINT}?budget=25`, post({ account: ACCOUNT }), LIVE);
      expect(res.status).toBe(422);
      expect(build).not.toHaveBeenCalled();
    }
  });

  it("validates account and budget", async () => {
    const { deps, build } = liveDeps(trained());
    const h = mount(deps);
    expect((await h.request(`/api/actions/size/${MINT}?budget=25`, post({ account: "nope" }), LIVE)).status).toBe(400);
    expect((await h.request(`/api/actions/size/${MINT}`, post({ account: ACCOUNT }), LIVE)).status).toBe(400);
    expect((await h.request(`/api/actions/size/${MINT}?budget=5000`, post({ account: ACCOUNT }), LIVE)).status).toBe(
      400,
    );
    expect(build).not.toHaveBeenCalled();
  });

  it("explains a failed simulation and returns no transaction", async () => {
    const { deps } = liveDeps(trained(), { InstructionError: [3, "InsufficientFundsForRent"] });
    const res = await mount(deps).request(`/api/actions/size/${MINT}?budget=25`, post({ account: ACCOUNT }), LIVE);
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.message).toMatch(/Not enough SOL/);
    expect(body.transaction).toBeUndefined();
  });

  it("rate limits per IP", async () => {
    const { deps } = liveDeps(trained());
    const limiter = { limit: vi.fn(async () => ({ success: false })) };
    const res = await mount(deps).request(
      `/api/actions/size/${MINT}?budget=25`,
      post({ account: ACCOUNT }, { "cf-connecting-ip": "203.0.113.9" }),
      { ...LIVE, BUY_LIMITER: limiter },
    );
    expect(res.status).toBe(429);
    expect(limiter.limit).toHaveBeenCalledWith({ key: "buy:203.0.113.9" });
  });
});

describe("POST /api/buy/build", () => {
  it("returns the unsigned tx and a summary capped at S*", async () => {
    const { deps } = liveDeps(trained());
    const res = await mount(deps).request(
      "/api/buy/build",
      post({ mint: MINT, account: ACCOUNT, budget_usd: 25 }),
      LIVE,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { transaction: string; summary: Record<string, unknown> };
    const s = body.summary;
    expect(s.fee_payer).toBe(ACCOUNT);
    expect(s.amount_usd).toBe(s.s_star_usd);
    expect((Number(s.in_lamports) / 1e9) * SOL_PX).toBeLessThanOrEqual(s.s_star_usd as number);
    expect(s.memo).toMatch(/^RA1\|buy\|/);
    expect(s.compute_unit_limit).toBe(180_000);
    expect(decodeTx(body.transaction).compiled.staticAccounts[0]).toBe(ACCOUNT);
  });

  it("refuses an amount above S* and never calls Jupiter", async () => {
    const { deps, build } = liveDeps(trained());
    const res = await mount(deps).request(
      "/api/buy/build",
      post({ mint: MINT, account: ACCOUNT, budget_usd: 25, amount_usd: 24_000 }),
      LIVE,
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "above_cap" } });
    expect(build).not.toHaveBeenCalled();
  });

  it("rejects unknown fields (strict) and fixtures returns no transaction", async () => {
    const { deps } = liveDeps(trained());
    const strict = await mount(deps).request(
      "/api/buy/build",
      post({ mint: MINT, account: ACCOUNT, budget_usd: 25, x: 1 }),
      LIVE,
    );
    expect(strict.status).toBe(400);
    const fx = await app.request("/api/buy/build", post({ mint: DEMO.trained, account: ACCOUNT, budget_usd: 25 }), FIX);
    expect(fx.status).toBe(422);
    expect(await fx.json()).toMatchObject({ error: { code: "fixtures_no_transaction" } });
  });
});

describe("POST /api/rpc", () => {
  const SECRET_URL = "https://rpc.example/?api-key=SECRET-KEY-123";
  const env = (over: Partial<BuyBindings> = {}): BuyBindings => ({ ...LIVE, HELIUS_RPC_URL: SECRET_URL, ...over });
  const rpcReq = (method: string, params: unknown[] = []) => ({ jsonrpc: "2.0", id: 1, method, params });
  function proxy() {
    const upstream = vi.fn(
      async (_u: string | URL | Request, _i?: RequestInit) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: 5 } }), { status: 200 }),
    );
    const h = new Hono<{ Bindings: BuyBindings }>();
    h.route("/", rpcProxyRoutes(upstream as unknown as typeof fetch));
    return { h, upstream };
  }

  it("forwards an allowlisted method to the secret URL and passes the result through", async () => {
    const { h, upstream } = proxy();
    const res = await h.request("/api/rpc", post(rpcReq("getBalance", [ACCOUNT])), env());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { value: 5 } });
    expect(String(upstream.mock.calls[0]?.[0])).toBe(SECRET_URL);
  });

  it("rejects methods outside the allowlist without forwarding", async () => {
    const { h, upstream } = proxy();
    for (const m of ["getProgramAccounts", "requestAirdrop", "getTokenLargestAccounts", "getPriorityFeeEstimate"]) {
      const res = await h.request("/api/rpc", post(rpcReq(m)), env());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: -32601, message: "Method not allowed" } });
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects batches, oversize bodies, bad JSON, cross-origin and GET", async () => {
    const { h, upstream } = proxy();
    expect((await h.request("/api/rpc", post([rpcReq("getBalance")]), env())).status).toBe(400);
    const big = JSON.stringify(rpcReq("sendTransaction", ["A".repeat(RPC_MAX_BODY_BYTES)]));
    expect((await h.request("/api/rpc", { method: "POST", body: big }, env())).status).toBe(413);
    expect((await h.request("/api/rpc", { method: "POST", body: "{" }, env())).status).toBe(400);
    expect(
      (await h.request("/api/rpc", post(rpcReq("getBalance"), { origin: "https://evil.example" }), env())).status,
    ).toBe(403);
    expect(
      (await h.request("/api/rpc", post(rpcReq("getBalance"), { origin: "https://ra.example" }), env())).status,
    ).toBe(200);
    expect((await h.request("/api/rpc", {}, env())).status).toBe(405);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("rate limits per IP", async () => {
    const { h, upstream } = proxy();
    const limiter = { limit: vi.fn(async () => ({ success: false })) };
    const res = await h.request(
      "/api/rpc",
      post(rpcReq("getBalance"), { "cf-connecting-ip": "198.51.100.7" }),
      env({ RPC_LIMITER: limiter }),
    );
    expect(res.status).toBe(429);
    expect(limiter.limit).toHaveBeenCalledWith({ key: "rpc:198.51.100.7" });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("never echoes the upstream URL or key on upstream errors", async () => {
    const h = new Hono<{ Bindings: BuyBindings }>();
    h.route(
      "/",
      rpcProxyRoutes((async () => {
        throw new Error(`connect failed ${SECRET_URL}`);
      }) as unknown as typeof fetch),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await h.request("/api/rpc", post(rpcReq("getBalance")), env());
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain("SECRET");
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
    log.mockRestore();
  });

  it("is offline in fixtures mode", async () => {
    const res = await app.request("/api/rpc", post(rpcReq("getBalance")), FIX);
    expect(res.status).toBe(503);
  });
});

describe("one S* for page, Blink and buy cap (fixtures token pack)", () => {
  it("Blink button S* equals /api/token/:mint/size S* for each budget", async () => {
    const blink = ActionGetResponse.parse(
      await (await app.request(`/api/actions/size/${DEMO.trained}`, {}, FIX)).json(),
    );
    const buttons = (blink.links?.actions ?? []).slice(0, -1);
    expect(buttons).toHaveLength(3);
    for (const [i, budget] of [10, 25, 50].entries()) {
      const size = (await (await app.request(`/api/token/${DEMO.trained}/size?budget=${budget}`, {}, FIX)).json()) as {
        available: boolean;
        s_star: number;
      };
      expect(size.available).toBe(true);
      const shown = `$${size.s_star.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      expect(buttons[i]?.label).toBe(`$${budget} risk · ape ${shown} (capped)`);
    }
  });

  it("the M0 base-rate token: Blink disabled with the page's reason, buy refused", async () => {
    const blink = ActionGetResponse.parse(
      await (await app.request(`/api/actions/size/${DEMO.baserate}`, {}, FIX)).json(),
    );
    expect(blink.disabled).toBe(true);
    expect(blink.error?.message).toContain("Sizing available with the first trained model");
    const size = (await (await app.request(`/api/token/${DEMO.baserate}/size?budget=50`, {}, FIX)).json()) as {
      available: boolean;
    };
    expect(size.available).toBe(false);
    const res = await app.request(
      "/api/buy/build",
      post({ mint: DEMO.baserate, account: ACCOUNT, budget_usd: 25 }),
      FIX,
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "sizing_unavailable" } });
  });

  it("a token without a committed forecast is disabled", async () => {
    const blink = ActionGetResponse.parse(await (await app.request(`/api/actions/size/${DEMO.late}`, {}, FIX)).json());
    expect(blink.disabled).toBe(true);
    expect(blink.error?.message).toMatch(/No committed Rug Actuary estimate/);
  });
});
