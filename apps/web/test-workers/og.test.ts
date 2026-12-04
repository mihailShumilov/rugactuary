import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TokenReport, tokenCard } from "../worker/og";
import { tokenApp } from "../worker/token";

// The fixture token pack's trained demo mint (fixtures/web/token-pack.json).
const MINT = "D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs";
const UNKNOWN = "So11111111111111111111111111111111111111112";
const worker = exports.default as { fetch(req: string | Request, init?: RequestInit): Promise<Response> };
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function png(path: string): Promise<{ res: Response; bytes: Uint8Array }> {
  const res = await worker.fetch(`http://web${path}`);
  return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
}

describe("OG images in workerd (fixtures)", () => {
  it("renders a token card as a 1200×630 PNG with a cache header", async () => {
    const { res, bytes } = await png(`/og/t/${MINT}.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=600");
    expect([...bytes.slice(0, 8)]).toEqual(PNG_MAGIC);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([1200, 630]); // IHDR width, height
  });

  it("renders the home card; a token we do not track redirects to it (no per-mint render)", async () => {
    const { res, bytes } = await png("/og/home.png");
    expect(res.status).toBe(200);
    expect([...bytes.slice(0, 8)]).toEqual(PNG_MAGIC);
    const r = await worker.fetch(`http://web/og/t/${UNKNOWN}.png`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/og/home.png");
  });

  it("renders a square 1080×1080 variant for Blink icons", async () => {
    const { res, bytes } = await png(`/og/t/${MINT}.square.png`);
    expect(res.status).toBe(200);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([1080, 1080]);
  });

  it("refuses a path that is not <mint>.png", async () => {
    expect((await worker.fetch(`http://web/og/t/${MINT}.jpg`)).status).toBe(404);
    expect((await worker.fetch("http://web/og/t/not-a-mint.png")).status).toBe(404);
  });

  it("card text matches the token API: same p, same S*, estimate label and attribution", async () => {
    const report = TokenReport.parse(await (await worker.fetch(`http://web/api/token/${MINT}`)).json());
    const card = tokenCard(report);
    expect(card.kicker).toContain("rug actuary estimate");
    expect(card.rows[1]?.label).toContain("if it dies");
    expect(card.footnote).toContain("Data provided by CoinGecko");
    expect(card.footnote).toContain("On-chain data provided by GeckoTerminal");
    if (report.status !== "ok") throw new Error("fixture token should have a forecast");
    const head = report.heads.find((h) => h.h === report.primary_h);
    expect(card.big).toBe(`${Math.round((head?.p_death ?? 0) * 100)}%`);
    if (report.sizing.available && !report.sizing.stale)
      expect(card.rows[0]?.label).toContain(`lose $${report.sizing.tail_limit_usd}`);
  });

  it("injects the per-token title, URL and OG card into the /t/:mint shell", async () => {
    const shell =
      '<html><head><title>Rug Actuary</title><meta property="og:title" content="Rug Actuary" />' +
      '<meta property="og:url" content="https://rugactuary.com/" />' +
      '<meta property="og:image" content="https://rugactuary.com/og/home.png" />' +
      '<meta name="twitter:image" content="https://rugactuary.com/og/home.png" /></head><body></body></html>';
    const assets = { fetch: async () => new Response(shell, { headers: { "content-type": "text/html" } }) };
    const env = { MODE: "fixtures", PUBLIC_BASE_URL: "https://rugactuary.com", ASSETS: assets };
    const res = await tokenApp.request(`/t/${MINT}`, {}, env);
    const html = await res.text();
    const card = `https://rugactuary.com/og/t/${MINT}.png`;
    expect(html).toContain(`<meta property="og:image" content="${card}" />`);
    expect(html).toContain(`<meta name="twitter:image" content="${card}" />`);
    expect(html).toContain(`<meta property="og:url" content="https://rugactuary.com/t/${MINT}" />`);
    expect(html).toContain("<title>Rug Actuary · D1Lw…ouYs</title>");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
  });
});
