import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { writeNifti1Float32 } from "@neurodesk/lcmodel/mrsi-outputs";

function makeCoordText({ naa, cr = 8.0, snr = 25, fwhm = 0.045, sd = 5 }) {
  return [
    " 3 lines in following concentration table",
    " Conc. %SD /Cr+PCr Metabolite",
    ` ${naa.toFixed(2)} ${sd}% ${(naa / cr).toFixed(3)} NAA+NAAG`,
    ` ${cr.toFixed(2)} 4% 1.000 Cr+PCr`,
    " 2 lines in following misc. output table",
    ` FWHM = ${fwhm.toFixed(3)} ppm S/N = ${snr}`,
    " Data shift = 0.002 ppm Ph: 3 deg 0.0 deg/ppm",
    " 6 points on ppm-axis = NY",
    " 4.0 3.5 3.0 2.0 1.0 0.5",
    " NY phased data points follow",
    ` 0.1 0.2 0.8 ${(naa / 10).toFixed(2)} 0.2 0.1`,
    " NY points of the fit to the data follow",
    ` 0.1 0.2 0.79 ${(naa / 10).toFixed(2)} 0.2 0.1`,
    " NY background values follow",
    " 0.05 0.05 0.05 0.05 0.05 0.05",
  ].join("\n");
}

function makeComplexNifti({ dims = [2, 2, 1], nt = 32, nCoils = 1, nucleus = "2H", freqMhz = 46, swHz = 1000, withMrsExt = false } = {}) {
  const [nx, ny, nz] = dims;
  const meta = {
    SpectrometerFrequency: [freqMhz],
    ResonantNucleus: [nucleus],
    SpectralWidth: swHz,
    EchoTime: 0.03,
    RepetitionTime: 2.0,
    SequenceName: "CSI",
    ...(nCoils > 1 ? { dim_5: "DIM_COIL" } : {}),
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(meta));
  const esize = withMrsExt ? Math.ceil((8 + jsonBytes.byteLength) / 16) * 16 : 0;
  const voxOffset = 352 + esize;
  const totalPts = nx * ny * nz * nt * nCoils;
  const buf = new ArrayBuffer(voxOffset + totalPts * 8);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, nCoils > 1 ? 5 : 4, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, nt, true);
  dv.setInt16(50, nCoils, true);
  dv.setInt16(70, 32, true); // COMPLEX64
  dv.setInt16(72, 64, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 10, true);
  dv.setFloat32(84, 10, true);
  dv.setFloat32(88, 10, true);
  dv.setFloat32(92, 1 / swHz, true);
  dv.setFloat32(108, voxOffset, true);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, 10, true);
  dv.setFloat32(300, 10, true);
  dv.setFloat32(320, 10, true);
  u8.set([0x6e, 0x2b, 0x31, 0x00], 344);
  if (withMrsExt) {
    u8[348] = 1;
    dv.setInt32(352, esize, true);
    dv.setInt32(356, 44, true);
    u8.set(jsonBytes, 360);
  }
  const nVox = nx * ny * nz;
  for (let c = 0; c < nCoils; c += 1) {
    for (let v = 0; v < nVox; v += 1) {
      const amp = (v + 1) * (c + 1);
      for (let t = 0; t < nt; t += 1) {
        const idx = v + t * nVox + c * nVox * nt;
        const decay = Math.exp(-t * 0.08);
        dv.setFloat32(voxOffset + idx * 8, amp * decay, true);
        dv.setFloat32(voxOffset + idx * 8 + 4, 0.1 * amp * decay, true);
      }
    }
  }
  return Buffer.from(u8);
}

