import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = [...regressionFixtures('vcf-inspect'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];

test("pinned synthetic BGZF VCF inspects 11 PASS variants with Ts/Tv 2.00 and downloads filtered VCF", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#report")).toBeVisible();
  await expect(page.locator("#report")).toContainText("VCF");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("VCF ready · 11 variants · Ts/Tv 2.00", { timeout: 60000 });
  await expect(page.locator("#report")).toContainText("NA12878_SYN");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  for (const label of ["QUAL", "Depth", "Chroms", "Variants"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Filtered VCF" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const text = readFileSync(await dl.path(), "utf8");
  expect(text).toContain("##genomics_inspect_filter=");
  expect(text).toContain("rs1001");
  expect(text).not.toContain("rs2005");
  const dataLines = text.trim().split("\n").filter((line) => !line.startsWith("#"));
  expect(dataLines.length).toBe(11);
});

test("real GIAB Ashkenazim Trio GRCh38 VCF inspects 2,250 PASS variants and resets filters", async ({ page }) => {
  const realExample = examples.find((e) => e.id === "giab-ashkenazim-trio-grch38");
  await page.goto("./");
  await page.locator("#chromFilter").fill("chr20");
  await page.locator("#minQual").fill("50");
  await page.locator("#minDepth").fill("10");
  await page.locator("select[data-neurodesk-example]").selectOption(realExample.id);
  await expect(page.locator("#fileInfo")).toContainText("giab-hg002-trio-grch38.vcf.gz", { timeout: 60000 });
  await expect(page.locator("#passOnly")).toBeChecked();
  await expect(page.locator("#chromFilter")).toHaveValue("");
  await expect(page.locator("#minQual")).toHaveValue("0");
  await expect(page.locator("#minDepth")).toHaveValue("0");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("VCF ready · 2,250 variants · Ts/Tv 2.63", { timeout: 60000 });

  await addRegressionFixture(page, examples[0]);
  await page.locator("select[data-neurodesk-example]").selectOption(examples[0].id);
  await expect(page.locator("#fileInfo")).toContainText(examples[0].files[0].name, { timeout: 60000 });
  await expect(page.locator("#passOnly")).toBeChecked();
});
