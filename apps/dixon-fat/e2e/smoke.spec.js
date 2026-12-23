// Real browser smoke test for Dixon Fat.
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

test("switches modes, hides irrelevant inputs/settings, validates guards, and clears phase cleanly", async ({ page }) => {
  test.setTimeout(180000);
  await page.goto("./");
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120000,
  });

  // Complex mode shows phase input and hides fat input; secondary slots are page-drop protected as "mask"
  await expect(page.locator("#phaseSlot")).toBeVisible();
  await expect(page.locator("#fatSlot")).toBeHidden();
  await expect(page.locator("#imageInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#phaseInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#fatInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Switch to magnitude-only mode: hides phase slot, shows fatDominance inside More settings
  await page.locator("#mode").selectOption("multi-echo-mag");
  await expect(page.locator("#phaseSlot")).toBeHidden();
  await page.locator("#advancedSettings summary").click();
  await expect(page.locator("#fatDominance")).toBeVisible();
  await expect(page.locator("#phaseSign")).toBeHidden();
  await expect(page.locator("#spatialSmoothness")).toBeHidden();

  // Single-peak + full-range in magnitude mode is rejected cleanly
  await page.locator("#fatSpectrum").selectOption("single-peak");
  await page.locator("#fatDominance").selectOption("full-range");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("unidentifiable", { timeout: 30000 });

  // Switch back to ISMRM 6-peak + full-range magnitude mode and run to completion
  await page.locator("#fatSpectrum").selectOption("ismrm-6peak");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });
  await expect(page.locator('#resultList [data-stage="fat_fraction"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="r2star"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="off_resonance_hz"]')).toHaveCount(0);
  await expect(page.locator('#resultList [data-stage="valid_mask"]')).toHaveCount(1);

  // Provenance for magnitude mode must NOT record hidden/inactive phase file
  const provWait = page.waitForEvent("download");
  await page.locator('#resultList [data-stage="provenance"] .nd-download-btn').click();
  const provPath = await (await provWait).path();
  const prov = JSON.parse(readFileSync(provPath, "utf8"));
  expect(prov.sources.phase).toBeUndefined();

  // Switch back to complex mode: clearing optional phase removes only phase while keeping primary magnitude intact
  await page.locator("#mode").selectOption("multi-echo-complex");
  await expect(page.locator("#phaseClear")).toBeVisible();
  await page.locator("#phaseClear").click();
  await expect(page.locator("#phaseClear")).toBeHidden();
  await expect(page.locator("#phaseFiles")).toBeHidden();
  await expect(page.locator("#imageFiles")).toBeVisible();
  await expect(page.locator("#runButton")).toBeEnabled();
});
