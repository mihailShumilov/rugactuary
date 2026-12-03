import { expect, test } from "@playwright/test";

test.describe("/track-record (fixtures mode)", () => {
  test("shows batches, protocol memo, per-head metrics and honesty states", async ({ page }) => {
    await page.goto("/track-record");
    await expect(page.getByRole("heading", { level: 1, name: "Track record" })).toBeVisible();
    await expect(page.getByText("Synthetic fixture data.")).toBeVisible();

    // Protocol memo card with its Solscan link
    const protocol = page.locator("div", { has: page.getByRole("heading", { name: "Protocol P1 commitment" }) }).last();
    await expect(protocol.getByText(/^RA1\|protocol\|/)).toBeVisible();
    await expect(protocol.getByRole("link", { name: /Solscan/ })).toHaveAttribute(
      "href",
      /^https:\/\/solscan\.io\/tx\//,
    );

    // Verify one-liner
    await expect(page.getByRole("figure", { name: "verify command" }).locator("code")).toContainText(
      /^pnpm verify batch c-\S+ --base-url http/,
    );

    // Heads as end states; 24 h meets the minimum sample, 72 h does not, 7 d has the caveat and no outcomes
    await expect(page.getByRole("heading", { name: "P(dead at hour 24)" })).toBeVisible();
    await expect(page.getByRole("img", { name: /Reliability diagram, P\(dead at hour 24\)/ })).toBeVisible();
    const h72 = page.locator("section", { has: page.getByRole("heading", { name: "P(dead at hour 72)" }) });
    await expect(h72.getByText("Insufficient sample").first()).toBeVisible();
    const h168 = page.locator("section", { has: page.getByRole("heading", { name: "P(dead at day 7)" }) });
    await expect(h168.getByText(/Not yet validated out of sample; the 7-day head is checked only/)).toBeVisible();
    await expect(h168.getByText(/No forecast for this head has resolved yet/)).toBeVisible();

    await expect(page.getByText("Brier if unresolvable rows died / survived").first()).toBeVisible();
    await expect(page.getByText(/Baseline A \(committed p_a\)/).first()).toBeVisible();
    await expect(page.getByText("Not yet evaluable").first()).toBeVisible();
    await expect(page.getByText(/Interim and descriptive\./)).toBeVisible();

    // Batches table with Solscan links and paging
    const table = page.getByRole("table", { name: "On-chain batches, newest first" });
    await expect(table.getByRole("row")).toHaveCount(21);
    await page.getByRole("button", { name: "Load older batches" }).click();
    await expect(table.getByRole("row")).toHaveCount(41);

    // Attribution and estimate labels
    await expect(page.getByRole("link", { name: "Data provided by CoinGecko" })).toBeVisible();
    await expect(page.getByRole("link", { name: "On-chain data provided by GeckoTerminal" })).toBeVisible();
    await expect(page.getByText(/Rug Actuary estimates/).first()).toBeVisible();
  });

  test("the public batch file and a proof are served for the verifier", async ({ request }) => {
    const list = await (await request.get("/api/batches?kind=commit&limit=1")).json();
    const batch = list.batches[0];
    const jsonl = await request.get(`/public/batches/${batch.batch_id}.jsonl`);
    expect(jsonl.status()).toBe(200);
    const first = JSON.parse((await jsonl.text()).split("\n")[0] ?? "");
    const proof = await request.get(`/api/batches/${batch.batch_id}/proof/${first.pool}/${first.h}`);
    expect(proof.status()).toBe(200);
    expect((await proof.json()).root).toBe(batch.merkle_root);
  });
});
