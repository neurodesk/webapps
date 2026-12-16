import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = [...regressionFixtures('variant-effects'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];

test("pinned VEP VCF summarizes consequences, switches to Top Genes, and downloads CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-vep.vcf.gz", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Effects ready · 16 matched · 3 HIGH · 6 MODERATE", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Top Genes", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Variants", exact: true }).click();
  await expect(page.locator("#report")).toContainText("stop_gained");
  await expect(page.locator("#report")).toContainText("TP53");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Annotated variants (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("HIGH,stop_gained,TP53");
});

test("real Ensembl GRCh38 TP53 VEP VCF resets stale filters, decodes 195 variants, and switches back", async ({ page }) => {
  const realExample = examples.find((e) => e.id === "real-tp53-ensembl-vep");
  await page.goto("./");
  await page.locator("#geneQuery").fill("BRCA1");
  await page.locator("#passOnly").check();
  await page.locator("select[data-neurodesk-example]").selectOption(realExample.id);
  await expect(page.locator("#fileInfo")).toContainText("tp53-ensembl-grch38-vep.vcf.gz", { timeout: 60000 });
  await expect(page.locator("#geneQuery")).toHaveValue("");
  await expect(page.locator("#passOnly")).not.toBeChecked();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Effects ready · 195 matched · 48 HIGH · 39 MODERATE", { timeout: 60000 });

  await addRegressionFixture(page, examples[0]);
  await page.locator("select[data-neurodesk-example]").selectOption(examples[0].id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-vep.vcf.gz", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Effects ready · 16 matched · 3 HIGH · 6 MODERATE", { timeout: 60000 });
});
