// Real browser smoke test for Micro-CT Bone.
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

test("mode and threshold visibility, page-drop protection, and cortical mode switch", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });

  // Page-drop routing protection: primary image is "image", optional VOI mask is "mask"
  await expect(page.locator("#imageInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Manual threshold input hidden in auto mode, shown in manual mode
  await expect(page.locator("#thresholdValue")).toBeHidden();
  await page.locator("#thresholdMode").selectOption("manual");
  await expect(page.locator("#thresholdValue")).toBeVisible();
  await page.locator("#thresholdMode").selectOption("auto");
  await expect(page.locator("#thresholdValue")).toBeHidden();

  // Long-bone sliceAxis hidden in trabecular mode, shown in cortical mode
  await page.locator("#advancedSettings summary").click();
  await expect(page.locator("#sliceAxis")).toBeHidden();
  await page.locator("#analysisMode").selectOption("cortical");
  await expect(page.locator("#sliceAxis")).toBeVisible();

  // Run cortical mode on the loaded volume and verify slices table + ct_th_mm output
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="slices"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="ct_th_mm"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="bone_mask"]')).toHaveCount(1);

  // Verify nd-file-field host kind="mask" survived the completed run's disable/enable sync
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Drop two NIfTI files onto the page body after a completed run:
  // neither file should be silently routed into the optional VOI mask slot.
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "scan_a.nii", { type: "application/octet-stream" }));
    dt.items.add(new File([new Uint8Array(352)], "scan_b.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");
});
