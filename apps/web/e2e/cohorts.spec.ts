import { expect, test } from "@playwright/test";

test.describe("/cohorts (fixtures mode)", () => {
  test("lists cohorts, draws the shown curve and says why the small one has none", async ({ page }) => {
    await page.goto("/cohorts");
    await expect(page.getByRole("heading", { level: 1, name: "cohorts" })).toBeVisible();
    const table = page.getByRole("table");
    await expect(table.getByRole("row")).toHaveCount(3);
    await expect(table).toContainText("not enough rows yet: 14 of 30");
    await expect(page.getByRole("img", { name: /still alive over time/ })).toBeVisible();
    await expect(page.getByText(/Deaths are dated at the end of the forecast window/)).toBeVisible();
    await expect(page.getByText(/median token in this cohort is dead by 7 d/)).toBeVisible();
    await expect(page.getByText("Rug Actuary estimate").first()).toBeVisible();
  });

  test("honest empty state when every cohort is below the minimum", async ({ page }) => {
    await page.route("**/api/cohorts", async (r) => {
      const res = await r.fetch();
      const body = await res.json();
      body.cohorts = body.cohorts.map((c: { shown: boolean; steps: unknown[] }) => ({ ...c, shown: false, steps: [] }));
      await r.fulfill({ response: res, json: body });
    });
    await page.goto("/cohorts");
    await expect(page.getByRole("heading", { name: "no curve yet" })).toBeVisible();
    await expect(page.getByRole("img", { name: /still alive over time/ })).toHaveCount(0);
  });

  test("shows an error state with retry", async ({ page }) => {
    await page.route("**/api/cohorts", (r) =>
      r.fulfill({ status: 500, json: { error: { code: "internal", message: "x" } } }),
    );
    await page.goto("/cohorts");
    await expect(page.getByRole("alert")).toContainText("Could not load the cohorts");
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  });
});

test("unknown paths show the 404 page and /w/<address> redirects to the wallet view", async ({ page }) => {
  await page.goto("/nope");
  await expect(page.getByRole("heading", { level: 1, name: "nothing here" })).toBeVisible();
  await page.goto("/w/So11111111111111111111111111111111111111112");
  await expect(page).toHaveURL(/\/wallet#So11111111111111111111111111111111111111112$/);
});
