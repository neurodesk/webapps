import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned synthetic BAM+BAI+BED computes exact target coverage and downloads CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-panel.bam", { timeout: 60000 });
  await expect(page.locator("#targetInfo")).toContainText("synthetic-targets.bed");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Coverage ready · mean 23.2× · ≥20× 63.6%", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Breadth Curve", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Summary", exact: true }).click();
  await expect(page.locator("#report")).toContainText("SYN1_exon1");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Coverage table (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("SYN1_exon1,chr1,400,1200,800,240,30.0000");
});
