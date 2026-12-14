// Real browser smoke test. Proves the deployed contract that Node tests cannot:
// cross-origin isolation, worker loading, and app boot. Runs against `vite preview`
// (see playwright.config.js) so it exercises the built, header-served output.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(
    page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })
  ).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  // Threaded ONNX Runtime needs this; asserts the shared isolation policy worked.
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

analysisBrowserTests(test, automation.app, examples[0]);

test("reject an oversized batch and recover with a smaller table", async ({ page }) => {
  await page.goto("./");
  const input = page.locator("#tablesInput");
  await input.evaluate((element) => {
    // Reuse one Blob to exceed the combined limit by one byte without
    // constructing a half-gigabyte buffer in the test runner.
    const piece = new Blob([new Uint8Array(1024 * 1024)]);
    const parts = Array(256).fill(piece);
    const batch = new DataTransfer();
    batch.items.add(new File(parts, "one.csv", { type: "text/csv" }));
    batch.items.add(new File([...parts, "x"], "two.csv", { type: "text/csv" }));
    element.files = batch.files;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const run = page.locator("#runButton");
  const status = page.locator("#statusText");
  await run.click();
  await expect(status).toContainText("512 MiB");
  await expect(page.locator("#resultList .nd-download-btn")).toHaveCount(0);

  await input.setInputFiles({
    name: "small.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("subject,visit,value\nA,1,4\nB,1,6\n"),
  });
  await run.click();
  await expect(status).toHaveText("Analysis complete");
  await expect(page.locator("#report tbody tr")).toHaveCount(1);
  await expect(page.locator("#report tbody td").nth(3)).toHaveText("5");
});
