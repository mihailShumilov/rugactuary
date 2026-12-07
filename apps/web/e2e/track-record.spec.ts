import { expect, test } from "@playwright/test";

test.describe("/track-record (fixtures mode)", () => {
  test("shows batches, protocol memo, per-head metrics and honesty states", async ({ page }) => {
    await page.goto("/track-record");
    await expect(page.getByRole("heading", { level: 1, name: "Track record" })).toBeVisible();
    await expect(page.getByText("Synthetic fixture data.")).toBeVisible();

    // Protocol memo card; fixtures mode has synthetic signatures, so no explorer link
    const protocol = page.locator("div", { has: page.getByRole("heading", { name: "Protocol P1 commitment" }) }).last();
    await expect(protocol.getByText(/^RA1\|protocol\|/)).toBeVisible();
    await expect(protocol.getByRole("link", { name: /Solscan/ })).toHaveCount(0);

    // Synthetic data: the banner is at the top and there is no verify command (it would fail against fixtures)
    await expect(page.getByRole("status").filter({ hasText: "synthetic demo data" })).toBeVisible();
    await expect(page.getByRole("figure", { name: "verify command" })).toHaveCount(0);
    await expect(page.getByText(/Not available in the synthetic demo/)).toBeVisible();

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
    await expect(page.getByText("Binned ECE is bootstrap-biased; interval not shown.").first()).toBeVisible();
    await expect(page.getByText("Baseline C").first()).toBeVisible();
    await expect(page.getByText("No validation fold (baseline A model)").first()).toBeVisible();
    // The confirmatory verdict is stored once by the engine; before then the page says when it runs
    const confirmatory = page.getByRole("region", { name: "Pre-registered confirmatory test (protocol P1 §7)" });
    await expect(confirmatory.getByText(/runs once at 2026-12-15/)).toBeVisible();
    await expect(confirmatory.getByText(/Estimates and intervals: nightly run of/)).toBeVisible();
    // Scrollable tables are keyboard-focusable regions
    await expect(page.getByRole("region", { name: "On-chain batches, scrollable" })).toHaveAttribute("tabindex", "0");

    // Batches table with Solscan links and paging
    const table = page.getByRole("table", { name: "On-chain batches, newest first" });
    await expect(table.getByRole("row")).toHaveCount(21);
    await page.getByRole("button", { name: "Load older batches" }).click();
    await expect(table.getByRole("row")).toHaveCount(41);

    // Attribution once (root footer) and estimate labels
    await expect(page.getByRole("link", { name: "Data provided by CoinGecko" })).toHaveCount(1);
    await expect(page.getByRole("link", { name: "Data provided by CoinGecko" })).toBeVisible();
    await expect(page.getByRole("link", { name: "On-chain data provided by GeckoTerminal" })).toBeVisible();
    await expect(page.getByText(/Rug Actuary estimates/).first()).toBeVisible();
  });

  test("before the first commit it collapses to the timeline, the protocol card and the rule once", async ({
    page,
  }) => {
    await page.route("**/api/track-record", async (r) => {
      const res = await r.fetch();
      const body = await res.json();
      body.empty = true;
      body.protocol = null;
      body.latest_commit = null;
      body.totals = { commit_batches: 0, resolve_batches: 0, committed_records: 0, resolved_records: 0 };
      await r.fulfill({ response: res, json: body });
    });
    await page.goto("/track-record");
    await expect(page.getByRole("region", { name: "what happens next" }).getByRole("listitem")).toHaveCount(4);
    await expect(page.getByRole("heading", { name: "Protocol P1 commitment" })).toHaveCount(0); // folded while there is no memo
    // The confirmatory rule appears once, and none of the empty per-head, validation or batch sections
    await expect(page.getByText(/The confirmatory test runs once at/)).toHaveCount(1);
    await expect(page.getByRole("heading", { name: /^P\(dead at/ })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Out-of-sample validation" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "On-chain batches" })).toHaveCount(0);
    await expect(page.getByText("No outcomes yet")).toHaveCount(0);
  });

  test("skip reasons use one plain label map, with the code only when it adds something", async ({ page }) => {
    await page.goto("/track-record");
    const skips = page.getByRole("heading", { name: "Decision points without a committed forecast" }).locator("..");
    await expect(skips.getByText("Snapshot failed")).toBeVisible();
    await expect(skips.getByText("Trades cap")).toBeVisible();
    await expect(skips.getByText("Pool reserve below $25,000")).toBeVisible();
    await expect(skips.getByText("Fewer than 20 trades in the last 6 hours")).toBeVisible();
    // No raw code echoed next to a label that is the code itself, no vocabulary outside the engine's
    await expect(skips.getByText(/reserve_below_min|activity_below_min/)).toHaveCount(0);
    await expect(page.getByText("No forecast: snapshot_error")).toHaveCount(0);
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

  test("few distinct stated probabilities: a table with Wilson intervals replaces the stacked diagram", async ({
    page,
  }) => {
    await page.route("**/api/track-record", async (r) => {
      const res = await r.fetch();
      const body = await res.json();
      const stack = (node: unknown): void => {
        if (Array.isArray(node)) {
          node.forEach(stack);
          return;
        }
        if (node && typeof node === "object") {
          const o = node as Record<string, unknown>;
          if (Array.isArray(o.reliability))
            o.reliability = [0, 1, 2, 3].map(() => ({ n: 100, mean_p: 0.6, mean_y: 0.5, lo: null, hi: null }));
          Object.values(o).forEach(stack);
        }
      };
      stack(body);
      await r.fulfill({ response: res, json: body });
    });
    await page.goto("/track-record");
    const table = page.getByTestId("reliability-table").first();
    await expect(table).toBeVisible();
    await expect(table).toContainText("Wilson 95% interval");
    await expect(table).toContainText(/a constant at the observed rate scores Brier 0\.250/);
    await expect(page.getByText("perfect calibration")).toHaveCount(0);
  });
});
