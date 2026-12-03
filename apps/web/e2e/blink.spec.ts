import { expect, test } from "@playwright/test";

// A dial.to-like client against the fixtures-mode Worker: actions.json → GET metadata → POST.
import pack from "../../../fixtures/web/token-pack.json" with { type: "json" };

const MINT = pack.demo.trained;
const ACCOUNT = "9wFFyRfZBsuAha4YcuxcXLKwMxJR43S7fPfQLusDBzvT";

test("blink: actions.json, metadata and the fixtures POST refusal", async ({ request }, info) => {
  test.skip(info.project.name !== "desktop", "API-only smoke, one project is enough");

  const rules = await request.get("/actions.json");
  expect(rules.status()).toBe(200);
  expect(rules.headers()["access-control-allow-origin"]).toBe("*");
  const { rules: list } = (await rules.json()) as { rules: { pathPattern: string; apiPath: string }[] };
  const rule = list.find((r) => r.pathPattern === "/t/*");
  expect(rule?.apiPath).toBe("/api/actions/size/*");

  const pre = await request.fetch(`/api/actions/size/${MINT}`, { method: "OPTIONS" });
  expect(pre.status()).toBe(204);
  expect(pre.headers()["access-control-allow-methods"]).toBe("GET,POST,OPTIONS");

  const get = await request.get(`/api/actions/size/${MINT}`);
  expect(get.status()).toBe(200);
  expect(get.headers()["x-action-version"]).toBe("2.4");
  expect(get.headers()["x-blockchain-ids"]).toBe("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
  const meta = (await get.json()) as {
    icon: string;
    title: string;
    description: string;
    label: string;
    links: { actions: { type: string; href: string; label: string }[] };
  };
  expect(meta.title).toContain("Rug Actuary");
  expect(meta.description).toContain("Rug Actuary estimate");
  expect(meta.links.actions.length).toBeGreaterThan(1);
  const icon = await request.get(meta.icon);
  expect(icon.status()).toBe(200);
  expect(icon.headers()["content-type"]).toContain("image/png");

  const first = meta.links.actions[0];
  if (!first) throw new Error("no action");
  const post = await request.post(first.href, { data: { account: ACCOUNT } });
  expect(post.status()).toBe(422);
  expect(((await post.json()) as { message: string }).message).toMatch(/^fixtures: no transaction/);
});

test("rpc proxy: allowlist enforced and offline in fixtures", async ({ request }, info) => {
  test.skip(info.project.name !== "desktop", "API-only smoke, one project is enough");
  const app = { "x-ra-client": "web" };
  // Not from the app (no Sec-Fetch-Site same-origin, no X-RA-Client): refused.
  const foreign = await request.post("/api/rpc", {
    data: { jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [["5".repeat(87)]] },
  });
  expect(foreign.status()).toBe(403);
  const bad = await request.post("/api/rpc", {
    headers: app,
    data: { jsonrpc: "2.0", id: 1, method: "getBalance", params: [ACCOUNT] },
  });
  expect(bad.status()).toBe(403);
  const ok = await request.post("/api/rpc", {
    headers: app,
    data: { jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [["5".repeat(87)]] },
  });
  expect(ok.status()).toBe(503);
});