test("voxel plot controls follow drawable traces across incomplete and missing .coord voxels", async ({ page }) => {
  await page.goto("/");
  const full = makeCoordText({ naa: 12 });
  const truncated = full.slice(0, full.indexOf(" NY points of the fit"));
  const coord = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
  await page.locator("#dataInput").setInputFiles([
    coord("x1_y1_z1.coord", full),
    coord("x2_y1_z1.coord", truncated),
    coord("x1_y2_z1.coord", full),
  ]);
  const viewer = page.locator("#mrsiView");
  const canvas = viewer.locator("#mrsiCanvas");
  await canvas.press("ArrowLeft");
  await canvas.press("ArrowUp");
  await viewer.getByText("Plot options & figure export").click();
  const trace = (name) => viewer.getByRole("checkbox", { name, exact: true });
  await trace("Fit").uncheck();
  await expect(trace("Residual")).toBeChecked();

  await canvas.press("ArrowRight");
  await expect(trace("Fit")).toHaveCount(0);
  await expect(trace("Residual")).toHaveCount(0);
  await expect(trace("Data")).toBeChecked();
  const baseline = viewer.locator("#mrsiVoxelPlot polyline.lcm-background");
  // An absent baseline is a horizontal zero line with a zero-height SVG box.
  const heights = await baseline.evaluate((line) => Array.from(line.points, (point) => point.y));
  expect(heights).toHaveLength(6);
  expect(new Set(heights).size).toBe(1);
  await trace("Baseline").uncheck();
  await expect(baseline).toHaveCount(0);

  await canvas.press("ArrowDown");
  await expect(trace("Data")).toHaveCount(0);
  await expect(trace("Baseline")).toHaveCount(0);
  await canvas.press("ArrowLeft");
  await expect(trace("Fit")).toBeVisible();
  await expect(trace("Fit")).not.toBeChecked();
  await expect(trace("Residual")).toBeChecked();
});

test("MRSI .coord grid supports multi-criterion QC, ROI mask, profiles, compare, and figure exports", async ({ page }) => {
  await page.goto("/");
  const coordFiles = [
    { name: "x1_y1_z1.coord", mimeType: "text/plain", buffer: Buffer.from(makeCoordText({ naa: 12, snr: 30, fwhm: 0.04, sd: 5 })) },
    { name: "x2_y1_z1.coord", mimeType: "text/plain", buffer: Buffer.from(makeCoordText({ naa: 15, snr: 22, fwhm: 0.05, sd: 6 })) },
    { name: "x1_y2_z1.coord", mimeType: "text/plain", buffer: Buffer.from(makeCoordText({ naa: 9, snr: 7, fwhm: 0.14, sd: 28 })) },
    { name: "x2_y2_z1.coord", mimeType: "text/plain", buffer: Buffer.from(makeCoordText({ naa: 14, snr: 26, fwhm: 0.045, sd: 8 })) },
  ];
  await page.locator("#dataInput").setInputFiles(coordFiles);
  await expect(page.locator("#mrsiView")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#mrsiQcCoverage")).toContainText("3/4 voxels kept");

  // Raise Min SNR to 25 -> drops voxel (1,0,0) (SNR 22) and (0,1,0) (SNR 7)
  await page.locator("#mrsiMinSnr").fill("25");
  await expect(page.locator("#mrsiQcCoverage")).toContainText("2/4 voxels kept");
  await page.locator("#mrsiMinSnr").fill("");

  // Switch to 3D NiiVue view -> renders cleanly via NiiVue 1.0 APIs and fills its frame
  await page.getByRole("button", { name: "3D NiiVue", exact: true }).click();
  await expect(page.locator("#mrsiNvCanvas")).toBeVisible();
  await expect(page.locator("#mrsiMapCaption")).toContainText("3D NiiVue", { timeout: 15000 });
  await expect(page.locator("#mrsiMapCaption")).not.toContainText("unavailable");
  const nvBox = await page.locator("#mrsiNvCanvas").boundingBox();
  expect(nvBox?.width ?? 0).toBeGreaterThan(200);
  expect(nvBox?.height ?? 0).toBeGreaterThan(200);

  // Switch to Compare view -> shows shared 2%–98% colour scale and correlation
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.locator("#mrsiMapCaption")).toContainText("Shared 2%–98% colour scale");
  await page.getByRole("button", { name: "2D Grid", exact: true }).click();

  // Open ROI, profiles & B0 tools disclosure
  await page.locator("#mrsiToolsSection > summary").click();
  await page.getByRole("button", { name: "X", exact: true }).click();
  await expect(page.locator("#mrsiProfilePlot svg")).toBeVisible();

  // Synthetic .coord geometry disables ROI/B0 until a matching reference grid NIfTI is supplied
  await expect(page.locator("#mrsiRoiInput")).toBeDisabled();
  await expect(page.locator("#mrsiB0Input")).toBeDisabled();
  await expect(page.locator("#mrsiIndexBase")).toBeVisible();

  const roiAffine = [[10, 0, 0, -5], [0, 10, 0, -5], [0, 0, 10, 0], [0, 0, 0, 1]];
  // Original COMPLEX64 NIfTI-MRS cube can be loaded directly as grid reference geometry!
  const geomMrsi = makeComplexNifti({ dims: [2, 2, 1], nt: 16, nCoils: 1, nucleus: "1H", freqMhz: 123.25, swHz: 2000, withMrsExt: true });
  const gdv = new DataView(geomMrsi.buffer, geomMrsi.byteOffset, geomMrsi.byteLength);
  gdv.setFloat32(292, -5, true);
  gdv.setFloat32(308, -5, true);
  await page.locator("#mrsiGeomInput").setInputFiles({ name: "orig_mrsi.nii", mimeType: "application/octet-stream", buffer: geomMrsi });
  await expect(page.locator("#mrsiRoiInput")).toBeEnabled();
  await expect(page.locator("#mrsiB0Input")).toBeEnabled();

  // Partial B0 map reports out-of-coverage skipped voxels
  const partialB0 = Buffer.from(writeNifti1Float32(new Float32Array([5, NaN, 0, 0]), [2, 2, 1], { affine: roiAffine, sformCode: 1, qformCode: 1 }));
  await page.locator("#mrsiB0Input").setInputFiles({ name: "b0.nii", mimeType: "application/octet-stream", buffer: partialB0 });
  await expect(page.locator("#mrsiB0Info")).toContainText("skipped");

  // Load matching ROI mask covering voxels (0,0,0) and (1,0,0)
  const roiVals = new Float32Array([1, 1, 0, 0]);
  const roiNii = Buffer.from(writeNifti1Float32(roiVals, [2, 2, 1], { affine: roiAffine, sformCode: 1, qformCode: 1 }));
  await page.locator("#mrsiRoiInput").setInputFiles({ name: "roi.nii", mimeType: "application/octet-stream", buffer: roiNii });
  await expect(page.locator("#mrsiRoiInfo")).toContainText("2 MRSI voxels");
  await page.getByRole("button", { name: "ROI mean spectrum" }).click();
  await expect(page.locator("#mrsiVoxelTitle")).toContainText("ROI mean");
  await expect(page.locator("#mrsiVoxelTable")).toContainText("2/2");

  // Export Python script from spectrum inspector
  await page.locator("#mrsiVoxelInspector details > summary").click();
  const dlPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export Python (.py)" }).click();
  const dl = await dlPromise;
  const pyText = readFileSync(await dl.path(), "utf8");
  expect(pyText).toContain("import matplotlib.pyplot as plt");
});

