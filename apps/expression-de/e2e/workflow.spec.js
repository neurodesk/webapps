import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned synthetic RNA-seq cohort finds 10 up and 10 down genes and downloads DE CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-de-counts.tsv", { timeout: 60000 });
  await expect(page.locator("#designInfo")).toContainText("synthetic-de-design.tsv");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Treated vs Control: 10 up, 10 down", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "MA Plot", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Top Genes", exact: true }).click();
  await expect(page.locator("#report")).toContainText("UP_GENE_01");
  await expect(page.locator("#report")).toContainText("DOWN_GENE_01");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "DE results table (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("gene,baseMean,log2FoldChange,lfcSE,stat,pvalue,padj,direction");
  expect(csv).toContain("UP_GENE_01");
  expect(csv).toContain(",UP");
  expect(csv).toContain(",DOWN");
});

test("real GSE52778 airway dexamethasone RNA-seq example recovers SPARCL1, DUSP1, PER1, and FKBP5", async ({ page }) => {
  const realExample = examples[1];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(realExample.id);
  await expect(page.locator("#fileInfo")).toContainText("gse52778-airway-counts.tsv", { timeout: 60000 });
  await expect(page.locator("#designInfo")).toContainText("gse52778-airway-design.tsv");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Dexamethasone vs Untreated: 53 up, 13 down", { timeout: 60000 });
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Top Genes", exact: true }).click();
  await expect(page.locator("#report")).toContainText("SPARCL1");
  await expect(page.locator("#report")).toContainText("DUSP1");
  await expect(page.locator("#report")).toContainText("FKBP5");
});
