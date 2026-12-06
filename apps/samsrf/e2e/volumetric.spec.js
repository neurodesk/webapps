// End-to-end browser test for the volumetric NIfTI pathway in SamSrf:
// 4D .nii.gz run + 3D .nii.gz ROI mask header sniffing, CF surface-only guard, forward pRF fit,
// 3D .nii export, multiplanar NiiVue slice viewer, Inspect voxel (i, j, k) & world mm coordinates,
// saved volumetric ZIP reload, wrong-grid refusal, and re-attaching runs for exact trace replay.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { unzipSync } from "fflate";
import * as samsrf from "@neurodesk/samsrf/node";
import { matFile } from "../../../packages/samsrf/test/fixtures.js";

function syntheticBars(height = 4, width = 4, volumes = 24) {
  const movie = new Array(height * width * volumes).fill(0);
  for (let t = 0; t < volumes; t += 1) {
    const bar = t % (width + 1);
    for (let y = 0; y < height; y += 1) {
      if (bar < width) movie[y + height * (bar + width * t)] = 1;
    }
  }
  return matFile({ ApFrm: { dims: [height, width, volumes], data: movie } });
}

function make4dNifti({ dims, pixdim = [2, 2, 3], affine, courses }) {
  const [nx, ny, nz, nt] = dims;
  const nvox = nx * ny * nz;
  const buf = new ArrayBuffer(352 + nvox * nt * 4);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, 4, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, nt, true);
  view.setInt16(70, 16, true); // FLOAT32
  view.setInt16(72, 32, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, pixdim[0], true);
  view.setFloat32(84, pixdim[1], true);
  view.setFloat32(88, pixdim[2], true);
  view.setFloat32(92, 1, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setUint8(123, 10);
  view.setInt16(252, 0, true);
  view.setInt16(254, 1, true);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      view.setFloat32(280 + (r * 4 + c) * 4, affine[r][c], true);
    }
  }
  const bytes = new Uint8Array(buf);
  bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
  const out = new Float32Array(buf, 352, nvox * nt);
  for (let v = 0; v < nvox; v += 1) {
    const tc = courses[v];
    if (!tc) continue;
    for (let t = 0; t < nt; t += 1) out[t * nvox + v] = tc[t];
  }
  return bytes;
}

function buildVolumetricData(aperturesMat) {
  const ap = samsrf.readApertures(aperturesMat, "mat");
  try {
    const xy = ap.scaledXy(1);
    const kernel = samsrf.hrf.spmCanonical(1);
    const synth = (params, seed) => {
      const rfp = samsrf.prfProfile("@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)", params, xy);
      const raw = samsrf.predictTimecourse(rfp, ap);
      const conv = samsrf.hrf.convolve(raw, kernel, 1);
      return Array.from(conv, (v, t) => 200 + 20 * v + 0.1 * Math.sin(t * 1.7 + seed));
    };
    const dims = [3, 2, 2, ap.volumes];
    const affine = [
      [-2, 0, 0, 10],
      [0, 2, 0, -4],
      [0, 0, 3, 2],
      [0, 0, 0, 1],
    ];
    const courses = new Array(12).fill(null);
    courses[2] = synth([0.25, 0, 0.35], 1);
    courses[5] = synth([-0.25, 0.2, 0.4], 2);
    courses[9] = synth([0, -0.3, 0.3], 3);
    const runNiiGz = gzipSync(make4dNifti({ dims, affine, courses }));

    // 3D ROI mask with positive and negative nonzero entries selecting voxels 2, 5, 9.
    const maskVals = new Float32Array(12);
    maskVals[2] = 1;
    maskVals[5] = -1;
    maskVals[9] = 2;
    const descriptor = { dims: [3, 2, 2], pixDims: [2, 2, 3], affine, sformCode: 1, qformCode: 0, xyztUnits: 2 };
    const maskNiiGz = gzipSync(samsrf.writeFloat32Nifti(maskVals, descriptor));

    // Flipped-affine run on the same dims to verify mismatch refusal.
    const wrongAffine = [
      [2, 0, 0, 10],
      [0, 2, 0, -4],
      [0, 0, 3, 2],
      [0, 0, 0, 1],
    ];
    const wrongRunNiiGz = gzipSync(make4dNifti({ dims, affine: wrongAffine, courses }));
    return { runNiiGz, maskNiiGz, wrongRunNiiGz };
  } finally {
    ap.free();
  }
}

const payload = (name, buffer) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(buffer) });

