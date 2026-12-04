import { type BuyQuote, decideBuy, MAX_ESTIMATE_AGE_S, usdToLamports } from "@rug-actuary/core";
import {
  ActionGetResponse,
  ActionPostResponse,
  assembleBuyTransaction,
  type JupiterClient,
  lookupTablesOf,
  MEMO_PROGRAM_ADDRESS,
  parseBuyMemo,
} from "@rug-actuary/solana";
import {
  mintAccountData,
  mockBuyChain,
  mockJupiterBuild,
  mockSolanaRpc,
  testAddress,
} from "@rug-actuary/solana/testing";
import {
  address,
  decompileTransactionMessage,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { actionsRoutes, BLINK_POST_MAX_BYTES } from "./actions";
import { app } from "./app";
import { buyRoutes } from "./buy";
import type { BuyBindings, BuyDeps, ServerBuyRpc } from "./buy-service";
import { RPC_MAX_BODY_BYTES, rpcProxyRoutes } from "./rpc-proxy";
import { allowAll, denyAll, fakeD1 } from "./test-helpers";
import { buyQuoteFor } from "./token";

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
const NOW = 1_765_000_600;
const SLOT = 380_000_000n;
const live = (over: Partial<BuyBindings> = {}): BuyBindings => ({
  MODE: "live",
  PUBLIC_BASE_URL: "https://rugactuary.com",
  DB: fakeD1(),
  BUY_LIMITER: allowAll(),
  RPC_LIMITER: allowAll(),
  IP_HASH_SECRET: "test-ip-hash-secret-0123456789abcdef",
  ...over,
});
const LIVE = live();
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
  market: { reserveT0Usd: 150_000, priceT0Usd: 0.01, fee: 0.0025, feeAssumed: false },
  sizingBlock: null,
  synthetic: false,
  asOf: NOW,
});

type LiveOpts = {
  simErr?: unknown;
  price?: { usdPrice: number; blockId: number | null };
  reference?: { usd: number; observedAt: number } | null;
  /** Drop the token's mint account (the drift check cannot read decimals). */
  noMint?: boolean;
};

async function liveDeps(quote: BuyQuote, o: LiveOpts = {}) {
  const build = vi.fn<JupiterClient["build"]>(async (p) =>
    mockJupiterBuild({ taker: p.taker, mint: p.outputMint, lamports: p.amount }),
  );
  const sample = await mockJupiterBuild({ taker: ACCOUNT, mint: MINT, lamports: 1n });
  const chain = await mockBuyChain({
    taker: ACCOUNT,
    mint: MINT,
    lamports: 1n,
    tables: lookupTablesOf(sample),
    units: 150_000,
    ...(o.simErr ? { simErr: o.simErr } : {}),
    // The token's mint (6 decimals) for the live drift check; owner = the Token program.
    ...(o.noMint
      ? {}
      : {
          accounts: {
            [MINT]: {
              lamports: 1_461_600n,
              owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
              data: mintAccountData(6),
            },
          },
        }),
  });
  const { rpc, calls } = mockSolanaRpc({
    ...chain,
    // Spend bound is checked against the requested lamports; the default mock spends ≈ rent + fee only.
    getEpochInfo: () => ({
      absoluteSlot: Number(SLOT),
      blockHeight: Number(SLOT) - 20_000_000,
      epoch: 1,
      slotIndex: 1,
      slotsInEpoch: 432_000,
      transactionCount: null,
    }),
  });
  const deps: BuyDeps = {
    quotes: () => ({ quote: async () => quote }),
    jupiter: () => ({ build, solPrice: async () => o.price ?? { usdPrice: SOL_PX, blockId: Number(SLOT) - 10 } }),
    rpc: () => rpc as unknown as ServerBuyRpc,
    referencePrice: async () =>
      o.reference === undefined ? { usd: SOL_PX * 1.01, observedAt: NOW - 600 } : o.reference,
    now: () => NOW,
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
  expect(res.headers.get("access-control-allow-methods")).toBe("GET,POST,OPTIONS");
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

  it("answers OPTIONS with the Actions CORS headers (no PUT)", async () => {
    const res = await app.request(`/api/actions/size/${MINT}`, { method: "OPTIONS" }, FIX);
    expect(res.status).toBe(204);
    expectActionHeaders(res);
    expect(res.headers.get("access-control-allow-headers")).toContain("Content-Type");
  });

  it("m4: the global /api limiter answers Blink clients with an ActionError and CORS headers", async () => {
    const res = await app.request(`/api/actions/size/${DEMO.trained}`, {}, { ...FIX, API_LIMITER: denyAll() });
    expect(res.status).toBe(429);
    expectActionHeaders(res);
    expect(await res.json()).toEqual({ message: expect.stringContaining("too many requests") });
  });
});

