import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned synthetic expression matrix clusters samples, shows PCA, and downloads CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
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
