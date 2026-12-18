// Real browser smoke test for CEST-MRI Analysis.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { evalMultiPoolLorentzian } from "@neurodesk/cest-mri";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

function buildSyntheticNiftiGz(dims, values) {
  const is4d = dims.length === 4;
  const nTotal = dims.reduce((a, b) => a * b, 1);
  const raw = new ArrayBuffer(352 + nTotal * 4);
  const dv = new DataView(raw);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, is4d ? 4 : 3, true);
  dv.setInt16(42, dims[0], true);
  dv.setInt16(44, dims[1], true);
  dv.setInt16(46, dims[2], true);
  dv.setInt16(48, is4d ? dims[3] : 1, true);
  dv.setInt16(70, 16, true);
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 1, true);
  dv.setFloat32(84, 1, true);
  dv.setFloat32(88, 1, true);
  dv.setFloat32(92, 1, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setUint8(123, is4d ? 10 : 2);
  dv.setInt16(252, 1, true);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, 1, true);
  dv.setFloat32(300, 1, true);
  dv.setFloat32(320, 1, true);
  const magic = "n+1\0";
  for (let i = 0; i < 4; i++) dv.setUint8(344 + i, magic.charCodeAt(i));
  new Float32Array(raw, 352, nTotal).set(values);
  return gzipSync(Buffer.from(raw));
}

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

test("mouse m2 spline-B0 example parity and external->none->external B0 preservation", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto("./");

  await expect(page.locator("#imageInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#b0mapInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Load Example 1 (m1 + external B0 + ROI mask) to verify external -> none -> external B0 preservation
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });
  await expect(page.locator("#b0Method")).toHaveValue("external");
  await expect(page.locator("#b0mapFiles")).toBeVisible();
  await expect(page.locator("#maskFiles")).toBeVisible();

  await page.locator("#b0Method").selectOption("none");
  await expect(page.locator("#b0mapSlot")).toBeHidden();
  await page.locator("#b0Method").selectOption("external");
  await expect(page.locator("#b0mapSlot")).toBeVisible();
  await expect(page.locator("#b0mapFiles")).toBeVisible();
  await expect(page.locator("#runButton")).toBeEnabled();

  // Load Example 2: 11.7T Mouse Brain m2 (auto M0 mask + self-referenced csaps spline B0)
  await picker.selectOption(examples[1].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });

  await expect(page.locator("#b0Method")).toHaveValue("smoothing_spline");
  await expect(page.locator("#b0mapSlot")).toBeHidden();
  await expect(page.locator("#emptyState")).toBeHidden({ timeout: 15000 });

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="mtr_asym_pct"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="mtr_rex_pct"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="b0_ppm"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="spectra"]')).toHaveCount(1);

  const [provDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov = JSON.parse(await readFile(await provDownload.path(), "utf8"));
  expect(prov.diagnostics?.validVoxels).toBe(1492);
  expect(prov.diagnostics?.outOfRangeVoxels).toBe(0);
  expect(Math.abs(prov.roiSummary[0].mtrAsymMedianPct - -1.315)).toBeLessThan(0.02);
  expect(Math.abs(prov.roiSummary[0].b0MedianPpm - 0.075)).toBeLessThan(0.005);
});

test("multi-pool 4-pool Lorentzian workflow recovers pools and holds external B0 strictly fixed", async ({
  page,
}) => {
  test.setTimeout(90000);
  await page.goto("./");

  const sat = [
    -100, -50, -30, -20, -12, -8, -6, -5, -4.5, -4, -3.5, -3, -2.5, -2, -1.5, -1, -0.5, -0.25, 0,
    0.25, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 8, 12, 20, 30, 50, 100,
  ];
  const allOffsets = [-300, ...sat];
  const zCurve = evalMultiPoolLorentzian(sat, [0.99, 0.82, 1.8, 0.14, 0.055, 1.5, 0.075, 3.2, 0.14, 48.0], "4pool");
  const nVox = 8; // 2x2x2 synthetic volume
  const data = new Float32Array(nVox * allOffsets.length);
  for (let v = 0; v < nVox; v++) {
    data[v] = 500;
    for (let t = 0; t < sat.length; t++) data[(t + 1) * nVox + v] = 500 * zCurve[t];
  }
  const cestGz = buildSyntheticNiftiGz([2, 2, 2, allOffsets.length], data);
  const extB0Gz = buildSyntheticNiftiGz([2, 2, 2], new Float32Array(nVox).fill(-0.25));

  await page.locator("#imageInput").setInputFiles({
    name: "wide_multipool.nii.gz",
    mimeType: "application/gzip",
    buffer: cestGz,
  });
  await page.locator("#analysisMode").selectOption("lorentzian");
  await page.locator("#lorentzianModel").selectOption("4pool");
  await page.locator("#offsetsPpm").fill(allOffsets.join(", "));
  await page.locator("#b0Method").selectOption("smoothing_spline");

  // Run joint-B0 4-pool Lorentzian fit
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="amide_amp_pct"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="noe_amp_pct"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="mt_amp_pct"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="mtr_rex_amide_pct"]')).toHaveCount(1);

  const [dl1] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov1 = JSON.parse(await readFile(await dl1.path(), "utf8"));
  expect(Math.abs(prov1.roiSummary[0].amideMedianPct - 5.5)).toBeLessThan(0.05);
  expect(Math.abs(prov1.roiSummary[0].noeMedianPct - 7.5)).toBeLessThan(0.05);
  expect(Math.abs(prov1.roiSummary[0].mtMedianPct - 14.0)).toBeLessThan(0.1);
  expect(Math.abs(prov1.roiSummary[0].b0MedianPpm - 0.14)).toBeLessThan(0.005);

  // Switch to external B0 (-0.25 ppm, intentionally different from true +0.14 ppm): optimizer MUST keep -0.25 ppm fixed
  await page.locator("#b0Method").selectOption("external");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#b0mapInput").setInputFiles({
    name: "ext_b0.nii.gz",
    mimeType: "application/gzip",
    buffer: extB0Gz,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  const [dl2] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov2 = JSON.parse(await readFile(await dl2.path(), "utf8"));
  expect(Math.abs(prov2.roiSummary[0].b0MedianPpm - -0.25)).toBeLessThan(1e-4);
});

