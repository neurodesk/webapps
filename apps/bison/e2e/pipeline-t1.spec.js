// The T1-only BISON pipeline in the browser: registration, denoising, N4 and the forest,
// with the model files from their pinned URLs. Split from pipeline-t1-flair.spec.js so
// the two @heavy runs balance across BISON's two browser-e2e shards.
import { test, expect } from "@playwright/test";
import { checkDownloads, examples, runExample, RUN_TIMEOUT, SLUGS } from "./pipeline-helpers.mjs";

test("the T1 example segments into 8 classes on the T1 grid, and a second run cancels", { tag: '@heavy' }, async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT);
  await runExample(page, examples[0], "Segmentation complete · 8 classes");
  await expect(page.locator("#classLegend .nd-legend-item")).toHaveCount(8);
  await checkDownloads(page, examples[0], SLUGS);

  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText(/Registering T1 to the template \(affine\)/, { timeout: 300000 });
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Segmentation cancelled");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#resultList .nd-download-btn")).toHaveCount(1);
});
