// Real browser E2E smoke test for Shimming Toolbox.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots and exposes shared imaging workspace", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#controls")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("/");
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
  await page.goto("/");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("real 3T human brain example runs dynamic B0 shimming, renders report plots, and exports valid artifacts", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("/");

  await selectExample(page, examples[0].id);
  await expect(page.locator("#fileInfo")).toContainText(examples[0].files[0].name, { timeout: 60000 });
  await expect(page.locator("#targetInfo")).toContainText(examples[0].files[1].name, { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("B0 shimming complete", { timeout: 90000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  // Switch to Report tab and verify before/after tables and slice-by-slice SVG plots
  await page.locator(".nd-view-tab", { hasText: "Report" }).click();
  await expect(page.locator("#report")).toBeVisible();
  await expect(page.locator("#report svg.nd-chart[role='img']")).toHaveCount(3);
  await expect(page.locator("#report .nd-chart-legend svg.nd-chart")).toHaveCount(4);
  await expect(page.locator("#report table.nd-data-table")).toHaveCount(3);

  // Download shimmed NIfTI and verify valid gzipped NIfTI-1
  const [niftiDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="shimmed_b0_masked"] .nd-download-btn').click(),
  ]);
  expect(niftiDl.suggestedFilename()).toBe("shimmed_b0_masked.nii.gz");
  const niftiRaw = gunzipSync(await readFile(await niftiDl.path()));
  expect(niftiRaw.readInt32LE(0)).toBe(348);

  // Download JSON and verify B0 RMSE improved significantly
  const [jsonDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="coefficients_json"] .nd-download-btn').click(),
  ]);
  const parsed = JSON.parse(await readFile(await jsonDl.path(), "utf8"));
  expect(parsed.schema).toBe("neurodesk.shim-toolbox.v1");
  expect(parsed.channels).toHaveLength(9);
  expect(parsed.metrics.overall.shimmed.rmse).toBeLessThan(parsed.metrics.overall.unshimmed.rmse);

  // Download Shimming Toolbox TXT format and verify 33 slices
  const [txtDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="coefficients_txt"] .nd-download-btn').click(),
  ]);
  const txtLines = (await readFile(await txtDl.path(), "utf8")).trim().split("\n");
  expect(txtLines).toHaveLength(33);
});

test("failed example download can retry and succeed", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  let attempts = 0;
  await page.route(example.files[0].url, (route) => {
    attempts += 1;
    if (attempts === 1) {
      return route.fulfill({ status: 503, body: "" });
    }
    return route.continue();
  });

  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();

  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60000 });
  expect(attempts).toBe(2);
});

test("cancelling example download prevents late commit and allows retry", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  let releaseRoute;
  let blockedOnce = false;
  await page.route(example.files[0].url, async (route) => {
    if (!blockedOnce) {
      blockedOnce = true;
      await new Promise((resolve) => {
        releaseRoute = resolve;
      });
      await route.abort();
      return;
    }
    await route.continue();
  });

  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "loading");
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  releaseRoute?.();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();

  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60000 });
});
