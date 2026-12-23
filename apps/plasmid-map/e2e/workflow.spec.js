import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = [...regressionFixtures('plasmid-map'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];

test("pinned synthetic pSYN19 plasmid maps features, switches views, and downloads GenBank", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("pSYN19.gb", { timeout: 60000 });
  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#canvas")).toBeVisible();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Map ready · pSYN19 (2,400 bp)", { timeout: 60000 });

  for (const label of ["Linear", "Features & Sites"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }
  await expect(page.locator("#report")).toContainText("EcoRI");
  await expect(page.locator("#report")).toContainText("lacZ_syn");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Annotated GenBank (.gb)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const gb = readFileSync(await dl.path(), "utf8");
  expect(gb).toContain("LOCUS       pSYN19");
});

test("real pUC19 M77789.2 GenBank example maps 2,686 bp circular vector with EcoRI and HindIII sites", async ({ page }) => {
  const realExample = examples[1];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(realExample.id);
  await expect(page.locator("#fileInfo")).toContainText("puc19-M77789.gb", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("2,686 bp", { timeout: 60000 });
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Features & Sites", exact: true }).click();
  await expect(page.locator("#report")).toContainText("EcoRI");
  await expect(page.locator("#report")).toContainText("HindIII");
});

test("linear FASTA sequence previews immediately in Linear mode automatically", async ({ page }) => {
  await page.goto("./");
  const linearFasta = `>linear_amplicon\n${"ATGCTAGCTAGCTAGCATGC".repeat(15)}\n`;
  await page.locator("#datasetInput").setInputFiles({
    name: "linear_amplicon.fasta",
    mimeType: "text/plain",
    buffer: Buffer.from(linearFasta, "utf8"),
  });

  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator("#canvas")).toBeVisible();
  await expect(page.locator("#viewerPrimary")).toContainText("linear_amplicon");
  await expect(page.locator("nd-viewer-toolbar").getByRole("button", { name: "Linear", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("nd-viewer-toolbar").getByRole("button", { name: "Circular", exact: true })).toHaveAttribute("aria-pressed", "false");
});
