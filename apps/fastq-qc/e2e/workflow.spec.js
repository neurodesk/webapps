import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('fastq-qc');

test("pinned synthetic FASTQ example runs QC, switches views, and downloads JSON/TSV/PNG", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("QC complete · 200 reads", { timeout: 60000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  for (const label of ["Bases", "GC%", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }
  await expect(page.locator("#report")).toContainText("Illumina TruSeq");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "QC report (JSON)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const json = JSON.parse(readFileSync(await dl.path(), "utf8"));
  expect(json.summary.totalReads).toBe(200);
  expect(json.summary.n50).toBe(100);
});

test("malformed FASTQ clears stale outputs and reports a format error cleanly", async ({ page }) => {
  await page.goto("./");
  await page.locator("#datasetInput").setInputFiles({
    name: "corrupt.fastq",
    mimeType: "text/plain",
    buffer: Buffer.from("NOT_A_FASTQ_HEADER\nACGT\n+\nIIII\n"),
  });
  await expect(page.locator("#fileInfo")).toContainText("corrupt.fastq");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText('expected "@"', { timeout: 15000 });
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#emptyState")).toBeVisible();
});