describe("GET /api/actions/size/:mint", () => {
  it("fixtures: spec-valid metadata with P, S*, EL, Tail, estimate label and max-loss buttons", async () => {
    const res = await app.request(`/api/actions/size/${DEMO.trained}`, {}, FIX);
    expect(res.status).toBe(200);
    expectActionHeaders(res);
    expect(res.headers.get("x-rug-actuary-mode")).toBe("fixtures");
    const body = ActionGetResponse.parse(await res.json());
    expect(body.icon).toBe("http://localhost/og/t/D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs.square.png");
    expect(body.title).toBe("Rug Actuary · D1Lw…ouYs (fixtures)");
    expect(body.description).toMatch(/P\(dead at hour 72\) \d+%/);
    expect(body.description).toContain("expected loss");
    expect(body.description).toContain("if it dies");
    expect(body.description).toContain("Rug Actuary estimate, not financial advice");
    expect(body.description).toContain("synthetic fixture data");
    expect(body.disabled).toBeUndefined();
    const actions = body.links?.actions ?? [];
    expect(actions.length).toBeGreaterThanOrEqual(2);
    expect(actions.every((a) => a.type === "transaction")).toBe(true);
    const param = actions.at(-1);
    expect(param?.href).toBe(`http://localhost/api/actions/size/${DEMO.trained}?budget={budget}&avg_loss={avg_loss}`);
    expect(param?.parameters?.[0]).toMatchObject({ name: "budget", required: true, min: 1, max: 1000 });
    expect(param?.parameters?.[0]?.label).toContain("max I can lose if it dies");
    expect(param?.parameters?.[1]).toMatchObject({ name: "avg_loss", required: false, min: 1, max: 1000 });
    for (const a of actions.slice(0, -1))
      expect(a.label).toMatch(/^\$\d+ max loss if it dies · ape \$[\d,.]+ \(capped\)$/);
  });

  it("uses PUBLIC_BASE_URL (rugactuary.com) for icon and hrefs", async () => {
    const { deps } = await liveDeps(trained());
    const body = ActionGetResponse.parse(
      await (await mount(deps).request(`/api/actions/size/${MINT}`, {}, LIVE)).json(),
    );
    expect(body.icon).toBe(`https://rugactuary.com/og/t/${MINT}.square.png`);
    expect(body.links?.actions[0]?.href).toMatch(/^https:\/\/rugactuary\.com\/api\/actions\/size\//);
  });

  it("disables the action for an out-of-scope token", async () => {
    const res = await app.request(`/api/actions/size/${DEMO.outOfScope}`, {}, FIX);
    const body = ActionGetResponse.parse(await res.json());
    expect(body.disabled).toBe(true);
    expect(body.error?.message).toMatch(/^[a-z]/);
    expect(body.error?.message).toContain("so no capped buy");
    expect(body.links).toBeUndefined();
  });

  it("disables the action when the model has no LGD_p90 (M0): sizing unavailable, no buy offered", async () => {
    const { deps } = await liveDeps(trained({ lgdP90: null }));
    const res = await mount(deps).request(`/api/actions/size/${MINT}`, {}, LIVE);
    const body = ActionGetResponse.parse(await res.json());
    expect(body.disabled).toBe(true);
    expect(body.error?.message).toContain("sizing available with the first trained model");
    expect(body.links).toBeUndefined();
    expect(body.description).toContain("Data provided by CoinGecko. On-chain data provided by GeckoTerminal.");
  });

  it("disables the action at p ≥ 0.95 and when the estimate is older than 6 h", async () => {
    const { deps } = await liveDeps(trained({ p: 0.96 }));
    const body = ActionGetResponse.parse(
      await (await mount(deps).request(`/api/actions/size/${MINT}`, {}, LIVE)).json(),
    );
    expect(body.disabled).toBe(true);
    expect(body.description).toContain("P(dead at hour 72) 96%");

    // 6 h + 1 s after t0, well inside the 72 h horizon: reserve_t0 is too old to size a buy now (ADR 008).
    const stale = await liveDeps({ ...trained(), asOf: 1_765_000_000 + MAX_ESTIMATE_AGE_S + 1 });
    const s = ActionGetResponse.parse(
      await (await mount(stale.deps).request(`/api/actions/size/${MINT}`, {}, LIVE)).json(),
    );
    expect(s.disabled).toBe(true);
    expect(s.error?.message).toContain("is 6 h old (limit 6 h)");
    const fresh = await liveDeps({ ...trained(), asOf: 1_765_000_000 + MAX_ESTIMATE_AGE_S });
    const f = ActionGetResponse.parse(
      await (await mount(fresh.deps).request(`/api/actions/size/${MINT}`, {}, LIVE)).json(),
    );
    expect(f.disabled).toBeUndefined();
  });

  it("rejects an invalid mint with ActionError + CORS; ignores unknown query keys (m8)", async () => {
    const bad = await app.request("/api/actions/size/not-a-mint", {}, FIX);
    expect(bad.status).toBe(400);
    expectActionHeaders(bad);
    expect(await bad.json()).toEqual({ message: expect.stringContaining("mint") });
    const q = await app.request(`/api/actions/size/${DEMO.trained}?x=1&_brf=abc`, {}, FIX);
    expect(q.status).toBe(200);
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
    const { deps, build, calls } = await liveDeps(trained());
    const res = await mount(deps).request(
      `/api/actions/size/${MINT}?budget=25&utm=x`,
      post({ account: ACCOUNT }),
      LIVE,
    );
    expect(res.status).toBe(200);
    expectActionHeaders(res);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = ActionPostResponse.parse(await res.json());
    expect(body.message).toMatch(
      /^capped at \$[\d,.]+ for \$25 max loss if it dies\. expected loss .* in a bad death \(90th pct\) ≈/,
    );

    const { tx, compiled } = decodeTx(body.transaction);
    expect(compiled.version).toBe(0);
    expect(compiled.staticAccounts[0]).toBe(ACCOUNT);
    expect(Object.keys(tx.signatures)).toEqual([ACCOUNT]);
    expect(tx.signatures[ACCOUNT as keyof typeof tx.signatures]).toBeNull();
    const reqBuild = build.mock.calls[0]?.[0];
    const sample = await mockJupiterBuild({ taker: ACCOUNT, mint: MINT, lamports: 1n });
    const memoIx = decompileTransactionMessage(compiled, {
      addressesByLookupTableAddress: lookupTablesOf(sample),
    }).instructions.at(-1);
    expect(memoIx?.programAddress).toBe(MEMO_PROGRAM_ADDRESS);
    const memo = parseBuyMemo(new TextDecoder().decode(new Uint8Array(memoIx?.data ?? [])));
    expect(memo).toMatchObject({ mint: MINT, p: 0.4, batchId: "c-20261203-1200" });
    // n1: lamports use the higher of Jupiter (150) and the CoinGecko reference (151.5), so they are worth ≤ S* at both.
    expect(reqBuild?.amount).toBe(usdToLamports(memo?.capUsd ?? 0, SOL_PX * 1.01));
    expect((Number(reqBuild?.amount) / 1e9) * SOL_PX * 1.01).toBeLessThanOrEqual(memo?.capUsd ?? 0);
    expect(reqBuild?.slippageBps).toBe(300);
    expect(calls.map((c) => c.method).sort()).toEqual(
      [
        "getEpochInfo",
        "getMultipleAccounts", // token mint decimals (live drift check)
        "getMultipleAccounts",
        "getMultipleAccounts",
        "getMultipleAccounts",
        "simulateTransaction",
      ].sort(),
    );
  });

  it("refuses when sizing is unavailable or too risky, without calling Jupiter", async () => {
    for (const q of [trained({ lgdP90: null }), trained({ p: 0.97 })]) {
      const { deps, build } = await liveDeps(q);
      const res = await mount(deps).request(`/api/actions/size/${MINT}?budget=25`, post({ account: ACCOUNT }), LIVE);
      expect(res.status).toBe(422);
      expect(build).not.toHaveBeenCalled();
    }
  });

  it("validates account and budget; caps the body at 4 KB (m1)", async () => {
    const { deps, build } = await liveDeps(trained());
    const h = mount(deps);
    const u = `/api/actions/size/${MINT}?budget=25`;
    expect((await h.request(u, post({ account: "nope" }), LIVE)).status).toBe(400);
    expect((await h.request(`/api/actions/size/${MINT}`, post({ account: ACCOUNT }), LIVE)).status).toBe(400);
    expect((await h.request(`/api/actions/size/${MINT}?budget=5000`, post({ account: ACCOUNT }), LIVE)).status).toBe(
      400,
    );
    const big = await h.request(u, post({ account: ACCOUNT, pad: "x".repeat(BLINK_POST_MAX_BYTES) }), LIVE);
    expect(big.status).toBe(413);
    expectActionHeaders(big);
    expect(build).not.toHaveBeenCalled();
  });

  it("explains a failed simulation and returns no transaction", async () => {
    const { deps } = await liveDeps(trained(), { simErr: { InstructionError: [3, "InsufficientFundsForRent"] } });
    const res = await mount(deps).request(`/api/actions/size/${MINT}?budget=25`, post({ account: ACCOUNT }), LIVE);
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.message).toMatch(/not enough SOL/);
    expect(body.transaction).toBeUndefined();
  });

  it("rate limits per IP and fails closed without a limiter or when it errors (m3)", async () => {
    const { deps, build } = await liveDeps(trained());
    const limiter = { limit: vi.fn(async () => ({ success: false })) };
    const u = `/api/actions/size/${MINT}?budget=25`;
    const res = await mount(deps).request(
      u,
      post({ account: ACCOUNT }, { "cf-connecting-ip": "203.0.113.9" }),
      live({ BUY_LIMITER: limiter }),
    );
    expect(res.status).toBe(429);
    expect(limiter.limit).toHaveBeenCalledWith({ key: "buy:203.0.113.9" });
    const { BUY_LIMITER: _omit, ...noLimiter } = live();
    expect((await mount(deps).request(u, post({ account: ACCOUNT }), noLimiter)).status).toBe(429);
    const broken = { limit: async () => Promise.reject(new Error("down")) };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await mount(deps).request(u, post({ account: ACCOUNT }), live({ BUY_LIMITER: broken }))).status).toBe(429);
    err.mockRestore();
    expect(build).not.toHaveBeenCalled();
  });
});

