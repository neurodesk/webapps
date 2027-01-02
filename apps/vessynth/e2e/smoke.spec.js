// Browser tests against `vite preview` of the production build: shared shell, cross-origin
// isolation, 3D volume validation, example loading/failure/cancel/retry, exact 0.01 threshold
// precision, running-job cancellation, and full @heavy real-data 8x overlapping TOF parity.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { modelById } from "@neurodesk/vessynth/models";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const primaryExample = examples[0];
const primaryFile = primaryExample.files[0];
const tofModel = modelById("TOF");
// Reference container vnmd/vessynth_2026.10.9:20261010 (TOF_model69_epoch126, 64/32 8x overlap, th=0.30)
// produces 6,696 vessel voxels (ONNX FP16-weight/FP32-compute produces 6,695, Dice 0.9986, ~1,030 mm^3 / 1.03 mL).
const ORACLE_TOF_VESSEL_VOXELS = 6695;

function makeSyntheticNifti({
  dims = [16, 16, 16],
  frames = 1,
  pixdim = [1, 1, 1],
  xyztUnits = 2,
  srowX = null,
  name = "synthetic.nii",
} = {}) {
  const [nx, ny, nz] = dims;
  const rank = frames > 1 ? 4 : 3;
  const nvox = nx * ny * nz * frames;
  const buf = new Uint8Array(352 + nvox * 2);
  const dv = new DataView(buf.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, rank, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, frames, true);
  dv.setInt16(70, 4, true);
  dv.setInt16(72, 16, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, pixdim[0], true);
  dv.setFloat32(84, pixdim[1], true);
  dv.setFloat32(88, pixdim[2], true);
  dv.setFloat32(108, 352, true);
  dv.setUint8(123, xyztUnits);
  dv.setInt16(252, 0, true);
  dv.setInt16(254, 1, true);
  const rx = srowX || [pixdim[0], 0, 0, 0];
  dv.setFloat32(280, rx[0], true);
  dv.setFloat32(284, rx[1], true);
  dv.setFloat32(288, rx[2], true);
  dv.setFloat32(292, rx[3], true);
  dv.setFloat32(300, pixdim[1], true);
  dv.setFloat32(320, pixdim[2], true);
  buf.set([0x6e, 0x2b, 0x31, 0x00], 344);
  return { name, mimeType: "application/octet-stream", buffer: Buffer.from(buf) };
}

