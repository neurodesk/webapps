import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = [...regressionFixtures('primer-check'), ...JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"))];

test("pinned synthetic PCR template predicts 420 bp amplicon, shows structures, and downloads FASTA", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pcr-template.fasta", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Primers checked · 1 amplicon(s) · 420 bp", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Hairpins & Dimers", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "QC Report", exact: true }).click();
  await expect(page.locator("#report")).toContainText("420");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Predicted amplicons (FASTA)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const fasta = readFileSync(await dl.path(), "utf8");
  expect(fasta).toContain("len=420");
  const seqLine = fasta.trim().split("\n")[1] ?? "";
  expect(seqLine.length).toBe(420);
});

test("real pUC19 M77789.2 example auto-populates M13 primers and predicts 103 bp MCS amplicon", async ({ page }) => {
  const realExample = examples[1];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(realExample.id);
  await expect(page.locator("#fileInfo")).toContainText("puc19-M77789.gb", { timeout: 60000 });
  await expect(page.locator("#fwdPrimer")).toHaveValue("GTAAAACGACGGCCAGT");
  await expect(page.locator("#revPrimer")).toHaveValue("CAGGAAACAGCTATGAC");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("1 amplicon(s) · 103 bp", { timeout: 60000 });

  // Switching back to the synthetic example restores default synthetic primers cleanly
  await addRegressionFixture(page, examples[0]);
  await page.locator("select[data-neurodesk-example]").selectOption(examples[0].id);
  await expect(page.locator("#fileInfo")).toContainText(examples[0].files[0].name, { timeout: 60000 });
  await expect(page.locator("#fwdPrimer")).not.toHaveValue("GTAAAACGACGGCCAGT");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("1 amplicon(s) · 420 bp", { timeout: 60000 });
});