test("Clear series, primary slot drop, and page drop over example keep companions and Undo synchronized", async ({
  page,
}) => {
  test.setTimeout(90000);
  await page.goto("./");

  const makeDrop = async (selector, name, bytes) => {
    const b64 = bytes.toString("base64");
    await page.evaluate(
      ({ sel, fileName, dataB64 }) => {
        const raw = Uint8Array.from(atob(dataB64), (c) => c.charCodeAt(0));
        const file = new File([raw], fileName, { type: "application/gzip" });
        const dt = new DataTransfer();
        dt.items.add(file);
        const target = sel ? document.querySelector(sel) : window;
        target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      },
      { sel: selector, fileName: name, dataB64: b64 }
    );
  };

  const nVox = 8;
  const nt = 8;
  const scanA = buildSyntheticNiftiGz([2, 2, 2, nt], new Float32Array(nVox * nt).fill(100));
  const scanB = buildSyntheticNiftiGz([2, 2, 2, nt], new Float32Array(nVox * nt).fill(200));
  const b0A = buildSyntheticNiftiGz([2, 2, 2], new Float32Array(nVox).fill(0.1));
  const maskA = buildSyntheticNiftiGz([2, 2, 2], new Float32Array(nVox).fill(1));

  // 1. Empty offsets keeps Compute disabled even when inputs are loaded
  await page.locator("#b0Method").selectOption("external");
  await page.locator("#imageInput").setInputFiles({ name: "scan_a.nii.gz", mimeType: "application/gzip", buffer: scanA });
  await page.locator("#b0mapInput").setInputFiles({ name: "b0_a.nii.gz", mimeType: "application/gzip", buffer: b0A });
  await page.locator("#maskInput").setInputFiles({ name: "mask_a.nii.gz", mimeType: "application/gzip", buffer: maskA });
  await expect(page.locator("#imageFiles")).toContainText("scan_a.nii.gz");
  await expect(page.locator("#b0mapFiles")).toContainText("b0_a.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("mask_a.nii.gz");
  await expect(page.locator("#runButton")).toBeDisabled();

  // 2. Dropping scan_b onto the primary slot clears companions and offers Undo restoring all three
  await makeDrop("#imageSlot label.nd-file", "scan_b.nii.gz", scanB);
  await expect(page.locator("#imageFiles")).toContainText("scan_b.nii.gz");
  await expect(page.locator("#b0mapFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator(".nd-status-undo")).toBeVisible();

  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toContainText("scan_a.nii.gz");
  await expect(page.locator("#b0mapFiles")).toContainText("b0_a.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("mask_a.nii.gz");

  // 3. Clicking Clear series clears image + attached B0 map + ROI mask together
  await page.locator("#imageClear").click();
  await expect(page.locator("#imageFiles")).toBeHidden();
  await expect(page.locator("#b0mapFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();

  // 4. Page-wide drop over loaded Example 1 offers Undo restoring the example files
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });
  await expect(page.locator("#imageFiles")).toContainText("mouse_gbm_11p7t_cest.nii.gz");
  await expect(page.locator("#b0mapFiles")).toContainText("mouse_gbm_11p7t_b0_ppm.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("mouse_gbm_11p7t_roi_mask.nii.gz");

  await makeDrop(null, "scan_b.nii.gz", scanB);
  await expect(page.locator("#imageFiles")).toContainText("scan_b.nii.gz");
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator(".nd-status-undo")).toBeVisible();

  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toContainText("mouse_gbm_11p7t_cest.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("mouse_gbm_11p7t_roi_mask.nii.gz");
  await page.locator("#b0Method").selectOption("external");
  await expect(page.locator("#b0mapFiles")).toContainText("mouse_gbm_11p7t_b0_ppm.nii.gz");
});
