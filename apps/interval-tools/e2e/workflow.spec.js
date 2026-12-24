import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('interval-tools');

test("pinned synthetic BED tracks compute Jaccard = 0.2414 and download BED", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-track-a.bed", { timeout: 60000 });
  await page.locator("#opSelect").selectOption("jaccard");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Intervals ready · 3 output · 350 bp · Jaccard 0.2414", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Intervals", exact: true }).click();
  await expect(page.locator("#report")).toContainText("0.2414");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Result intervals (BED)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const bed = readFileSync(await dl.path(), "utf8");
  expect(bed).toContain("chr1\t200\t350");
  expect(bed).toContain("chr2\t400\t500");
});
