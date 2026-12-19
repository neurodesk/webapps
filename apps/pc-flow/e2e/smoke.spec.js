// Real browser E2E smoke test for PC-MRI Flow Quantification.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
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

test("Example 1 (dynamic 4D ROI) and Example 2 (sign-separated auto-detection) compute verified flow and maps", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");

  const picker = page.locator("select[data-neurodesk-example]");
  const state = page.locator("[data-neurodesk-examples]");

  // Example 1: Dynamic 4D carotid ROI with linear background correction
  await picker.selectOption(examples[0].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#vencCmS")).toHaveValue("100");
  await expect(page.locator("#maskFiles")).toBeVisible();
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#report table tbody tr")).toHaveCount(1, { timeout: 60000 });

  const [csvDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  expect(csvDl.suggestedFilename()).toBe("pc-flow_metrics.csv");
  const csvText = await readFile(await csvDl.path(), "utf8");
  const cols = csvText.trim().split("\n")[1].split(",");
  expect(cols[0]).toBe("ROI 1");
  expect(Math.abs(Number(cols[3]) - 227.532)).toBeLessThan(0.05);
  expect(Math.abs(Number(cols[4]) - 13.603)).toBeLessThan(0.01);
  expect(Math.abs(Number(cols[11]) - 66.422)).toBeLessThan(0.05);

  const [velDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="mean_velocity"] .nd-download-btn').click(),
  ]);
  expect(velDl.suggestedFilename()).toBe("pc-flow_mean_velocity.nii");

  // Example 2: Sign-separated multi-vessel auto-detection with aliasing unwrapping
  await picker.selectOption(examples[1].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#unwrapAliasing")).toHaveValue("on");
  await page.locator("#runButton").click();
  await expect(page.locator("#report table tbody tr")).toHaveCount(8, { timeout: 60000 });

  const [autoCsvDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  const autoLines = (await readFile(await autoCsvDl.path(), "utf8")).trim().split("\n").slice(1);
  expect(autoLines.length).toBe(8);
  expect(Math.abs(Number(autoLines[0].split(",")[3]) - -320.418)).toBeLessThan(0.05);
  expect(Math.abs(Number(autoLines[1].split(",")[3]) - 233.849)).toBeLessThan(0.05);
  expect(Math.abs(Number(autoLines[2].split(",")[3]) - 210.479)).toBeLessThan(0.05);
});

test("companion clear preserves example, primary replacement resets VENC, and Undo restores all", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");

  const picker = page.locator("select[data-neurodesk-example]");
  const state = page.locator("[data-neurodesk-examples]");

  await picker.selectOption(examples[0].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#maskFiles")).toBeVisible();
  await expect(page.locator("#vencCmS")).toHaveValue("100");

  // Clearing companion ROI preserves phase, magnitude, and VENC; fast primary replacement immediately clears companions
  await page.locator("#maskClear").click();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#phaseFiles")).toHaveText("neck_pc_velocity.nii.gz");
  await expect(page.locator("#magnitudeFiles")).toHaveText("neck_pc_modulus.nii.gz");
  await expect(page.locator("#vencCmS")).toHaveValue("100");

  // Rapid replacement right after companion clear must NOT be swallowed by replay state
  await page.locator("#phaseInput").setInputFiles({
    name: "fast_replacement_phase.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(64),
  });
  await expect(page.locator("#phaseFiles")).toHaveText("fast_replacement_phase.nii");
  await expect(page.locator("#magnitudeFiles")).toBeHidden();
  await expect(page.locator("#vencCmS")).toHaveValue("");
  await expect(page.locator("#runButton")).toBeDisabled();

  // Re-load Example 1, customize RR, replace primary via file picker -> Undo restores exact files + VENC + RR
  await picker.selectOption(examples[0].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#maskFiles")).toHaveText("neck_pc_carotid_roi4d.nii.gz");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#rrIntervalMs").fill("880");

  // Clearing magnitude with ROI + linear BG disables Run until BG is set to none
  await page.locator("#magnitudeClear").click();
  await expect(page.locator("#magnitudeFiles")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#backgroundOrder").selectOption("none");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Re-load Example 1 and test primary replacement + full Undo restoration
  await picker.selectOption(examples[0].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await page.locator("#rrIntervalMs").fill("880");

  await page.locator("#phaseInput").setInputFiles({
    name: "replacement_phase.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(64),
  });

  await expect(page.locator("#magnitudeFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#vencCmS")).toHaveValue("");
  await expect(page.locator("#rrIntervalMs")).toHaveValue("1000");

  const undoBtn = page.locator(".nd-status-undo");
  await expect(undoBtn).toBeVisible({ timeout: 5000 });
  await undoBtn.click();

  await expect(page.locator("#phaseFiles")).toHaveText("neck_pc_velocity.nii.gz", { timeout: 10000 });
  await expect(page.locator("#magnitudeFiles")).toHaveText("neck_pc_modulus.nii.gz", { timeout: 10000 });
  await expect(page.locator("#maskFiles")).toHaveText("neck_pc_carotid_roi4d.nii.gz", { timeout: 10000 });
  await expect(page.locator("#vencCmS")).toHaveValue("100");
  await expect(page.locator("#rrIntervalMs")).toHaveValue("880");
});
