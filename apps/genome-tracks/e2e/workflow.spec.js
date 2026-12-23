import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = [...regressionFixtures('genome-tracks'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];

test("pinned synthetic chr1 tracks render 3 tracks, zoom cleanly, and download BED", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-genes.gff3", { timeout: 60000 });
  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#canvas")).toBeVisible();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Tracks ready · 3 tracks · 12 features in view", { timeout: 60000 });

  const initialPngDl = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Tracks image (PNG)" }).getByRole("button", { name: "Download", exact: true }).click();
  const initialPng = readFileSync(await (await initialPngDl).path());

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Features", exact: true }).click();
  await expect(page.locator("#report")).toContainText("SYN1");

  // Zoom while viewing Features tab; both BED and downloadable PNG must refresh to the zoomed window
  await page.locator("#zoomInBtn").click();
  await expect(page.locator("#viewerPrimary")).toContainText("2,500 bp");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Region features (BED)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const bed = readFileSync(await dl.path(), "utf8");
  expect(bed).toContain("SYN1_ex2");
  expect(bed).not.toContain("Promoter_SYN1");

  await expect.poll(async () => {
    const pngDl = page.waitForEvent("download");
    await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Tracks image (PNG)" }).getByRole("button", { name: "Download", exact: true }).click();
    const zoomedPng = readFileSync(await (await pngDl).path());
    return !zoomedPng.equals(initialPng);
  }, { timeout: 10000 }).toBe(true);
});

test("pinned indexed BigWig and Tabix VCF tracks load via File.slice random access and zoom cleanly", async ({ page }) => {
  const indexedExample = examples.find((e) => e.id === "synthetic-indexed-chr1");
  await page.goto("./");
  await addRegressionFixture(page, indexedExample);
  await page.locator("select[data-neurodesk-example]").selectOption(indexedExample.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-chip.bw", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Tracks ready · 2 tracks · 5 features in view", { timeout: 60000 });

  await page.locator("#zoomInBtn").click();
  await expect(page.locator("#viewerPrimary")).toContainText("2,500 bp", { timeout: 30000 });
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Features", exact: true }).click();
  await expect(page.locator("#report")).toContainText("rs1003");
});

test("real Ensembl GRCh38 TP53 GFF3 example auto-focuses chr17 locus and renders 818 features", async ({ page }) => {
  const realExample = examples.find((e) => e.id === "real-tp53-grch38-gff3");
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(realExample.id);
  await expect(page.locator("#fileInfo")).toContainText("tp53-grch38-ensembl.gff3", { timeout: 60000 });
  await expect(page.locator("#regionInput")).toHaveValue("17:7661000-7704000");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("818 features in view", { timeout: 60000 });
  await expect(page.locator("#viewerPrimary")).toContainText("17:7,661,000-7,704,000");

  // Switching back to the synthetic example clears the TP53 chr17 region cleanly
  await addRegressionFixture(page, examples[0]);
  await page.locator("select[data-neurodesk-example]").selectOption(examples[0].id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-genes.gff3", { timeout: 60000 });
  await expect(page.locator("#regionInput")).toHaveValue("");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Tracks ready · 3 tracks · 12 features in view", { timeout: 60000 });
});
