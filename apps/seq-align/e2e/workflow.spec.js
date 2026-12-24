import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('seq-align');

test("pinned synthetic protein MSA renders alignment, shows identity matrix, and downloads consensus FASTA", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-kinase-msa.afa", { timeout: 60000 });
  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#canvas")).toBeVisible();
  await expect(page.locator("#prevWindowBtn")).toBeDisabled();
  await expect(page.locator("#nextWindowBtn")).toBeDisabled();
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

test("window navigation updates windowStart on wide alignments, disables on short alignments, and resets on file change", async ({ page }) => {
  await page.goto("./");
  const wideMsa = [
    ">seq1",
    "ACGTACGTAC".repeat(10),
    ">seq2",
    "ACGTTCGTAC".repeat(10),
    ">seq3",
    "ACGTACGAAC".repeat(10),
  ].join("\n") + "\n";

  await page.locator("#datasetInput").setInputFiles({
    name: "wide.afa",
    mimeType: "text/plain",
    buffer: Buffer.from(wideMsa, "utf8"),
  });

  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#canvas")).toBeVisible();
  await expect(page.locator("#windowStart")).toHaveValue("1");
  await expect(page.locator("#prevWindowBtn")).toBeDisabled();
  await expect(page.locator("#nextWindowBtn")).toBeEnabled();

  await page.locator("#nextWindowBtn").click();
  await expect(page.locator("#windowStart")).toHaveValue("31");
  await expect(page.locator("#prevWindowBtn")).toBeEnabled();
  await expect(page.locator("#nextWindowBtn")).toBeEnabled();

  await page.locator("#nextWindowBtn").click();
  await expect(page.locator("#windowStart")).toHaveValue("41");
  await expect(page.locator("#prevWindowBtn")).toBeEnabled();
  await expect(page.locator("#nextWindowBtn")).toBeDisabled();

  await page.locator("#prevWindowBtn").click();
  await expect(page.locator("#windowStart")).toHaveValue("11");
  await expect(page.locator("#prevWindowBtn")).toBeEnabled();
  await expect(page.locator("#nextWindowBtn")).toBeEnabled();

  const shortMsa = [
    ">short1",
    "ACGTACGTAC".repeat(4),
    ">short2",
    "ACGTTCGTAC".repeat(4),
  ].join("\n") + "\n";

  await page.locator("#datasetInput").setInputFiles({
    name: "short.afa",
    mimeType: "text/plain",
    buffer: Buffer.from(shortMsa, "utf8"),
  });

  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#canvas")).toBeVisible();
  await expect(page.locator("#windowStart")).toHaveValue("1");
  await expect(page.locator("#prevWindowBtn")).toBeDisabled();
  await expect(page.locator("#nextWindowBtn")).toBeDisabled();
});
