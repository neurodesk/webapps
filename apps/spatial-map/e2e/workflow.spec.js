import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned spatial section maps 144 spots, computes Moran I, and downloads spatial genes CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-tissue-spots.tsv", { timeout: 60000 });
  await expect(page.locator("#countsInfo")).toContainText("synthetic-tissue-expr.tsv");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Spatial ready · 144 spots", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Domain Summary", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Spatial Genes", exact: true }).click();
  await expect(page.locator("#report")).toContainText("White_Matter");
  await expect(page.locator("#report")).toContainText("MBP");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Spatial genes (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("MBP,");
  expect(csv).toContain("GAD1,");
});
