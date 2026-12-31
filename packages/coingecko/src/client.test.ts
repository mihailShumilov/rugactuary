import { describe, expect, it, vi } from "vitest";
import { createCoinGeckoClient, type Gate } from "./client";
import { AuthError, BudgetExceeded, CoinGeckoHttpError } from "./errors";
import { LocalGate } from "./local-gate";

const POOL = "G9YxfMcZQiW7EmsU1Asxuomcm5iQrBDKpbozuTM2iwne";

function mockFetch(...responses: Array<Response | Error>) {
  const fn = vi.fn<typeof fetch>();
  for (const r of responses) {
    if (r instanceof Error) fn.mockRejectedValueOnce(r);
    else fn.mockResolvedValueOnce(r);
  }
  return fn;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

function setup(fetchImpl: typeof fetch, gate: Gate = new LocalGate(450, 100)) {
  const sleep = vi.fn(async () => {});
  const client = createCoinGeckoClient({ apiKey: "k", gate, fetchImpl, sleep });
  return { client, sleep };
}

describe("createCoinGeckoClient", () => {
  it("builds path + query, sends the key header, returns meta without the key", async () => {
    const f = mockFetch(json({ data: [] }));
    const { client } = setup(f);
    const { data, meta } = await client.request(
      "poolTradesRange",
      { address: POOL, from: "2026-11-01", to: "2026-11-02", per_page: 300 },
      { category: "probe" },
    );
    expect(data).toEqual({ data: [] });
    const [url, init] = f.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${POOL}/trades/range?from=2026-11-01&to=2026-11-02&per_page=300`,
    );
    expect(new Headers(init?.headers).get("x-cg-pro-api-key")).toBe("k");
    expect(meta.url).not.toContain("k=");
    expect(meta.params).toEqual({ from: "2026-11-01", to: "2026-11-02", per_page: 300 });
  });

  it("rejects unknown megafilter params (strict)", async () => {
    const { client } = setup(mockFetch());
    // @ts-expect-error unknown param
    await expect(client.request("megafilterPools", { bogus: 1 }, { category: "probe" })).rejects.toThrow();
  });

  it("retries 429 and 5xx with backoff, honouring Retry-After", async () => {
    const f = mockFetch(json({}, 429, { "retry-after": "3" }), json({}, 503), json({ ok: 1 }));
    const { client, sleep } = setup(f);
    const { meta } = await client.request("dexesList", {}, { category: "probe" });
    expect(meta.attempts).toBe(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 3000);
  });

  it("never retries 400/404 and raises AuthError on 401", async () => {
    const { client: c1 } = setup(mockFetch(json({ error: "x" }, 404)));
    await expect(c1.request("dexesList", {}, { category: "probe" })).rejects.toBeInstanceOf(CoinGeckoHttpError);
    const { client: c2 } = setup(mockFetch(json({}, 401)));
    await expect(c2.request("dexesList", {}, { category: "probe" })).rejects.toBeInstanceOf(AuthError);
  });

  it("raises AuthError for key error codes under any 4xx status, and only for those", async () => {
    for (const [status, code] of [
      [400, 10010],
      [400, 10011],
      [403, 10005],
      [429, 10002],
    ] as const) {
      const body = () => json({ status: { error_code: code, error_message: "x" } }, status);
      const { client } = setup(mockFetch(body(), body(), body(), body(), body()));
      const e = await client.request("dexesList", {}, { category: "probe" }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(AuthError);
      expect((e as AuthError).status).toBe(status);
    }
    const { client } = setup(mockFetch(json({ status: { error_code: 400 } }, 400)));
    await expect(client.request("dexesList", {}, { category: "probe" })).rejects.toBeInstanceOf(CoinGeckoHttpError);
  });

  it("stops at the gate's credit cap", async () => {
    const gate = new LocalGate(450, 1);
    const { client } = setup(mockFetch(json({}), json({})), gate);
    await client.request("dexesList", {}, { category: "probe" });
    await expect(client.request("dexesList", { page: 2 }, { category: "probe" })).rejects.toBeInstanceOf(
      BudgetExceeded,
    );
  });
});

describe("LocalGate", () => {
  it("refunds credits for non-200 responses", async () => {
    const gate = new LocalGate(450, 10);
    await gate.acquire("probe");
    await gate.record("probe", 404, 10);
    expect(gate.spent).toBe(0);
  });
});
