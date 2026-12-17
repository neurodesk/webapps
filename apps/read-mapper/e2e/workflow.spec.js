import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = [...regressionFixtures('read-mapper'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];

test("pinned synthetic amplicon maps 112/120 reads and downloads SAM and BAM", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-reads.fastq", { timeout: 60000 });
  await expect(page.locator("#refInfo")).toContainText("synthetic-amplicon.fasta");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Mapped 112 / 120 reads", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Identity / MAPQ", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Alignments", exact: true }).click();
  await expect(page.locator("#report")).toContainText("syn_amplicon_1");

  const pendingSam = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Alignments (SAM)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dlSam = await pendingSam;
  const sam = readFileSync(await dlSam.path(), "utf8");
  expect(sam).toContain("@HD\tVN:1.6\tSO:coordinate");
  expect(sam).toContain("syn_amplicon_1");

  const pendingBam = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Aligned reads (BAM)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dlBam = await pendingBam;
  const bamBytes = readFileSync(await dlBam.path());
  expect(bamBytes[0]).toBe(0x1f);
  expect(bamBytes[1]).toBe(0x8b);

  const pendingBai = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "BAM index (BAI)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dlBai = await pendingBai;
  const baiBytes = readFileSync(await dlBai.path());
  expect(baiBytes.subarray(0, 4).toString("latin1")).toBe("BAI\x01");

  // Verify BAM+BAI handoff buttons appear for Coverage QC and Genome Tracks
  await expect(page.locator('#handoffActions button[data-handoff-target="coverage-qc"]')).toBeVisible();
  await expect(page.locator('#handoffActions button[data-handoff-target="genome-tracks"]')).toBeVisible();
});

test("real SARS-CoV-2 SRR11140744 MiSeq example maps 356/400 reads onto NC_045512.2", async ({ page }) => {
  const realExample = examples[1];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(realExample.id);
  await expect(page.locator("#fileInfo")).toContainText("srr11140744-sars2-400reads.fastq", { timeout: 60000 });
  await expect(page.locator("#refInfo")).toContainText("sars2-NC_045512.2.fasta");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Mapped 356 / 400 reads", { timeout: 60000 });
});