test("volumetric 4D NIfTI + 3D NIfTI ROI end-to-end fit, multiplanar viewer, Inspect, and saved ZIP reload", async ({ page }) => {
  const apMat = syntheticBars();
  const { runNiiGz, maskNiiGz, wrongRunNiiGz } = buildVolumetricData(apMat);
  const model = {
    Name: "VolPRF",
    TR: 1,
    Scaling_Factor: 1,
    Hrf: 0,
    Aperture_File: "aps",
    Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    Param_Names: ["x0", "y0", "Sigma"],
    Scaled_Param: [1, 1, 1],
    Only_Positive: [0, 0, 1],
    Param1: [-0.5, 0, 0.5],
    Param2: [-0.5, 0, 0.5],
    Param3: [0.3, 0.5],
    Fine_Fit_Threshold: 0,
  };

  await page.goto("/");
  await page.locator("#analysis").selectOption("prf");
  await page.locator("#modelInput").setInputFiles(payload("vol_model.json", JSON.stringify(model)));
  // Drop 4D run, unnamed 3D ROI mask (routed by matching grid), and apertures together.
  await page.locator("#runsInput").setInputFiles([
    payload("sub01_bold.nii.gz", runNiiGz),
    payload("sub01_region.nii.gz", maskNiiGz),
    payload("aps.mat", apMat),
  ]);
  await expect(page.locator("#runsInfo")).toContainText("sub01_bold.nii.gz");
  await expect(page.locator("#roiDrop")).toContainText("sub01_region.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Connective fields remain surface-only and explain why Run is disabled for volumetric inputs.
  await page.locator("#analysis").selectOption("cf");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#runHint")).toContainText("connective fields require cortical surface");

  // Switch back to forward pRF and run volumetric analysis.
  await page.locator("#analysis").selectOption("prf");
  await page.locator("#modelInput").setInputFiles(payload("vol_model.json", JSON.stringify(model)));
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("pRF maps ready", { timeout: 20000 });

  // Multiplanar volume viewer is active and shows volumetric toolbar views + 3D .nii outputs.
  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator('[data-view="multiplanar"]')).toBeVisible();
  await expect(page.locator('[data-view="axial"]')).toBeVisible();
  await expect(page.locator('[data-view="medial"]')).toBeHidden();
  await expect(page.locator("#vertexInputLabel")).toHaveText("Voxel");
  await expect(page.locator("#location")).toContainText(/voxels with R² >/);
  await expect(page.locator("#resultList")).toContainText("Polar angle");
  await expect(page.locator("#resultList")).toContainText("R²");

  // Switch to Axial view and click the centre of the slice to pick a voxel with native (i, j, k) coordinates.
  await page.locator('[data-view="axial"]').click();
  const box = await page.locator("#gl1").boundingBox();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await expect(page.locator("#location")).toContainText(/Voxel \d+ \(\d+, \d+, \d+\)/, { timeout: 10000 });
  // Typing voxel 2 (ijk = 2, 0, 0 -> world mm = [6, -4, 2]) updates the location readout cleanly.
  await page.locator("#inspectSection > summary").click();
  await page.locator("#vertexInput").fill("2");
  await page.locator("#vertexInput").dispatchEvent("change");
  await expect(page.locator("#location")).toContainText("Voxel 2 (2, 0, 0)");
  await page.locator('[data-view="multiplanar"]').click();

  await page.locator('[data-view="inspect"]').click();
  await expect(page.locator("#inspectReport")).toBeVisible();
  await page.locator("#inspectPeak").click();
  await expect(page.locator("#inspectLead")).toContainText("vol_VolPRF");
  await expect(page.locator("#inspectLead")).toContainText("Voxel");
  await expect(page.locator("#inspectNotes")).toContainText("Exact forward pRF replay");
  await expect(page.locator("#inspectTable")).toContainText("Voxel (i, j, k)");
  await expect(page.locator("#inspectTable")).toContainText("World (mm)");
  await expect(page.locator("#inspectTable")).toContainText("Replayed trace r²");

  // Download the volumetric ZIP, verify exported 3D .nii files + lossless + provenance, then reload on a clean page.
  const zipDownload = page.waitForEvent("download");
  await page.locator("#downloadAll").click();
  const zipBytes = readFileSync(await (await zipDownload).path());
  const zipEntries = Object.keys(unzipSync(new Uint8Array(zipBytes)));
  expect(zipEntries).toContain("vol_VolPRF_r^2.nii");
  expect(zipEntries).toContain("vol_VolPRF_pol.nii");
  expect(zipEntries).toContain("vol_VolPRF_ecc.nii");
  expect(zipEntries).toContain("vol_VolPRF_lossless.bin");
  expect(zipEntries).toContain("vol_VolPRF_model.json");
  expect(zipEntries).toContain("vol_VolPRF_provenance.json");

  await page.goto("/");
  await page.locator("#inspectSection > summary").click();
  await page.locator("#resultsInput").setInputFiles(payload("vol_VolPRF_maps.zip", zipBytes));
  await expect(page.locator("#statusText")).toContainText("Loaded vol_VolPRF (lossless results)", { timeout: 15000 });
  await expect(page.locator("#emptyState")).toBeHidden();
  await expect(page.locator('[data-view="multiplanar"]')).toBeVisible();
  await expect(page.locator("#vertexInputLabel")).toHaveText("Voxel");

  await page.locator('[data-view="inspect"]').click();
  await expect(page.locator("#inspectReport")).toBeVisible();
  await expect(page.locator("#inspectTable")).toContainText("Voxel (i, j, k)");
  await expect(page.locator("#downloadTimecourse")).toBeDisabled();

  // Attaching a mismatched-affine 4D NIfTI run is refused cleanly.
  await page.locator("#runsInput").setInputFiles([
    payload("wrong_grid.nii.gz", wrongRunNiiGz),
    payload("aps.mat", apMat),
  ]);
  await expect(page.locator("#statusText")).toContainText("grid does not match", { timeout: 15000 });
  await expect(page.locator("#downloadTimecourse")).toBeDisabled();

  // Attaching the original matching 4D NIfTI run restores exact time-series replay.
  await page.locator("#runsInput").setInputFiles([
    payload("sub01_bold.nii.gz", runNiiGz),
    payload("sub01_region.nii.gz", maskNiiGz),
    payload("aps.mat", apMat),
  ]);
  await expect(page.locator("#inspectNotes")).toContainText("Exact forward pRF replay", { timeout: 15000 });
  await expect(page.locator("#downloadTimecourse")).toBeEnabled();

  // Clear inputs returns cleanly to default surface toolbar state.
  await page.getByRole("button", { name: "Clear inputs", exact: true }).click();
  await expect(page.locator('[data-view="medial"]')).toBeVisible();
  await expect(page.locator('[data-view="multiplanar"]')).toBeHidden();
  await expect(page.locator("#emptyState")).toBeVisible();
});
