import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('volcano');

test("pinned synthetic DE table plots Volcano and MA, shows FKBP5, and downloads CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Plot ready · 5 up · 4 down", { timeout: 60000 });

  await expect(page.locator("#canvas")).toHaveAttribute("data-plot-mode", "volcano");
  const box = await page.locator("#canvas").boundingBox();
  const idleSecondary = await page.locator("#viewerSecondary").textContent();
  let sawHover = false;
  for (let gx = 1; gx <= 19 && !sawHover; gx++) {
    for (let gy = 1; gy <= 14 && !sawHover; gy++) {
      await page.mouse.move(box.x + (box.width * gx) / 20, box.y + (box.height * gy) / 15);
      const txt = await page.locator("#viewerSecondary").textContent();
      if (txt && txt.includes("log2FC") && txt !== idleSecondary) sawHover = true;
    }
  }
  expect(sawHover).toBe(true);
  await page.mouse.move(0, 0);
  await expect(page.locator("#viewerSecondary")).toHaveText(idleSecondary);

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "MA", exact: true }).click();
  await expect(page.locator("#canvas")).toHaveAttribute("data-plot-mode", "ma");
  await expect(page.locator("#viewerPrimary")).toContainText("MA ·");
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Hits Table", exact: true }).click();
  await expect(page.locator("#report")).toContainText("FKBP5");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Significant hits (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("FKBP5,up,");
});