test("app boots in workspace with idle status, 5 modality choices, overlapping default, and disabled run", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
  const options = await page.locator("#modality option").evaluateAll((els) => els.map((e) => e.value));
  expect(options).toEqual(["TOF", "T2star", "HiPCT", "OCT", "fibers"]);
  await expect(page.locator("#patchPreset")).toHaveValue("64-32");
  await expect(page.locator("#threshold")).toHaveAttribute("step", "0.01");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("shared app bar opens About, Cite, Privacy and switches theme", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("dialog[open]")).toContainText("VesSynth segments 3D blood vessels");
  await page.locator("dialog[open]").getByRole("button", { name: "Close" }).click();
  await bar.getByRole("button", { name: "Cite", exact: true }).click();
  await expect(page.locator("dialog[open]").last()).toContainText("Tubes Are All You Need");
  await page.locator("dialog[open]").last().getByRole("button", { name: "Close" }).click();
  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(page.locator("dialog[open]").last()).toContainText("never uploaded");
  await page.locator("dialog[open]").last().getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("non-image, 4D, and mismatched ROI mask volumes are refused cleanly", async ({ page }) => {
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("not a scan") });
  await expect(page.locator("#statusText")).toContainText("No images produced");
  await expect(page.locator("#runButton")).toBeDisabled();

  await page.locator("#imageInput").setInputFiles(makeSyntheticNifti({ dims: [8, 8, 8], frames: 2, name: "series_4d.nii" }));
  await expect(page.locator("#statusText")).toContainText("requires a single 3D volume");
  await expect(page.locator("#runButton")).toBeDisabled();

  // Load valid 16^3 volume, reject mismatched 8^3 mask, warn on shifted/flipped affine, and clear mask on next scan
  await page.locator("#imageInput").setInputFiles(makeSyntheticNifti({ dims: [16, 16, 16], name: "subjA.nii" }));
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#maskSection > summary").click();
  await page.locator("#maskInput").setInputFiles(makeSyntheticNifti({ dims: [8, 8, 8], name: "mask8.nii" }));
  await expect(page.locator("#statusText")).toContainText("does not match loaded scan");

  // Same dimensions but x-flipped and shifted 500 mm: must trigger visible status-bar warning
  await page.locator("#maskInput").setInputFiles(
    makeSyntheticNifti({ dims: [16, 16, 16], srowX: [-1, 0, 0, 500], name: "mask_flipped.nii" }),
  );
  await expect(page.locator("#statusText")).toContainText("affine differs from scan");
  await expect(page.locator("#maskInfo")).toContainText("affine differs from scan");

  // Loading a new scan of the same dimensions must clear the previous subject's ROI mask
  await page.locator("#imageInput").setInputFiles(
    makeSyntheticNifti({ dims: [16, 16, 16], pixdim: [20, 20, 20], xyztUnits: 3, name: "subjB_20um.nii" }),
  );
  await expect(page.locator("#fileInfo")).toContainText("20 × 20 × 20 µm");
  await expect(page.locator("#maskInfo")).toBeHidden();
  await expect(page.locator("#clearMaskButton")).toBeHidden();
});

test("hosted example loads cleanly, handles download failure retry, and sets modality before enabling run", async ({ page }) => {
  test.setTimeout(150000);
  let attempts = 0;
  await page.context().route(primaryFile.url, (route) => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 503, body: "" });
    return route.fallback();
  });
  await page.goto("./");
  await page.locator("#modality").selectOption("OCT");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(primaryExample.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await expect(page.locator("#runButton")).toBeDisabled();

  await selectExample(page, primaryExample.id);
  await expect(page.locator("#fileInfo")).toContainText("64 × 64 × 64");
  await expect(page.locator("#modality")).toHaveValue("TOF");
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(attempts).toBeGreaterThanOrEqual(2);
});