describe("M3: SOL price checks before any build", () => {
  const run = async (o: LiveOpts) => {
    const { deps, build } = await liveDeps(trained(), o);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await mount(deps).request(
      "/api/buy/build",
      post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25 }),
      LIVE,
    );
    err.mockRestore();
    return { res, build };
  };

  it("refuses a price outside 20–2000, a stale blockId, a >3% gap to CoinGecko, or no reference", async () => {
    for (const o of [
      { price: { usdPrice: 15, blockId: Number(SLOT) } },
      { price: { usdPrice: 2_500, blockId: Number(SLOT) } },
      { price: { usdPrice: SOL_PX, blockId: Number(SLOT) - 50_000 } },
      { reference: { usd: SOL_PX * 1.05, observedAt: NOW - 60 } },
      { reference: { usd: SOL_PX, observedAt: NOW - 7_200 } },
      { reference: null },
    ] satisfies LiveOpts[]) {
      const { res, build } = await run(o);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: { code: "price_check" } });
      expect(build).not.toHaveBeenCalled();
    }
  });

  it("accepts a blockId that matches the block height rather than the slot", async () => {
    const { res } = await run({ price: { usdPrice: SOL_PX, blockId: Number(SLOT) - 20_000_000 - 5 } });
    expect(res.status).toBe(200);
  });
});

