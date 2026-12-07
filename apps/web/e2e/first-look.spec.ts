import { expect, test } from "@playwright/test";

// Fixtures mode: the first look answers with an invented pool (wall clock, 23 min old). A mint ending in "pump" is
// shown on the pump.fun bonding curve; the system-program address has no pool at all.
const FRESH = "8vGkqzY3x7HnXk2C4b9Tq7m5Lw1aZpRrT6uVdJ3eS5Nf";
const CURVE = "9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump";
const NO_POOL = "11111111111111111111111111111111";

test("an unknown fresh token gets a first look, not a dead end", async ({ page }) => {
  await page.goto(`/t/${FRESH}`);
  const card = page.getByRole("region", { name: "what we can see right now" });
  await expect(card).toBeVisible();
  await expect(card.getByText("first look · not a forecast")).toBeVisible();
  await expect(card.getByText("synthetic demo pool")).toBeVisible();
  await expect(card.getByText(/^2[34] min$/)).toBeVisible();
  await expect(card.getByTestId("first-look-verdict")).toContainText(
    /first forecast at \d\d:\d\d UTC \(hour 1\) if it passes/,
  );
  await expect(card.getByTestId("check-age")).toContainText("waiting");
  await expect(card.getByTestId("check-dex")).toContainText("pass");
  await expect(card.getByTestId("check-activity")).toContainText(/about \d+ trades/);
  await expect(card.getByTestId("first-look-base-rate")).toContainText("not a forecast for this token");
  // demo pack has no resolved hour-1 records: no rate, so no estimate tag either
  await expect(card.getByTestId("first-look-base-rate")).toContainText("n = 0");
  await expect(card.getByTestId("first-look-base-rate")).not.toContainText("Rug Actuary estimate");
  await expect(card.getByTestId("first-look-not-committed")).toContainText("not in the track record");
  await expect(card.getByText("Data provided by CoinGecko")).toBeVisible();
  // no death odds on a first look
  await expect(page.getByText(/chance it's dead/)).toHaveCount(0);
  // refresh is manual and throttled to once a minute
  await expect(card.getByRole("button", { name: /refresh in \d+ s/ })).toBeDisabled();
  // the coverage notice sits next to it and names the conditions
  await expect(page.getByText("never seen this one")).toBeVisible();
  await expect(page.getByText(/quoted in SOL, USDC or a tokenized stock/).first()).toBeVisible();

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});

test("a token still on the pump.fun bonding curve is out of DEX scope, honestly", async ({ page }) => {
  await page.goto(`/t/${CURVE}`);
  const card = page.getByRole("region", { name: "what we can see right now" });
  await expect(card.getByTestId("first-look-verdict")).toContainText(
    "we only forecast PumpSwap and Meteora DAMM v2 pools.",
  );
  await expect(card.getByTestId("check-dex")).toContainText("fail");
  await expect(card.getByText("pump.fun bonding curve", { exact: true })).toBeVisible();
});

test("no pool anywhere: only the coverage notice", async ({ page }) => {
  await page.goto(`/t/${NO_POOL}`);
  await expect(page.getByText("never seen this one")).toBeVisible();
  await expect(page.getByText("CoinGecko lists no Solana pool for this token yet either.")).toBeVisible();
  await expect(page.getByRole("region", { name: "what we can see right now" })).toHaveCount(0);
});

test("budget and error states say what to do next", async ({ page }) => {
  await page.route("**/first-look", (r) =>
    r.fulfill({
      status: 503,
      json: { error: { code: "budget", message: "Today's first looks are used up (CoinGecko credit budget)." } },
    }),
  );
  await page.goto(`/t/${FRESH}`);
  await expect(page.getByRole("alert")).toContainText("out of first looks for today");
  await expect(page.getByRole("button", { name: "try again" })).toBeVisible();
});

test("loading shows a skeleton", async ({ page }) => {
  await page.route("**/first-look", async (r) => {
    await new Promise((res) => setTimeout(res, 600));
    await r.continue();
  });
  await page.goto(`/t/${FRESH}`);
  await expect(page.getByRole("status", { name: "Loading the first look" })).toBeVisible();
  await expect(page.getByRole("region", { name: "what we can see right now" })).toBeVisible();
});
