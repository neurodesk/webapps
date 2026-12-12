import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned PAF renders dotplot, switches to Synteny Ribbons, and downloads blocks TSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-synteny.paf", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Synteny ready · 7 blocks", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Synteny Ribbons", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Blocks", exact: true }).click();
  await expect(page.locator("#report")).toContainText("chr1");
  await expect(page.locator("#report")).toContainText("qry2");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Filtered blocks (TSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const tsv = readFileSync(await dl.path(), "utf8");
  expect(tsv).toContain("qry1\t1000000\t370000\t620000\t-\tchr1");
});
