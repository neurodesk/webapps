import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('tree-view');

test("pinned synthetic Newick tree renders, reroots at midpoint, switches to radial, and downloads Newick", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-vertebrates.nwk", { timeout: 60000 });
  await page.locator("#rootingSelect").selectOption("midpoint");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Tree ready · 10 tips · midpoint rooting", { timeout: 60000 });

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Radial", exact: true }).click();
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Tips Table", exact: true }).click();
  await expect(page.locator("#report")).toContainText("Mammal");
  await expect(page.locator("#report")).toContainText("Nematode");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Rerooted tree (Newick)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const nwk = readFileSync(await dl.path(), "utf8");
  expect(nwk).toContain("Human");
  expect(nwk.trim().endsWith(";")).toBe(true);
});