test("31P lazy NIfTI-MRS with DIM_COIL and 2H DMI multi-repetition study load and render controls", async ({ page }) => {
  await page.goto("/");

  // 1. 31P multi-coil lazy NIfTI-MRS hides 1H basis section and reports Raw SNR as not available
  const p31Buf = makeComplexNifti({ dims: [2, 2, 1], nt: 32, nCoils: 2, nucleus: "31P", freqMhz: 120, swHz: 4000, withMrsExt: true });
  await page.locator("#dataInput").setInputFiles({ name: "brain_31p.nii", mimeType: "application/octet-stream", buffer: p31Buf });
  await expect(page.locator("#mrsiView")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#mrsiVoxelTitle")).toContainText("31P");
  await expect(page.locator("#basisSection")).toBeHidden();
  await expect(page.locator("#mrsiMapCaption")).toContainText("not available");
  await expect(page.getByLabel("Receive coil channel")).toBeVisible();
  await expect(page.getByRole("button", { name: "ABS" })).toBeVisible();
  await expect(page.getByRole("slider", { name: /Zero-order phase/ })).toBeVisible();

  // 2. 2H DMI multi-repetition study -> time course SVG appears, 1H basis stays hidden
  const dmiBuf = makeComplexNifti({ dims: [2, 2, 1], nt: 32, nCoils: 1, nucleus: "2H", freqMhz: 46, swHz: 1000, withMrsExt: false });
  const meta1 = JSON.stringify({ spectralWidthHz: 1000, spectrometerFrequencyMhz: 46, referencePpm: 4.7, nucleus: "2H", acquisitionTimeS: 0 });
  const meta2 = JSON.stringify({ spectralWidthHz: 1000, spectrometerFrequencyMhz: 46, referencePpm: 4.7, nucleus: "2H", acquisitionTimeS: 600 });
  await page.locator("#dataInput").setInputFiles([
    { name: "rep_1.nii", mimeType: "application/octet-stream", buffer: dmiBuf },
    { name: "rep_1.json", mimeType: "application/json", buffer: Buffer.from(meta1) },
    { name: "rep_2.nii", mimeType: "application/octet-stream", buffer: dmiBuf },
    { name: "rep_2.json", mimeType: "application/json", buffer: Buffer.from(meta2) },
  ]);
  await expect(page.locator("#mrsiDmiPanel")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#mrsiDmiPlot svg")).toBeVisible();
  await expect(page.locator("#basisSection")).toBeHidden();

  // 3. Gzipped 2H .nii.gz (WASM path) computes 7.0 T, hides 1H basis & QUEST hint, disables Run, and shows Raw SNR not available
  const dmi2hGz = gzipSync(makeComplexNifti({ dims: [2, 2, 1], nt: 32, nCoils: 1, nucleus: "2H", freqMhz: 45.76, swHz: 1000, withMrsExt: true }));
  await page.locator("#dataInput").setInputFiles({ name: "brain_2h.nii.gz", mimeType: "application/gzip", buffer: dmi2hGz });
  await expect(page.locator("#mrsiView")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#datasetSummary")).toContainText("7.00 T");
  await expect(page.locator("#datasetSummary")).toContainText("2H");
  await expect(page.locator("#basisSection")).toBeHidden();
  await expect(page.locator("#fitMethodHint")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#mrsiMapCaption")).toContainText("not available");

  // 4. Loading a 1H NIfTI-MRS cube shows the QUEST MRSI default note
  const h1Buf = makeComplexNifti({ dims: [2, 2, 1], nt: 32, nCoils: 1, nucleus: "1H", freqMhz: 123.25, swHz: 2000, withMrsExt: true });
  await page.locator("#dataInput").setInputFiles({ name: "brain_1h.nii", mimeType: "application/octet-stream", buffer: h1Buf });
  await expect(page.locator("#mrsiView")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#fitMethodHint")).toContainText("QUEST");
});

// Pause a map build at its first lazy read without blocking geometry File reads.
async function startPendingPointMap(page, plot) {
  await page.evaluate(() => {
    const Controller = window.AbortController;
    window.AbortController = class extends Controller {
      constructor() {
        super();
        window.mapSignal = this.signal;
        window.AbortController = Controller;
      }
    };
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      if (!(this instanceof File)) {
        Blob.prototype.arrayBuffer = read;
        await new Promise((resolve) => { window.resumeVoxelRead = resolve; });
      }
      return read.call(this);
    };
  });
  await plot.press("ArrowRight");
  await page.waitForFunction(() => Boolean(window.resumeVoxelRead));
}

test("geometry changes discard pending and completed B0 spectral maps on lazy grids", async ({ page }) => {
  await page.goto("/");
  const mimeType = "application/octet-stream";
  const buffer = makeComplexNifti({ withMrsExt: true });
  await page.locator("#dataInput").setInputFiles({ name: "cube.nii", mimeType, buffer });
  await page.locator("#mrsiToolsSection > summary").click();
  const geom = page.locator("#mrsiGeomInput");
  await geom.setInputFiles({ name: "first.nii", mimeType, buffer });
  await expect(page.locator("#mrsiGeomInfo")).toContainText("first.nii");
  const affine = [[10, 0, 0, 0], [0, 10, 0, 0], [0, 0, 10, 0], [0, 0, 0, 1]];
  const field = writeNifti1Float32(new Float32Array(4).fill(5), [2, 2, 1], { affine, sformCode: 1 });
  await page.locator("#mrsiB0Input").setInputFiles({ name: "field.nii", mimeType, buffer: Buffer.from(field) });
  await expect(page.locator("#mrsiB0Info")).toContainText("field.nii");
  await page.getByRole("button", { name: "B0 shift" }).click();
  await page.getByRole("button", { name: "Point map" }).click();
  const plot = page.locator("#mrsiVoxelPlot");
  const clear = page.getByRole("button", { name: "Clear spectral map" });

  await startPendingPointMap(page, plot);
  await geom.setInputFiles({ name: "second.nii", mimeType, buffer });
  await expect(page.locator("#mrsiGeomInfo")).toContainText("second.nii");
  expect(await page.evaluate(() => window.mapSignal.aborted)).toBe(true);
  await page.evaluate(() => window.resumeVoxelRead());
  await expect(clear).toBeHidden();
  await plot.press("ArrowRight");
  await expect(clear).toBeVisible();
  const replacement = { name: "replacement.nii", mimeType, buffer: Buffer.from(field) };
  await page.locator("#mrsiB0Input").setInputFiles(replacement);
  await expect(page.locator("#mrsiB0Info")).toContainText(replacement.name);
  await expect(clear).toBeHidden();
  await plot.press("ArrowRight");
  await expect(clear).toBeVisible();
  await page.getByRole("button", { name: "Clear B0" }).click();
  await expect(clear).toBeHidden();
  await expect(page.locator("#statusText")).toHaveText("Spectral map cleared");

  // An uncorrected map is independent of both the field and the affine.
  await plot.press("ArrowRight");
  await expect(clear).toBeVisible();
  await page.locator("#mrsiB0Input").setInputFiles(replacement);
  await expect(page.locator("#mrsiB0Info")).toContainText(replacement.name);
  await geom.setInputFiles({ name: "third.nii", mimeType, buffer });
  await expect(page.locator("#mrsiGeomInfo")).toContainText("third.nii");
  await expect(clear).toBeVisible();
  await page.getByRole("button", { name: "B0 shift" }).click();
  await expect(clear).toBeVisible();
  await page.getByRole("button", { name: "Clear geometry" }).click();
  await expect(clear).toBeHidden();
  await expect(page.locator('option[value="__spectral__"]')).toHaveCount(0);
});

for (const change of ["clear B0", "replace geometry"]) {
  test(`partial B0 coverage: ${change} during an uncorrected rebuild removes the corrected export`, async ({ page }) => {
    await page.goto("/");
    const mimeType = "application/octet-stream";
    const buffer = makeComplexNifti({ nCoils: 2, withMrsExt: true });
    await page.locator("#dataInput").setInputFiles({ name: "cube.nii", mimeType, buffer });
    await page.locator("#mrsiToolsSection > summary").click();
    // A single channel bypasses the combined-slab cache on the second read.
    await page.getByLabel("Receive coil channel").selectOption("0");
    const canvas = page.locator("#mrsiCanvas");
    await canvas.press("ArrowLeft");
    const affine = [[10, 0, 0, 0], [0, 10, 0, 0], [0, 0, 10, 0], [0, 0, 0, 1]];
    const field = writeNifti1Float32(new Float32Array([5, NaN, 5, NaN]), [2, 2, 1], { affine, sformCode: 1 });
    await page.locator("#mrsiB0Input").setInputFiles({ name: "partial.nii", mimeType, buffer: Buffer.from(field) });
    await expect(page.locator("#mrsiB0Info")).toContainText("2/4 matched");
    const shift = page.getByRole("button", { name: "B0 shift" });
    await shift.click();
    await page.getByRole("button", { name: "Point map" }).click();
    const plot = page.locator("#mrsiVoxelPlot");
    await plot.press("ArrowRight");
    const download = page.getByRole("button", { name: "Export map (.nii)" });
    await expect(download).toBeVisible();

    // Moving outside coverage switches B0 off, but the visible map still used it.
    await canvas.press("ArrowRight");
    await expect(shift).toBeHidden();
    await expect(plot.locator("svg").first()).toBeVisible();
    await startPendingPointMap(page, plot);
    const status = page.locator("#statusText");
    await expect(status).toHaveText("Computing spectral map…");
    if (change === "clear B0") {
      await page.getByRole("button", { name: "Clear B0" }).click();
    } else {
      await page.locator("#mrsiGeomInput").setInputFiles({ name: "new.nii", mimeType, buffer });
      await expect(page.locator("#mrsiGeomInfo")).toContainText("new.nii");
    }
    await expect(download).toBeHidden();
    expect(await page.evaluate(() => window.mapSignal.aborted)).toBe(true);
    await page.evaluate(() => window.resumeVoxelRead());
    await expect(page.locator('option[value="__spectral__"]')).toHaveCount(0);
    await expect(status).toHaveText(change === "clear B0" ? "Spectral map cancelled" : "Grid geometry loaded from new.nii");
  });
}
