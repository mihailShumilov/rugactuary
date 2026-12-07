import { expect, test } from "@playwright/test";

const DEMO = {
  trained: "D1Lwiy2FivhQWqSGrAzB1obxFftqvzYwid5XVSBQouYs",
  baserate: "J4apmk1DXYE2YY631fW1T1mD4We5wPPsAb625kvwaTtD",
};

test.describe("home: latest forecasts board (fixtures mode)", () => {
  test("shows the synthetic banner on top, honest copy and the demo tokens, each linking to its report", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByRole("status").filter({ hasText: "synthetic demo data" })).toBeVisible();
    // No calibration claim and no scam-label wording
    const body = (await page.locator("main").textContent()) ?? "";
    expect(body).not.toMatch(/calibrated|gonna rug|rug risk/i);
    await expect(page.getByText(/calibration is published as forecasts resolve/)).toBeVisible();
    await expect(page.getByText(/synthetic forecasts in \d+ demo batches?, nothing on-chain/)).toBeVisible();

    const board = page.getByRole("region", { name: "latest forecasts" });
    await expect(board.getByRole("link")).toHaveCount(4);
    // The SampleHero stays above the board
    const sample = await page.getByText("example numbers, not a live token").boundingBox();
    const boardBox = await board.boundingBox();
    expect(sample?.y ?? 0).toBeLessThan(boardBox?.y ?? 0);

    await expect(board.getByText("Rug Actuary estimate").first()).toBeVisible();
    await expect(board.getByText(/Outside model scope/i)).toBeVisible();
    await board.locator(`a[href="/t/${DEMO.trained}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/t/${DEMO.trained}$`));
    await expect(page.getByRole("heading", { level: 1 })).toContainText("odds this one dies");
  });

  test("shows an error state with retry when the API fails", async ({ page }) => {
    await page.route("**/api/latest", (r) =>
      r.fulfill({ status: 500, json: { error: { code: "internal", message: "x" } } }),
    );
    await page.goto("/");
    await expect(page.getByRole("alert").filter({ hasText: "couldn't load the latest forecasts" })).toBeVisible();
  });

  test("with no forecasts yet it shows one compact timeline, not an empty board or a zero counter", async ({
    page,
  }) => {
    await page.route("**/api/latest", (r) =>
      r.fulfill({
        json: {
          generated_at: 1796688000,
          mode: "live",
          totals: { committed_forecasts: 0, commit_batches: 0 },
          rows: [],
        },
      }),
    );
    await page.route("**/api/track-record", async (r) => {
      const res = await r.fetch();
      const body = await res.json();
      body.empty = true;
      body.protocol = null;
      body.latest_commit = null;
      body.totals = { commit_batches: 0, resolve_batches: 0, committed_records: 0, resolved_records: 0 };
      await r.fulfill({ response: res, json: body });
    });
    await page.goto("/");
    // One compact line on the home page (the full four-step card lives on the track record)
    await expect(page.getByText(/next: protocol memo, then first commit batch/)).toBeVisible();
    await expect(page.getByRole("link", { name: "see the track record →" })).toBeVisible();
    await expect(page.getByRole("region", { name: "what happens next" })).toHaveCount(0);
    await expect(page.getByText(/forecasts committed in 0 batches/)).toHaveCount(0);
    await expect(page.getByRole("region", { name: "latest forecasts" })).toHaveCount(0);
  });

  test("does not shift layout while the board loads (CLS)", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __cls: number };
      w.__cls = 0;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[])
          if (!e.hadRecentInput) w.__cls += e.value;
      }).observe({ type: "layout-shift", buffered: true });
    });
    await page.goto("/");
    await expect(page.getByRole("region", { name: "latest forecasts" }).getByRole("link")).toHaveCount(4);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBeLessThan(0.01);
  });
});
