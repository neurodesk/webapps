// Real browser smoke test for Myelin Water Imaging.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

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
    page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true }),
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

test("qMRLab masked example parity, mode switching, B1+ requirement, and Undo companion restoration", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto("./");

  // Only imageInput is kind="image"; b1mapInput and maskInput are kind="mask"
  await expect(page.locator("#imageInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#b1mapInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Load Example 2: qMRLab 32-echo MWF software demo + mask
  const picker = page.locator("select[data-neurodesk-example]");
  await selectExample(page, examples[1].id);

  await expect(page.locator("#echoSpacingMs")).toHaveValue("10");
  await expect(page.locator("#maskFiles")).toContainText("qmrlab_32echo_mask.nii.gz");
  await expect(page.locator("#emptyState")).toBeHidden({ timeout: 15000 });
  await expect(page.locator("#gl1")).toBeVisible();

  // Run EPG opt-alpha + chi2 and check provenance matches DECAES v0.7.1
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="mwf_pct"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="alpha_deg"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="fnr"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="spectrum"]')).toHaveCount(1);

  const [provDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov = JSON.parse(await readFile(await provDownload.path(), "utf8"));
  expect(prov.counts?.validVoxels).toBe(2540);
  expect(Math.abs(prov.summary?.mwf_pct?.median - 25.603)).toBeLessThan(0.05);
  expect(Math.abs(prov.summary?.ie_gmt2_ms?.median - 84.986)).toBeLessThan(0.15);
  expect(Math.abs(prov.summary?.alpha_deg?.median - 153.902)).toBeLessThan(0.15);

  // Switch to EPG + B1+ map mode: B1+ slot becomes visible and Run is disabled until B1+ map is loaded
  await page.locator("#flipAngleMode").selectOption("b1map");
  await expect(page.locator("#b1mapSlot")).toBeVisible();
  await expect(page.locator("#runButton")).toBeDisabled();

  // Switch to multi-exponential mode with blank hidden first-echo threshold (mask is present):
  // hidden threshold must not block analysis, and provenance omits inactive EPG/threshold params.
  await page.locator("#model").selectOption("exponential");
  await expect(page.locator("#flipAngleMode")).toBeHidden();
  await expect(page.locator("#maskThresholdPct")).toBeHidden();
  await page.locator("#maskThresholdPct").evaluate((el) => {
    el.value = "";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="mwf_pct"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="alpha_deg"]')).toHaveCount(0);

  // Page-drop another primary scan over the loaded masked example -> clears example mask ->
  // Undo restores BOTH the example primary scan and the example ROI mask.
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_ex_replace_mese.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#imageFiles")).toContainText("subj_ex_replace_mese.nii");
  await expect(page.locator("#maskFiles")).toBeHidden();
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toContainText("qmrlab_32echo_mwf.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("qmrlab_32echo_mask.nii.gz");

  // Drop Subject A directly onto #imageSlot (field drop, not picker!), add B1+ & mask in EPG+B1+ mode,
  // then page-drop Subject B -> stale B1+ & mask clear + Run disables -> Undo restores Subject A + B1+ + mask!
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_a_mese.nii", { type: "application/octet-stream" }));
    const zone = document.querySelector("#imageSlot .nd-file-drop, #imageSlot nd-file-field");
    zone.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#imageFiles")).toContainText("subj_a_mese.nii");
  await page.locator("#model").selectOption("epg");
  await page.locator("#flipAngleMode").selectOption("b1map");
  for (const [sel, name] of [
    ["#b1mapInput", "subj_a_b1.nii"],
    ["#maskInput", "subj_a_mask.nii"],
  ]) {
    await page.locator(sel).setInputFiles({
      name,
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(352),
    });
  }
  await expect(page.locator("#b1mapFiles")).toContainText("subj_a_b1.nii");
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_b_mese.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#imageFiles")).toContainText("subj_b_mese.nii");
  await expect(page.locator("#b1mapFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();

  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toContainText("subj_a_mese.nii");
  await expect(page.locator("#b1mapFiles")).toContainText("subj_a_b1.nii");
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Explicit Clear cancels any pending Undo banner
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_c_mese.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator(".nd-status-undo")).toBeVisible();
  await page.locator("#imageClear").click();
  await expect(page.locator(".nd-status-undo")).toBeHidden();
});
