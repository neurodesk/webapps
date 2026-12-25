import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('sanger-trace');

test("pinned synthetic AB1 example trims to 92 bp, detects mixed peak and ref mismatch, and downloads FASTA", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-sanger.ab1", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Trace ready · 92 trimmed bp · 1 mixed peak(s)", { timeout: 60000 });
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Calls & Alignment", exact: true }).click();
  await expect(page.locator("#report")).toContainText("1 mismatches");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Trimmed sequence (FASTA)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const fasta = readFileSync(await dl.path(), "utf8");
  expect(fasta).toContain(">SYN_AMPLICON_01 trimmed=6..97");
  const seqLine = fasta.trim().split("\n")[1] ?? "";
  expect(seqLine.length).toBe(92);
});
