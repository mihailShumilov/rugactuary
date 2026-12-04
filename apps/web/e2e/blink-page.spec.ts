import { expect, test } from "@playwright/test";
import pack from "../../../fixtures/web/token-pack.json" with { type: "json" };
import { installMockWallet } from "./mock-wallet";

/** First-party Blink preview (/blink/:mint) against the fixtures-mode Worker. */
const demo = pack.demo;

test("in-scope token: card from the Action GET, buttons, the fixtures POST refusal shown cleanly", async ({ page }) => {
  await installMockWallet(page);
  const get = page.waitForResponse((r) => r.url().endsWith(`/api/actions/size/${demo.trained}`));
  // Direct load of /blink/* serves the SPA shell.
  const res = await page.goto(`/blink/${demo.trained}`);
  expect(res?.status()).toBe(200);
  expect((await get).status()).toBe(200);

  await expect(page.getByRole("heading", { level: 1, name: "blink preview" })).toBeVisible();
  const card = page.getByRole("region", { name: "Blink" });
  await expect(card.getByRole("heading", { name: /^Rug Actuary · D1Lw…ouYs/ })).toBeVisible();
  await expect(card.getByText(/Rug Actuary estimate, not financial advice/)).toBeVisible();
  await expect(card.getByRole("img", { name: /^odds card: Rug Actuary/ })).toBeVisible();
  await expect(
    page.getByText(/rendered by .+ from its public Solana Action; any Blink client reads the same endpoint/),
  ).toBeVisible();
  await expect(page.getByText(`solana-action:http://localhost:5173/api/actions/size/${demo.trained}`)).toBeVisible();

  const ten = card.getByRole("button", { name: /^\$10 max loss if it dies · ape \$10\.00 \(capped\)$/ });
  await expect(ten).toBeDisabled(); // no wallet connected yet
  await card.getByRole("button", { name: "use this blink with a wallet" }).click();
  await card.getByRole("button", { name: "connect mock wallet" }).click();
  await expect(card.getByText(/^connected/)).toBeVisible();
  await expect(ten).toBeEnabled();

  const post = page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("budget=10"));
  await ten.click();
  expect((await post).status()).toBe(422);
  await expect(card.getByRole("alert")).toContainText(/^fixtures: no transaction/);
  expect(await page.evaluate(() => (window as unknown as { __signRequests: number }).__signRequests)).toBe(0);
});

test("custom amount: placeholders filled and URL-encoded, required input validated", async ({ page }) => {
  await installMockWallet(page);
  await page.goto(`/blink/${demo.trained}`);
  const card = page.getByRole("region", { name: "Blink" });
  await card.getByRole("button", { name: "use this blink with a wallet" }).click();
  await card.getByRole("button", { name: "connect mock wallet" }).click();
  const form = card.getByRole("form", { name: "ape (capped), custom amount" });
  await form.getByRole("button", { name: "ape (capped)" }).click();
  await expect(form.getByRole("alert")).toContainText("required");

  await form.getByLabel(/^max I can lose if it dies/).fill("12.5");
  const post = page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/api/actions/size/"));
  await form.getByRole("button", { name: "ape (capped)" }).click();
  const req = await post;
  expect(new URL(req.url()).search).toBe("?budget=12.5&avg_loss=");
  expect(req.postDataJSON()).toEqual({ account: expect.any(String) });
  await expect(card.getByRole("alert")).toContainText(/^fixtures: no transaction/);
});

test("base-rate token: disabled action with its error, no wallet code", async ({ page }) => {
  await installMockWallet(page);
  await page.goto(`/blink/${demo.baserate}`);
  const card = page.getByRole("region", { name: "Blink" });
  await expect(card.getByRole("alert")).toContainText("sizing available with the first trained model");
  await expect(card.getByRole("button", { name: "ape (capped)" })).toBeDisabled();
  await expect(card.getByRole("button", { name: /^connect/ })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "use this blink with a wallet" })).toHaveCount(0);
});

test("out-of-scope token: disabled with the scope error", async ({ page }) => {
  await page.goto(`/blink/${demo.out_of_scope}`);
  const card = page.getByRole("region", { name: "Blink" });
  await expect(card.getByRole("alert")).toContainText("outside model scope");
  await expect(card.getByRole("button", { name: "ape (capped)" })).toBeDisabled();
});

test("/blink: mint input goes to the preview; junk is rejected", async ({ page }) => {
  await page.goto("/blink");
  await page.getByLabel("paste a solana token address").fill("nope");
  await page.getByRole("button", { name: "show the blink" }).click();
  await expect(page.getByRole("alert")).toContainText("doesn't look like a solana address");
  await page.getByLabel("paste a solana token address").fill(demo.trained);
  await page.getByRole("button", { name: "show the blink" }).click();
  await expect(page).toHaveURL(new RegExp(`/blink/${demo.trained}$`));
  await expect(
    page.getByRole("region", { name: "Blink" }).getByRole("heading", { name: /^Rug Actuary/ }),
  ).toBeVisible();
});

test("token page links to its Blink preview", async ({ page }) => {
  await page.goto(`/t/${demo.trained}`);
  await page.getByRole("link", { name: "see it as a blink" }).click();
  await expect(page).toHaveURL(new RegExp(`/blink/${demo.trained}$`));
});
