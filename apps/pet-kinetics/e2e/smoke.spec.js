// Real browser smoke test. Proves the deployed contract that Node tests cannot:
// cross-origin isolation, worker loading, app boot, and multi-model kinetic fitting.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(
    page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })
  ).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

analysisBrowserTests(test, automation.app, examples[0]);

test("switches between SRTM2, LoganRef, and PatlakRef with model-specific artifacts and plots", async ({ page }) => {
  test.setTimeout(180000);
  await page.goto("./");
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120000,
  });

  // SRTM2 (auto k2')
  await page.locator("#model").selectOption("SRTM2");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });
  await expect(page.locator('#resultList [data-stage="bp_nd"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="r1"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="dvr"]')).toHaveCount(0);
  await expect(page.locator('#resultList [data-stage="ki_ref"]')).toHaveCount(0);
  await expect(page.locator('select[aria-label="Choose plot"] option')).toHaveCount(3);

  // LoganRef (switches artifacts cleanly; invalidates previous run on select)
  await page.locator("#model").selectOption("LoganRef");
  await expect(page.locator("#report")).toBeHidden();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });
  await expect(page.locator('#resultList [data-stage="dvr"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="bp_nd"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="r1"]')).toHaveCount(0);

  // PatlakRef (irrelevant fixed k2' field is hidden and clearing it earlier must not block PatlakRef)
  await page.locator("#advancedSettings summary").click();
  await page.locator("#k2primeMode").selectOption("fixed");
  await page.locator("#k2prime").fill("");
  await page.locator("#model").selectOption("PatlakRef");
  await expect(page.locator("#k2prime")).toBeHidden();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });
  await expect(page.locator('#resultList [data-stage="ki_ref"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="v0"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="bp_nd"]')).toHaveCount(0);
});