describe("POST /api/buy/build", () => {
  it("returns the unsigned tx and a summary capped at S*", async () => {
    const { deps } = await liveDeps(trained());
    const res = await mount(deps).request(
      "/api/buy/build",
      post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25 }),
      LIVE,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { transaction: string; summary: Record<string, unknown> };
    const s = body.summary;
    expect(s.fee_payer).toBe(ACCOUNT);
    expect(s).toMatchObject({ max_loss_usd: 25, avg_loss_usd: null, binding: "tail" });
    expect(s.tail_usd as number).toBeLessThanOrEqual(25);
    expect(s.amount_usd).toBe(s.s_star_usd);
    expect((Number(s.in_lamports) / 1e9) * SOL_PX).toBeLessThanOrEqual(s.s_star_usd as number);
    expect(s.memo).toMatch(/^RA1\|buy\|/);
    expect(s.compute_unit_limit).toBe(180_000);
    expect(decodeTx(body.transaction).compiled.staticAccounts[0]).toBe(ACCOUNT);
  });

  it("market_moved: refuses when the live route prices the token at ≤ 50% of price_t0 (ADR 008)", async () => {
    // Mock route: ≈ $25 in for 123.456789 tokens (6 decimals) → live ≈ $0.20. price_t0 $0.41 → ratio ≈ 0.49.
    const q = (priceT0Usd: number): BuyQuote => {
      const t = trained();
      return { ...t, market: { ...(t.market as NonNullable<BuyQuote["market"]>), priceT0Usd } };
    };
    const body = post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25 });
    const moved = await liveDeps(q(0.41));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await mount(moved.deps).request("/api/buy/build", body, LIVE);
    warn.mockRestore();
    expect(res.status).toBe(422);
    const err = (await res.json()) as { error: { code: string; message: string } };
    expect(err.error.code).toBe("market_moved");
    expect(err.error.message).toMatch(/^the live price is 4\d% of the price at the Rug Actuary estimate's t0/);
    // Same route, price_t0 $0.30 → ratio ≈ 0.67: built.
    const ok = await liveDeps(q(0.3));
    expect((await mount(ok.deps).request("/api/buy/build", body, LIVE)).status).toBe(200);
    // No readable mint → fail closed.
    const noMint = await liveDeps(trained(), { noMint: true });
    const r = await mount(noMint.deps).request("/api/buy/build", body, LIVE);
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ error: { code: "market_unverified" } });
  });

  it("refuses an amount above S* and never calls Jupiter", async () => {
    const { deps, build } = await liveDeps(trained());
    const res = await mount(deps).request(
      "/api/buy/build",
      post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25, amount_usd: 24_000 }),
      LIVE,
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "above_cap" } });
    expect(build).not.toHaveBeenCalled();
  });

  it("stops at the global daily build cap (kill switch) and fails closed without D1", async () => {
    const { deps, build } = await liveDeps(trained());
    const db = fakeD1();
    db.counts.set(`${new Date(NOW * 1000).toISOString().slice(0, 10)}|build`, 2_000);
    const body = post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25 });
    const capped = await mount(deps).request("/api/buy/build", body, live({ DB: db }));
    expect(capped.status).toBe(503);
    expect(await capped.json()).toMatchObject({ error: { code: "daily_cap" } });
    const { DB: _omit, ...noDb } = live();
    expect((await mount(deps).request("/api/buy/build", body, noDb)).status).toBe(503);
    expect(build).not.toHaveBeenCalled();
  });

  it("n2: counts a build only after it passed simulation; per-client daily sub-cap (hashed IP)", async () => {
    const day = new Date(NOW * 1000).toISOString().slice(0, 10);
    const body = post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25 }, { "cf-connecting-ip": "203.0.113.7" });
    const db = fakeD1();
    const failing = await liveDeps(trained(), { simErr: { InstructionError: [3, "InsufficientFundsForRent"] } });
    expect((await mount(failing.deps).request("/api/buy/build", body, live({ DB: db }))).status).toBe(422);
    expect(db.counts.get(`${day}|build`)).toBeUndefined();

    const ok = await liveDeps(trained());
    expect((await mount(ok.deps).request("/api/buy/build", body, live({ DB: db }))).status).toBe(200);
    expect(db.counts.get(`${day}|build`)).toBe(1);
    const ipKeys = [...db.counts.keys()].filter((k) => k.includes("build_ip:"));
    expect(ipKeys).toHaveLength(1);
    expect(ipKeys[0]).not.toContain("203.0.113.7");

    db.counts.set(ipKeys[0] ?? "", 50);
    const limited = await mount(ok.deps).request("/api/buy/build", body, live({ DB: db }));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: { code: "daily_cap_client" } });
    // Another client is unaffected.
    const other = post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25 }, { "cf-connecting-ip": "198.51.100.1" });
    expect((await mount(ok.deps).request("/api/buy/build", other, live({ DB: db }))).status).toBe(200);
  });

  it("p1: counts every attempt before the Jupiter call and stops at the global attempt cap", async () => {
    const day = new Date(NOW * 1000).toISOString().slice(0, 10);
    const body = post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25 });
    const db = fakeD1();
    const failing = await liveDeps(trained(), { simErr: { InstructionError: [3, "InsufficientFundsForRent"] } });
    expect((await mount(failing.deps).request("/api/buy/build", body, live({ DB: db }))).status).toBe(422);
    expect(db.counts.get(`${day}|build_attempt`)).toBe(1);
    expect(db.counts.get(`${day}|build`)).toBeUndefined();

    db.counts.set(`${day}|build_attempt`, 10_000);
    const { deps, build } = await liveDeps(trained());
    const capped = await mount(deps).request("/api/buy/build", body, live({ DB: db }));
    expect(capped.status).toBe(503);
    expect(await capped.json()).toMatchObject({ error: { code: "daily_cap" } });
    expect(build).not.toHaveBeenCalled();
  });

  it("p2: without IP_HASH_SECRET the per-client sub-cap is off, global caps still apply, no IP key is stored", async () => {
    const day = new Date(NOW * 1000).toISOString().slice(0, 10);
    const body = post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25 }, { "cf-connecting-ip": "203.0.113.7" });
    const db = fakeD1();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { IP_HASH_SECRET: _omit, ...noSecret } = live({ DB: db });
    const ok = await liveDeps(trained());
    expect((await mount(ok.deps).request("/api/buy/build", body, noSecret)).status).toBe(200);
    expect([...db.counts.keys()].some((k) => k.includes("build_ip:"))).toBe(false);
    expect(db.counts.get(`${day}|build`)).toBe(1);
    expect(warn.mock.calls.flat().join(" ")).toContain("buy.ip_subcap_disabled");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("203.0.113.7");
    db.counts.set(`${day}|build`, 2_000);
    expect((await mount(ok.deps).request("/api/buy/build", body, noSecret)).status).toBe(503);
    warn.mockRestore();
  });

  it("rejects unknown fields (strict) and fixtures returns no transaction", async () => {
    const { deps } = await liveDeps(trained());
    const strict = await mount(deps).request(
      "/api/buy/build",
      post({ mint: MINT, account: ACCOUNT, max_loss_usd: 25, x: 1 }),
      LIVE,
    );
    expect(strict.status).toBe(400);
    const fx = await app.request(
      "/api/buy/build",
      post({ mint: DEMO.trained, account: ACCOUNT, max_loss_usd: 25 }),
      FIX,
    );
    expect(fx.status).toBe(422);
    expect(await fx.json()).toMatchObject({ error: { code: "fixtures_no_transaction" } });
  });
});

