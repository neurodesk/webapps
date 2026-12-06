// The T1 + FLAIR BISON pipeline in the browser: registration, denoising, N4 and the WMH forest,
// with the model files from their pinned URLs. Split from pipeline-t1.spec.js so the two @heavy
// runs balance across BISON's two browser-e2e shards.
import { test, expect } from "@playwright/test";
import { checkDownloads, examples, runExample, RUN_TIMEOUT, SLUGS } from "./pipeline-helpers.mjs";

test("the T1 + FLAIR example segments into 9 classes, with white matter hyperintensities", { tag: '@heavy' }, async ({ page }) => {
  test.setTimeout(RUN_TIMEOUT);
  await runExample(page, examples[1], "Segmentation complete · 9 classes with WMH");
  await expect(page.locator("#classLegend .nd-legend-item")).toHaveCount(9);
  await checkDownloads(page, examples[1], [...SLUGS, "wmh"]);
});
