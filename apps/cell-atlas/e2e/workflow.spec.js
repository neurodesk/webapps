import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned 10x MatrixMarket dataset clusters cells, renders dotplot, and downloads markers CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("matrix.mtx.gz", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Atlas ready · 120 cells · 3 clusters", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Marker Dotplot", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Clusters", exact: true }).click();
  await expect(page.locator("#report")).toContainText("T_cells");
  await expect(page.locator("#report")).toContainText("B_cells");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Top markers (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("T_cells,");
  expect(csv).toContain("B_cells,");
});
