import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = regressionFixtures('seq-align');

test("pinned synthetic protein MSA renders alignment, shows identity matrix, and downloads consensus FASTA", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-kinase-msa.afa", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Alignment ready · 6 seqs × 60 cols", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Identity Matrix", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Summary", exact: true }).click();
  await expect(page.locator("#report")).toContainText("Human_KIN1");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Consensus sequence (FASTA)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const fasta = readFileSync(await dl.path(), "utf8");
  expect(fasta).toContain(">synthetic-kinase-msa_consensus");
  const seqLine = fasta.trim().split("\n")[1] ?? "";
  expect(seqLine.length).toBe(60);
});