describe("POST /api/rpc", () => {
  const SECRET_URL = "https://rpc.example/?api-key=SECRET-KEY-123";
  const env = (over: Partial<BuyBindings> = {}): BuyBindings => live({ HELIUS_RPC_URL: SECRET_URL, ...over });
  const rpcReq = (method: string, params: unknown[] = []) => ({ jsonrpc: "2.0", id: 1, method, params });
  const APP = { "sec-fetch-site": "same-origin" };
  const rpcPost = (body: unknown, headers: Record<string, string> = {}) => post(body, { ...APP, ...headers });
  const SIG = "5".repeat(87);

  async function wireWithMemo(memo: string) {
    const build = await mockJupiterBuild({ taker: ACCOUNT, mint: MINT, lamports: 1_000n });
    return assembleBuyTransaction({
      build,
      taker: address(ACCOUNT),
      memo,
      computeUnitLimit: 200_000,
      lookupTables: lookupTablesOf(build),
    }).wire;
  }
  const BUY_MEMO = `RA1|buy|${MINT}|p=0.4000|cap=10.00|b=none`;

  function proxy() {
    const upstream = vi.fn(
      async (_u: string | URL | Request, _i?: RequestInit) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: 5 } }), { status: 200 }),
    );
    const h = new Hono<{ Bindings: BuyBindings }>();
    h.route(
      "/",
      rpcProxyRoutes(upstream as unknown as typeof fetch, () => NOW),
    );
    return { h, upstream };
  }

  it("forwards our capped-buy tx and status polls to the secret URL", async () => {
    const { h, upstream } = proxy();
    const wire = await wireWithMemo(BUY_MEMO);
    const sim = await h.request(
      "/api/rpc",
      rpcPost(rpcReq("simulateTransaction", [wire, { encoding: "base64", sigVerify: false, commitment: "confirmed" }])),
      env(),
    );
    expect(sim.status).toBe(200);
    expect(await sim.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { value: 5 } });
    expect(String(upstream.mock.calls[0]?.[0])).toBe(SECRET_URL);
    const send = await h.request(
      "/api/rpc",
      rpcPost(
        rpcReq("sendTransaction", [wire, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 }]),
      ),
      env(),
    );
    expect(send.status).toBe(200);
    const st = await h.request("/api/rpc", rpcPost(rpcReq("getSignatureStatuses", [[SIG]])), env());
    expect(st.status).toBe(200);
    // The app's header works where the browser does not send Sec-Fetch-Site.
    const hdr = await h.request(
      "/api/rpc",
      post(rpcReq("getSignatureStatuses", [[SIG]]), { "x-ra-client": "web" }),
      env(),
    );
    expect(hdr.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  it("M1: rejects methods outside the trimmed allowlist without forwarding", async () => {
    const { h, upstream } = proxy();
    for (const m of [
      "getBalance",
      "getAccountInfo",
      "getMultipleAccounts",
      "getLatestBlockhash",
      "getProgramAccounts",
    ]) {
      const res = await h.request("/api/rpc", rpcPost(rpcReq(m, [ACCOUNT])), env());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: -32601, message: "method not allowed" } });
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("M1: per-method params: foreign tx, oversize tx, bad config, > 4 signatures", async () => {
    const { h, upstream } = proxy();
    const foreign = await wireWithMemo("hello");
    const cfg = { encoding: "base64" };
    expect((await h.request("/api/rpc", rpcPost(rpcReq("sendTransaction", [foreign, cfg])), env())).status).toBe(403);
    const ours = await wireWithMemo(BUY_MEMO);
    const tooBig = getBase64Encoder().encode(ours).length;
    expect(tooBig).toBeLessThanOrEqual(1232);
    const oversize = Buffer.alloc(1300, 1).toString("base64");
    expect((await h.request("/api/rpc", rpcPost(rpcReq("sendTransaction", [oversize, cfg])), env())).status).toBe(400);
    expect(
      (await h.request("/api/rpc", rpcPost(rpcReq("simulateTransaction", [ours, { encoding: "base58" }])), env()))
        .status,
    ).toBe(400);
    expect(
      (
        await h.request(
          "/api/rpc",
          rpcPost(rpcReq("simulateTransaction", [ours, { ...cfg, accounts: { addresses: [ACCOUNT] } }])),
          env(),
        )
      ).status,
    ).toBe(400);
    expect(
      (await h.request("/api/rpc", rpcPost(rpcReq("sendTransaction", [ours, { ...cfg, skipPreflight: true }])), env()))
        .status,
    ).toBe(400);
    expect(
      (await h.request("/api/rpc", rpcPost(rpcReq("getSignatureStatuses", [[SIG, SIG, SIG, SIG, SIG]])), env())).status,
    ).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("M1: requires Sec-Fetch-Site same-origin or the app header; rejects cross-origin", async () => {
    const { h, upstream } = proxy();
    const req = rpcReq("getSignatureStatuses", [[SIG]]);
    expect((await h.request("/api/rpc", post(req), env())).status).toBe(403);
    expect((await h.request("/api/rpc", post(req, { "sec-fetch-site": "cross-site" }), env())).status).toBe(403);
    expect((await h.request("/api/rpc", rpcPost(req, { origin: "https://evil.example" }), env())).status).toBe(403);
    expect((await h.request("/api/rpc", rpcPost(req, { origin: "https://rugactuary.com" }), env())).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("rejects batches, oversize bodies (streamed), bad JSON and GET", async () => {
    const { h, upstream } = proxy();
    expect((await h.request("/api/rpc", rpcPost([rpcReq("getSignatureStatuses")]), env())).status).toBe(400);
    const big = JSON.stringify(rpcReq("sendTransaction", ["A".repeat(RPC_MAX_BODY_BYTES)]));
    expect((await h.request("/api/rpc", { method: "POST", headers: APP, body: big }, env())).status).toBe(413);
    expect((await h.request("/api/rpc", { method: "POST", headers: APP, body: "{" }, env())).status).toBe(400);
    expect((await h.request("/api/rpc", {}, env())).status).toBe(405);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rate limits per IP (fail closed) and stops at the global daily cap", async () => {
    const { h, upstream } = proxy();
    const limiter = { limit: vi.fn(async () => ({ success: false })) };
    const req = rpcReq("getSignatureStatuses", [[SIG]]);
    const res = await h.request(
      "/api/rpc",
      rpcPost(req, { "cf-connecting-ip": "198.51.100.7" }),
      env({ RPC_LIMITER: limiter }),
    );
    expect(res.status).toBe(429);
    expect(limiter.limit).toHaveBeenCalledWith({ key: "rpc:198.51.100.7" });
    const { RPC_LIMITER: _omit, ...noLimiter } = env();
    expect((await h.request("/api/rpc", rpcPost(req), noLimiter)).status).toBe(429);
    const db = fakeD1();
    db.counts.set(`${new Date(NOW * 1000).toISOString().slice(0, 10)}|rpc`, 20_000);
    expect((await h.request("/api/rpc", rpcPost(req), env({ DB: db }))).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("never echoes the upstream URL or key on upstream errors", async () => {
    const h = new Hono<{ Bindings: BuyBindings }>();
    h.route(
      "/",
      rpcProxyRoutes(
        (async () => {
          throw new Error(`connect failed ${SECRET_URL}`);
        }) as unknown as typeof fetch,
        () => NOW,
      ),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await h.request("/api/rpc", rpcPost(rpcReq("getSignatureStatuses", [[SIG]])), env());
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain("SECRET");
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
    log.mockRestore();
  });

  it("is offline in fixtures mode", async () => {
    const res = await app.request("/api/rpc", rpcPost(rpcReq("getSignatureStatuses", [[SIG]])), FIX);
    expect(res.status).toBe(503);
  });
});

describe("one S* for page, Blink and buy cap (fixtures token pack)", () => {
  it("Blink button S* equals /api/token/:mint/size S* for each max loss (old `budget` param = T)", async () => {
    const blink = ActionGetResponse.parse(
      await (await app.request(`/api/actions/size/${DEMO.trained}`, {}, FIX)).json(),
    );
    const buttons = (blink.links?.actions ?? []).slice(0, -1);
    expect(buttons).toHaveLength(3);
    for (const [i, budget] of [10, 25, 50].entries()) {
      const size = (await (await app.request(`/api/token/${DEMO.trained}/size?budget=${budget}`, {}, FIX)).json()) as {
        available: boolean;
        s_star: number;
        stale: boolean;
      };
      const viaNew = (await (
        await app.request(`/api/token/${DEMO.trained}/size?max_loss=${budget}`, {}, FIX)
      ).json()) as { s_star: number };
      expect(size).toMatchObject({ available: true, stale: false });
      expect(viaNew.s_star).toBe(size.s_star);
      const shown = `$${size.s_star.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      expect(buttons[i]?.label).toBe(`$${budget} max loss if it dies · ape ${shown} (capped)`);
    }
  });

  it("with an average-loss limit, page S* = buy cap (one S* function)", async () => {
    const size = (await (
      await app.request(`/api/token/${DEMO.trained}/size?max_loss=50&avg_loss=5`, {}, FIX)
    ).json()) as { available: true; s_star: number; el_at_s_star: number; binding: string; el_limit_usd: number };
    expect(size).toMatchObject({ available: true, el_limit_usd: 5, binding: "el" });
    expect(size.el_at_s_star).toBeLessThanOrEqual(5);
    const quote = await buyQuoteFor({ MODE: "fixtures" }, DEMO.trained, NOW);
    const d = decideBuy(quote, { maxLossUsd: 50, avgLossUsd: 5 });
    expect(d.ok && d.sStar).toBe(size.s_star);
    // An empty avg_loss (Blink field left blank) is "not set", not an error.
    const blank = await app.request(`/api/token/${DEMO.trained}/size?max_loss=50&avg_loss=`, {}, FIX);
    expect(((await blank.json()) as { el_limit_usd: number | null }).el_limit_usd).toBeNull();
  });

  it("the M0 base-rate token: Blink disabled with the page's reason, buy refused", async () => {
    const blink = ActionGetResponse.parse(
      await (await app.request(`/api/actions/size/${DEMO.baserate}`, {}, FIX)).json(),
    );
    expect(blink.disabled).toBe(true);
    expect(blink.error?.message).toContain("sizing available with the first trained model");
    const size = (await (await app.request(`/api/token/${DEMO.baserate}/size?budget=50`, {}, FIX)).json()) as {
      available: boolean;
    };
    expect(size.available).toBe(false);
    const res = await app.request(
      "/api/buy/build",
      post({ mint: DEMO.baserate, account: ACCOUNT, max_loss_usd: 25 }),
      FIX,
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "sizing_unavailable" } });
  });

  it("a token without a committed forecast is disabled", async () => {
    const blink = ActionGetResponse.parse(await (await app.request(`/api/actions/size/${DEMO.late}`, {}, FIX)).json());
    expect(blink.disabled).toBe(true);
    expect(blink.error?.message).toMatch(/no committed Rug Actuary estimate/);
  });
});
