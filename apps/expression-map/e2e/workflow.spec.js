import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = regressionFixtures('expression-map');

test("pinned synthetic expression matrix clusters samples, shows PCA, and downloads CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-counts.tsv", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Expression ready · 60 genes · 8 samples", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Sample PCA", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Loadings", exact: true }).click();
  await expect(page.locator("#report")).toContainText("CTRL_1");
  await expect(page.locator("#report")).toContainText("Treated");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Sample PCA scores (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("CTRL_1,Control");
  expect(csv).toContain("TREAT_1,Treated");
});

test("dropping a .tsv count matrix on the page routes to the primary dataset input and Undo restores paired example files", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-counts.tsv", { timeout: 60000 });
  await expect(page.locator("#metaInfo")).toContainText("synthetic-samples.tsv");

  const matrix = "gene\tS1\tS2\tS3\nG1\t10\t200\t300\nG2\t300\t15\t25\n";
  await page.evaluate((text) => {
    const dt = new DataTransfer();
    dt.items.add(new File([text], "counts.tsv", { type: "text/tab-separated-values" }));
    window.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, matrix);
  await expect(page.locator("#fileInfo")).toContainText("counts.tsv");
  await expect(page.locator("#metaInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("#fileInfo")).toContainText("synthetic-counts.tsv");
  await expect(page.locator("#metaInfo")).toContainText("synthetic-samples.tsv");

  // Dropping a second user matrix after Undo must still clear the restored example metadata
  await page.evaluate((text) => {
    const dt = new DataTransfer();
    dt.items.add(new File([text], "counts2.tsv", { type: "text/tab-separated-values" }));
    window.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, matrix);
  await expect(page.locator("#fileInfo")).toContainText("counts2.tsv");
  await expect(page.locator("#metaInfo")).toBeHidden();
});