test("cancelling during example download aborts cleanly and permits retry", async ({ page }) => {
  test.setTimeout(150000);
  let releaseDownload;
  let intercepted = false;
  await page.context().route(primaryFile.url, async (route) => {
    if (!intercepted) {
      intercepted = true;
      await new Promise((resolve) => { releaseDownload = resolve; });
      return route.abort("failed");
    }
    return route.fallback();
  });
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(primaryExample.id);
  const cancelDownload = page.getByRole("button", { name: "Cancel example download", exact: true });
  await expect(cancelDownload).toBeVisible({ timeout: 15000 });
  await cancelDownload.click();
  releaseDownload?.();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#runButton")).toBeDisabled();

  await selectExample(page, primaryExample.id);
  await expect(page.locator("#fileInfo")).toContainText("64 × 64 × 64");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("cancelling an active segmentation run terminates worker and restores ready state", async ({ page }) => {
  test.setTimeout(120000);
  let releaseModel;
  await page.context().route(tofModel.url, async (route) => {
    await new Promise((resolve) => { releaseModel = resolve; });
    return route.abort("failed");
  });
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles(makeSyntheticNifti({ dims: [32, 32, 32], name: "cancel_test.nii" }));
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible({ timeout: 15000 });
  await page.locator("#cancelButton").click();
  releaseModel?.();
  await expect(page.locator("#statusText")).toHaveText("Segmentation cancelled");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("segments real 3T TOF-MRA Circle of Willis (8x overlap) with physical volume parity and live 0.01 thresholding", { tag: "@heavy" }, async ({ page }) => {
  test.setTimeout(360000);
  await page.goto("./");
  await selectExample(page, primaryExample.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30000 });
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#backend").selectOption("wasm");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Segmentation complete · 1\.0[0-9] mL /, { timeout: 240000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#vesselMetrics")).toContainText("mm³");

  // Download binary mask and verify geometry + reference container vessel voxel count
  const [binDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle:has-text("Vessel mask") .nd-download-btn').click(),
  ]);
  expect(binDownload.suggestedFilename()).toBe("sub-000_ses-20110101_desc-cow64_angio_vessynth_tof_vessels_binary.nii.gz");
  const binNifti = gunzipSync(readFileSync(await binDownload.path()));
  expect([binNifti.readInt16LE(42), binNifti.readInt16LE(44), binNifti.readInt16LE(46)]).toEqual([64, 64, 64]);
  expect(binNifti.readInt16LE(70)).toBe(2);
  const binData = binNifti.subarray(352);
  let voxelsAt03 = 0;
  for (let i = 0; i < binData.length; i++) if (binData[i] === 1) voxelsAt03++;
  expect(Math.abs(voxelsAt03 - ORACLE_TOF_VESSEL_VOXELS)).toBeLessThanOrEqual(150);

  // Switch viewer overlay to probability map and verify downloadable float32 probability map
  await page.locator('#resultList .nd-volume-toggle:has-text("Vessel probability") .nd-view-btn').click();
  const [probDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle:has-text("Vessel probability") .nd-download-btn').click(),
  ]);
  expect(probDownload.suggestedFilename()).toBe("sub-000_ses-20110101_desc-cow64_angio_vessynth_tof_vessels_prob.nii.gz");
  const probNifti = gunzipSync(readFileSync(await probDownload.path()));
  expect(probNifti.readInt16LE(70)).toBe(16);

  // Adjust threshold live to non-0.05 increment (0.37) without re-running ONNX
  const beforeMetrics = await page.locator("#vesselMetrics").textContent();
  await page.locator("#threshold").fill("0.37");
  await page.locator("#threshold").dispatchEvent("change");
  await expect(page.locator("#resultList")).toContainText("Vessel mask (p > 0.37)");
  const afterMetrics = await page.locator("#vesselMetrics").textContent();
  expect(afterMetrics).not.toBe(beforeMetrics);

  // Download CSV metrics and verify physical mm^3 / mL volume & exact 0.37 threshold
  const [csvDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle:has-text("Vessel metrics") .nd-download-btn').click(),
  ]);
  expect(csvDownload.suggestedFilename()).toBe("sub-000_ses-20110101_desc-cow64_angio_vessynth_tof_metrics.csv");
  const csvText = readFileSync(await csvDownload.path(), "utf8");
  expect(csvText).toContain("TOF,0.37,64,32,false");
  const [csvHeader, csvValues] = csvText.trim().split("\n").map((line) => line.split(","));
  const volMm3 = Number(csvValues[csvHeader.indexOf("vessel_volume_mm3")]);
  const volMl = Number(csvValues[csvHeader.indexOf("vessel_volume_ml")]);
  expect(volMm3).toBeGreaterThan(500);
  expect(volMm3).toBeLessThan(1100);
  expect(volMl).toBeGreaterThan(0.5);
  expect(volMl).toBeLessThan(1.1);

  // Download JSON run summary and verify metrics + provenance + live 0.37 threshold
  const [jsonDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle:has-text("Run summary") .nd-download-btn').click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toBe("sub-000_ses-20110101_desc-cow64_angio_vessynth_tof_summary.json");
  const summaryJson = JSON.parse(readFileSync(await jsonDownload.path(), "utf8"));
  expect(summaryJson.modality).toBe("TOF");
  expect(summaryJson.threshold).toBe(0.37);
  expect(summaryJson.provenance.model.id).toBe("TOF");
  expect(summaryJson.metrics.vesselVolumeMm3).toBeGreaterThan(500);
});
