import { expect, test } from "@playwright/test";
import pack from "../../../fixtures/web/token-pack.json" with { type: "json" };

const demo = pack.demo as Record<string, string>;

test("search on the landing page goes to the token page and rejects junk", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("paste a solana token address").fill("nope");
  await page.getByRole("button", { name: "check the odds" }).click();
  await expect(page.getByRole("alert")).toContainText("doesn't look like a solana address");
  await page.getByLabel("paste a solana token address").fill(demo.trained as string);
  await page.getByRole("button", { name: "check the odds" }).click();
  await expect(page).toHaveURL(new RegExp(`/t/${demo.trained}$`));
  await expect(page.getByText("chance it's dead at hour 72")).toBeVisible();
});

test("in-scope token with a trained-like model: hero, sizing with EL and tail, receipts", async ({ page }) => {
  await page.goto(`/t/${demo.trained}`);
  await expect(page.getByRole("status").filter({ hasText: "synthetic demo data" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "72 h" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("Rug Actuary estimate").first()).toBeVisible();

  const sizing = page.getByRole("region", { name: "how much should I ape?" });
  await expect(
    sizing.getByText(
      /expected loss \$[\d,.]+ · in a bad death \(90th pct\) you lose ≈ \$[\d,.]+ \(Rug Actuary estimate\)/,
    ),
  ).toBeVisible();
  await expect(sizing.getByText(/constant-product estimate/)).toBeVisible();
  // PumpSwap's assumed default fee is 0.25%, not rounded to 0.3%.
  await expect(sizing.getByText(/fee 0\.25% \(assumed/)).toBeVisible();
  // Two limits: max loss if it dies (sets the size) and an optional average loss; the size note says which binds.
  await expect(sizing.getByLabel("max I can lose if it dies (usd)")).toHaveValue("50");
  await expect(sizing.getByLabel("average loss I'm ok with (optional)")).toHaveValue("");
  await expect(sizing.getByTestId("sizing-binding")).toContainText("your max loss sets this size");
  await sizing.getByText("max loss:").locator("..").getByRole("button", { name: "$10", exact: true }).click();
  await expect(sizing.getByText(/limit \$10\.00/)).toBeVisible();
  await sizing.getByLabel("average loss I'm ok with (optional)").fill("1");
  await sizing.getByRole("button", { name: "size it" }).click();
  await expect(sizing.getByTestId("sizing-binding")).toContainText("your average-loss limit sets this size");

  // The 7-day head carries the not-validated note.
  await page.getByRole("tab", { name: "7 d" }).click();
  await expect(page.getByText(/Not yet validated out of sample/)).toBeVisible();

  await expect(page.getByRole("heading", { name: "lookalike graveyard" })).toBeVisible();
  await expect(page.getByText(/n = \d+, events = \d+/)).toBeVisible();
  await expect(page.getByText(/independent/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "red flags" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "receipts on Solana" })).toBeVisible();
  // Synthetic data was never committed: no verify command (it would fail), and the card says so
  await expect(page.getByText(/pnpm verify proof/)).toHaveCount(0);
  await expect(page.getByText(/there is no verify command for it/)).toBeVisible();

  await page.getByRole("checkbox", { name: "data x-ray" }).check();
  await expect(page.getByRole("table", { name: /F1 feature values/ })).toBeVisible();

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});

test("rates model: sizing unavailable, base-rate cell instead of drivers, placeholder head", async ({ page }) => {
  await page.goto(`/t/${demo.baserate}`);
  await expect(page.getByText("Sizing available with the first trained model")).toBeVisible();
  await expect(page.getByTestId("loss-caveat")).toBeVisible();
  const api = await (await page.request.get(`/api/token/${demo.baserate}`)).json();
  expect(api.losses.caveat).toMatch(/too low/);
  await expect(page.getByText(/Base-rate cell used/)).toBeVisible();
  // the page leads with the real 24 h head; the 72 h placeholder is one tab away and flagged
  await expect(
    page.getByRole("tablist", { name: "Forecast horizon" }).getByRole("tab", { selected: true }),
  ).toContainText("24");
  await page.getByRole("tablist", { name: "Forecast horizon" }).getByRole("tab", { name: /72/ }).click();
  await expect(page.getByText(/placeholder head/)).toBeVisible();
  await expect(page.getByText(/Not enough lookalikes yet/)).toBeVisible();
});

test("a trained model's token page has no base-rate loss caveat", async ({ page }) => {
  await page.goto(`/t/${demo.trained}`);
  await expect(page.getByTestId("sizing-lead")).toBeVisible();
  await expect(page.getByTestId("loss-caveat")).toHaveCount(0);
});

test("out of scope, no forecast and unknown tokens get honest states", async ({ page }) => {
  await page.goto(`/t/${demo.out_of_scope}`);
  await expect(page.getByText("Outside model scope: pool reserve below $25,000")).toBeVisible();
  await expect(page.getByText(/chance it's dead/)).toHaveCount(0);

  await page.goto(`/t/${demo.late}`);
  await expect(page.getByText(/never published/)).toBeVisible();

  await page.goto("/t/11111111111111111111111111111111");
  await expect(page.getByText("never seen this one")).toBeVisible();
  await expect(page.getByLabel("paste a solana token address")).toBeVisible();
});

test("error state offers a retry", async ({ page }) => {
  await page.route("**/api/token/**", (r) =>
    r.fulfill({ status: 500, json: { error: { code: "internal", message: "boom" } } }),
  );
  await page.goto(`/t/${demo.trained}`);
  await expect(page.getByRole("alert")).toContainText("couldn't load");
  await expect(page.getByRole("button", { name: "try again" })).toBeVisible();
});

test("loading shows a skeleton", async ({ page }) => {
  await page.route("**/api/token/**", async (r) => {
    await new Promise((res) => setTimeout(res, 600));
    await r.continue();
  });
  await page.goto(`/t/${demo.trained}`);
  await expect(page.getByRole("status", { name: "Loading the risk report" })).toBeVisible();
  await expect(page.getByText("chance it's dead at hour 72")).toBeVisible();
});

test("sizing leads with the odds-driven loss, offers average-loss presets with their size, and keeps the capped CTA without a wallet", async ({
  page,
}) => {
  await page.goto(`/t/${demo.trained}`);
  const sizing = page.getByRole("region", { name: "how much should I ape?" });
  await expect(sizing.getByTestId("sizing-lead")).toContainText(
    /expected loss ≈ \$[\d,.]+ of your \$50\.00 · \d+% death odds within 72 h/,
  );
  await expect(sizing.getByText("ape up to (capped at your max loss)")).toBeVisible();
  const preset = sizing
    .getByRole("group", { name: "average loss presets" })
    .getByRole("button", { name: /^\$10 → size \$/ });
  await expect(preset).toBeVisible();
  await preset.click();
  await expect(sizing.getByTestId("sizing-binding")).toContainText("your average-loss limit sets this size");
  // No wallet in the test browser: the CTA stays, disabled, with the hint
  await expect(sizing.getByRole("button", { name: /^ape \$[\d,.]+ \(capped\)$/ })).toBeDisabled();
  await expect(sizing.getByText(/no solana wallet found/)).toBeVisible();
});

test("a base-rate placeholder head is not given a risk word", async ({ page }) => {
  await page.goto(`/t/${demo.baserate}`);
  const hero = page.getByRole("region", { name: "Death risk" });
  await hero.getByRole("tablist", { name: "Forecast horizon" }).getByRole("tab", { name: /72/ }).click();
  await expect(hero.getByText("base-rate placeholder").first()).toBeVisible();
  await expect(hero.getByText(/death risk/)).toHaveCount(0);
  // the board leads with the same commit's real 24 h estimate, so it is not flagged as a placeholder
  await page.goto("/");
  const row = page.getByRole("region", { name: "latest forecasts" }).locator(`a[href="/t/${demo.baserate}"]`);
  await expect(row.getByText("base-rate placeholder", { exact: true })).toHaveCount(0);
  await expect(row.getByText(/dead within 24 h/)).toBeVisible();
});

test("an invalid address has no copy or explorer buttons and the not-seen card says what is covered", async ({
  page,
}) => {
  await page.goto("/t/nope");
  await expect(page.getByRole("button", { name: "Copy address" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open in Solscan" })).toHaveCount(0);
  await page.goto("/t/11111111111111111111111111111111");
  await expect(page.getByRole("button", { name: "Copy address" })).toBeVisible();
  await expect(page.getByText(/what we cover: PumpSwap and Meteora DAMM v2 pools/)).toBeVisible();
});

test("no capped buy when the Blink would refuse (P(death) at or above 95%): the page says why", async ({ page }) => {
  const reason = "P(dead at hour 72) is ≥98%. At or above 95%, no buy is offered.";
  await page.route(`**/api/token/${demo.trained}`, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.sizing.buy_block = reason;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(`/t/${demo.trained}`);
  const sizing = page.getByRole("region", { name: "how much should I ape?" });
  await expect(sizing.getByTestId("buy-block")).toHaveText(reason);
  await expect(sizing.getByRole("button", { name: /ape \(capped\), not offered/ })).toBeDisabled();
  await expect(sizing.getByRole("button", { name: /^ape \$[\d,.]+ \(capped\)$/ })).toHaveCount(0);
});
