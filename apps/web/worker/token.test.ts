import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BuyableResponse, LatestResponse } from "@rug-actuary/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import pack from "../../../fixtures/web/token-pack.json";
import { app } from "./app";
import { HTML_HEADERS } from "./token";

const demo = pack.demo as Record<string, string>;
const env = { MODE: "fixtures" };
const get = (path: string) => app.request(path, {}, env);
// biome-ignore lint/suspicious/noExplicitAny: test helper over untyped JSON bodies
const json = async (path: string): Promise<any> => (await get(path)).json();

describe("/api/token/:mint (fixtures)", () => {
  it("returns a full report for the trained-model token, with sizing and a receipt", async () => {
    const res = await get(`/api/token/${demo.trained}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("max-age=60");
    const r = await json(`/api/token/${demo.trained}`);
    expect(r.status).toBe("ok");
    expect(r.mode).toBe("fixtures");
    expect(r.heads.map((h: { h: number }) => h.h)).toEqual([24, 72, 168]);
    expect(r.heads[2].caveat).toContain("Not yet validated out of sample");
    expect(r.model.kind).toBe("logistic");
    expect(r.model.loss_head).toBe(72);
    expect(r.sizing.available).toBe(true);
    expect(r.sizing.label).toBe("Rug Actuary estimate");
    expect(r.sizing.fee_assumed).toBe(true);
    // EL and Tail always travel together, and Tail is at least EL.
    expect(r.sizing.tail_at_s_star).toBeGreaterThanOrEqual(r.sizing.el_at_s_star);
    // Default limits: T = $50 max loss if it dies, B not set (ADR 005 rev. 2).
    expect(r.sizing).toMatchObject({ tail_limit_usd: 50, el_limit_usd: null, stale: false });
    expect(r.sizing.tail_at_s_star).toBeLessThanOrEqual(50);
    expect(r.slippage.points.length).toBeGreaterThan(5);
    expect(r.features).toHaveLength(39);
    expect(r.features.every((f: { as_of: number }) => f.as_of === r.t0)).toBe(true);
    expect(r.cohort.curve.shown).toBe(true);
    expect(r.cohort.curve.n).toBeGreaterThanOrEqual(30);
    expect(r.drivers.kind).toBe("features");
    expect(r.drivers.items.length).toBeLessThanOrEqual(4);
    expect(r.receipt.batch_id).toMatch(/^c-/);
    expect(r.receipt.verify_command).toContain("pnpm verify proof");
    // The receipt proves the head the page leads with, and the buy rule is the Blink's (null below 95%).
    expect(r.receipt.verify_command).toContain(` ${r.primary_h} --base-url`);
    expect(r.receipt.proof_url).toMatch(new RegExp(`/${r.primary_h}$`));
    expect(r.sizing.buy_block).toBeNull();
    expect(r.sources.map((s: { provider: string }) => s.provider)).toContain("CoinGecko");
  });

  it("shows no sizing for an M0-style rates model, and the cell instead of drivers", async () => {
    const r = await json(`/api/token/${demo.baserate}`);
    expect(r.status).toBe("ok");
    expect(r.model.kind).toBe("rates");
    expect(r.sizing).toMatchObject({ available: false, reason: "Sizing available with the first trained model" });
    expect(r.drivers.kind).toBe("cell");
    expect(r.heads[1].placeholder).toContain("copy of the 24 h");
    expect(r.cohort.curve.shown).toBe(false); // 14 rows: insufficient
    expect(r.slippage.points.length).toBeGreaterThan(5);
  });

  it("states the scope reason for an out-of-scope token and no numbers", async () => {
    const r = await json(`/api/token/${demo.out_of_scope}`);
    expect(r.status).toBe("out_of_scope");
    expect(r.text).toBe("Outside model scope: pool reserve below $25,000");
    expect(r).not.toHaveProperty("heads");
  });

  it("says why a forecast is missing", async () => {
    const r = await json(`/api/token/${demo.late}`);
    expect(r.status).toBe("no_forecast");
    expect(r.text).toContain("never published");
  });

  it("404s an unknown mint and 400s a malformed one", async () => {
    const unknown = await get("/api/token/11111111111111111111111111111111");
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe("unknown_token");
    expect((await get("/api/token/not-a-mint")).status).toBe(400);
  });
});

describe("/api/token/:mint/size", () => {
  it("sizes a max loss T and keeps S* monotone in T; Tail(S*) ≤ T", async () => {
    const a = await json(`/api/token/${demo.trained}/size?max_loss=10`);
    const b = await json(`/api/token/${demo.trained}/size?max_loss=100`);
    expect(a.available && b.available).toBe(true);
    expect(b.s_star).toBeGreaterThan(a.s_star);
    expect(a.tail_at_s_star).toBeLessThanOrEqual(10);
    expect(a.binding).toBe("tail");
  });
  it("an average-loss limit B can only lower S*, and EL(S*) ≤ B", async () => {
    const t = await json(`/api/token/${demo.trained}/size?max_loss=100`);
    const tb = await json(`/api/token/${demo.trained}/size?max_loss=100&avg_loss=10`);
    expect(tb.s_star).toBeLessThanOrEqual(t.s_star);
    expect(tb.el_at_s_star).toBeLessThanOrEqual(10);
    expect(tb.el_limit_usd).toBe(10);
  });
  it("is unavailable for rates models and validates both limits", async () => {
    const r = await json(`/api/token/${demo.baserate}/size?max_loss=50`);
    expect(r.available).toBe(false);
    expect((await get(`/api/token/${demo.trained}/size?max_loss=-1`)).status).toBe(400);
    expect((await get(`/api/token/${demo.trained}/size?budget=5000`)).status).toBe(400);
    expect((await get(`/api/token/${demo.trained}/size?max_loss=50&avg_loss=5000`)).status).toBe(400);
    // Same bounds as the buy (1–1,000): below $1 the page refuses too, so it never shows an S* the buy refuses.
    expect((await get(`/api/token/${demo.trained}/size?max_loss=0.5`)).status).toBe(400);
    expect((await get(`/api/token/${demo.trained}/size?max_loss=50&avg_loss=0.5`)).status).toBe(400);
  });
});

describe("/api/cohorts", () => {
  it("lists cohorts with n and events; curves only from 30 rows", async () => {
    const r = await json("/api/cohorts");
    expect(r.min_n).toBe(30);
    const big = r.cohorts.find((c: { n: number }) => c.n >= 30);
    const small = r.cohorts.find((c: { n: number }) => c.n < 30);
    expect(big.shown).toBe(true);
    expect(big.steps.length).toBeGreaterThan(0);
    expect(small.shown).toBe(false);
    expect(small.steps).toEqual([]);
    expect(r.caption).toContain("independent");
  });
});

describe("/api/latest", () => {
  it("lists the four demo tokens, forecasts first, cached for about a minute", async () => {
    const res = await get("/api/latest");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("max-age=60");
    const r = LatestResponse.parse(await res.json());
    expect(r.mode).toBe("fixtures");
    expect(r.rows.map((x) => x.mint).sort()).toEqual(Object.values(demo).sort());
    const forecasts = r.rows.filter((x) => x.p_death !== null);
    expect(forecasts.map((x) => x.mint).sort()).toEqual([demo.trained, demo.baserate].sort());
    expect(r.rows.slice(0, forecasts.length).every((x) => x.p_death !== null)).toBe(true);
    for (const f of forecasts) {
      expect(f).toMatchObject({ batch_status: "confirmed", note: null });
      expect(f.model_short).toMatch(/^[0-9a-f]{12}$/);
    }
    for (const n of r.rows.filter((x) => x.p_death === null)) {
      expect(n.batch_status).toBe("none");
      expect(n.note).toBeTruthy();
    }
    expect(r.totals.committed_forecasts).toBe(pack.committed.length);
    // The rates model copies its 24 h table into 72 h (a placeholder): the board leads with the same commit's real
    // 24 h estimate instead (displayHead); a model with a real 72 h head stays on 72 h.
    expect(r.rows.find((x) => x.mint === demo.baserate)).toMatchObject({ h: 24, placeholder: null });
    expect(r.rows.find((x) => x.mint === demo.trained)).toMatchObject({ h: 72, placeholder: null });
  });
  it("takes no query parameters", async () => {
    expect((await get("/api/latest?limit=500")).status).toBe(400);
  });
});

describe("/api/buyable", () => {
  afterEach(() => vi.useRealTimers());
  it("is empty once every estimate is older than the staleness limit", async () => {
    const r = BuyableResponse.parse(await (await get("/api/buyable")).json());
    expect(r).toMatchObject({ mode: "fixtures", max_p: 0.95, max_age_s: 21_600, rows: [] });
  });
  it("lists fresh loss-head estimates below the buy block, one per token, never a placeholder head", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(pack.now * 1000);
    const r = BuyableResponse.parse(await (await get("/api/buyable")).json());
    expect(r.rows.length).toBeGreaterThan(0);
    expect(new Set(r.rows.map((x) => x.mint)).size).toBe(r.rows.length);
    for (const x of r.rows) {
      expect(x.p_death).toBeLessThan(0.95);
      expect(x.placeholder).toBeNull();
      expect(pack.now - x.t0).toBeLessThanOrEqual(21_600);
    }
  });
  it("takes no query parameters", async () => {
    expect((await get("/api/buyable?limit=5")).status).toBe(400);
  });
});

describe("cohort follow-up", () => {
  it("never reads the curve beyond the longest follow-up, and the fixtures follow 7 days", async () => {
    const r = await json("/api/cohorts");
    const big = r.cohorts.find((c: { shown: boolean }) => c.shown);
    expect(big.follow_up_h).toBe(168);
    // Deaths are dated at window ends: steps fall at 72 h and 168 h only.
    expect(big.steps.map((st: { t_h: number }) => st.t_h).every((t: number) => t === 72 || t === 168)).toBe(true);
    expect(r.caption).toContain("not read beyond");
  });
});

describe("/t/* SPA shell", () => {
  it("serves the SPA shell for /w/:address (direct load of the wallet view)", async () => {
    const assets = { fetch: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }) };
    const res = await app.request(
      "/w/So11111111111111111111111111111111111111112",
      {},
      {
        MODE: "fixtures",
        ASSETS: assets as unknown as Fetcher,
      },
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html></html>");
    expect(res.headers.get("content-security-policy")).toBe(HTML_HEADERS["content-security-policy"]);
  });

  it("serves the asset shell with the same CSP as public/_headers", async () => {
    const assets = { fetch: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }) };
    const res = await app.request(`/t/${demo.trained}`, {}, { MODE: "fixtures", ASSETS: assets as unknown as Fetcher });
    expect(res.status).toBe(200);
    const headers = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/_headers"), "utf8");
    const csp = /Content-Security-Policy: (.+)/.exec(headers)?.[1];
    expect(res.headers.get("content-security-policy")).toBe(csp);
    expect(HTML_HEADERS["content-security-policy"]).toBe(csp);
  });
});
