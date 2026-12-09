// End-to-end browser tests for SamSrf fine-fit seeding (`Seed_Fine_Fit`) and vertex-wise HRF fits:
// 1. 2D Gaussian -> switch to DoG -> one-click "Use last results" -> auto-map + Delta constant -> seeded DoG fit & ZIP download.
// 2. Concurrent-HRF fit (Hrf = Inf) -> vertex-wise HRF in pRF & RC (via "Use last results" and loose bilateral LH+RH GIfTIs) -> lossless v2 reload -> Inspect replay.
// 3. Volumetric 3D NIfTI seed maps + voxel-wise HRF end-to-end.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import * as samsrf from "@neurodesk/samsrf/node";
import { giftiRun, matFile } from "../../../packages/samsrf/test/fixtures.js";

function syntheticApertures(volumes = 60) {
  // Non-aliasing 2x2 stimulus events separated by 12 TRs so coarse fit (SPM canonical)
  // always lands in the right quadrant before per-vertex HRF fine fitting.
  const onsets = [[2, 26], [8, 34], [14, 42], [20, 48]];
  const pixel = (p) => Float64Array.from({ length: volumes }, (_, n) => Number(onsets[p].some((o) => n >= o && n < o + 3)));
  const frames = Array.from({ length: volumes }, (_, n) => [0, 1, 2, 3].map((p) => pixel(p)[n])).flat();
  return matFile({ ApFrm: { dims: [2, 2, volumes], data: frames } });
}

function makeVolume4D(courses, dims = [2, 2, 1]) {
  const [nx, ny, nz] = dims;
  const nvox = nx * ny * nz;
  const nt = courses[0].length;
  const bytes = new Uint8Array(352 + nvox * nt * 4);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  [4, nx, ny, nz, nt, 1, 1, 1].forEach((d, i) => view.setInt16(40 + i * 2, d, true));
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  [1, 2, 2, 2, 1, 1, 1, 1].forEach((p, i) => view.setFloat32(76 + i * 4, p, true));
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(252, 0, true);
  view.setInt16(254, 1, true);
  view.setFloat32(280, 2, true);
  view.setFloat32(300, 2, true);
  view.setFloat32(320, 2, true);
  view.setUint8(123, 2);
  bytes.set(new TextEncoder().encode("n+1\0"), 344);
  for (let t = 0; t < nt; t += 1) {
    for (let v = 0; v < nvox; v += 1) {
      view.setFloat32(352 + (t * nvox + v) * 4, courses[v][t], true);
    }
  }
  return bytes;
}

function synthCourses(apMat, specs) {
  const ap = samsrf.readApertures(apMat, "mat");
  try {
    const xy = ap.scaledXy(1);
    return specs.map(({ params, hrfParams, noise = 0.01 }, idx) => {
      const k = hrfParams ? samsrf.hrf.doublegamma(1, hrfParams) : samsrf.hrf.spmCanonical(1);
      const rfp = samsrf.prfProfile("prf_gaussian_rf", params, xy);
      const conv = samsrf.hrf.convolve(samsrf.predictTimecourse(rfp, ap), k);
      return Array.from(conv, (val, t) => 100 + 15 * val + noise * Math.sin(t * 1.1 + idx));
    });
  } finally {
    ap.free();
  }
}

async function downloadZip(page) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#downloadAll").click(),
  ]);
  const path = await download.path();
  return unzipSync(new Uint8Array(readFileSync(path)));
}

test("Gaussian prefit seeds DoG via Use last results and records provenance", async ({ page }) => {
  test.setTimeout(180000);
  const apMat = syntheticApertures(60);
  const courses = synthCourses(apMat, [
    { params: [-0.5, 0.5, 0.45] },
    { params: [0.5, -0.5, 0.55] },
    { params: [0.0, 0.0, 0.5] },
  ]);
  const runBytes = giftiRun(courses);

  await page.goto("./");
  await page.locator("#runsInput").setInputFiles({ name: "lh_synth1.gii", mimeType: "application/octet-stream", buffer: Buffer.from(runBytes) });
  await page.locator("#aperturesInput").setInputFiles({ name: "aps_synth.mat", mimeType: "application/octet-stream", buffer: Buffer.from(apMat) });

  // Configure a fast 2D Gaussian model in Advanced settings
  await page.locator("#advancedSettings").evaluate((el) => { el.open = true; });
  const fastGauss = {
    Name: "pRF_GaussFast",
    Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    Param_Names: ["x0", "y0", "Sigma"],
    Scaled_Param: [1, 1, 1],
    Only_Positive: [0, 0, 1],
    Scaling_Factor: 1,
    TR: 1,
    Hrf: 0,
    Aperture_File: "aps_synth",
    Polar_Search_Space: false,
    Param1: [-0.5, 0.5],
    Param2: [-0.5, 0.5],
    Param3: [0.5],
    Fine_Fit_Threshold: 0.01,
  };
  await page.locator("#modelJson").fill(JSON.stringify(fastGauss));
  await page.locator("#modelJson").dispatchEvent("change");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("pRF maps ready", { timeout: 60000 });

  // Switch preset to Difference of Gaussians — lastCompleted survives model switch!
  await page.locator("#preset").selectOption("dog");
  await page.locator("#scalingFactor").fill("1");
  await page.locator("#scalingFactor").dispatchEvent("change");
  await page.locator("#seedSection").evaluate((el) => { el.open = true; });
  await expect(page.locator("#useLastSeedBtn")).toBeVisible();
  await expect(page.locator("#useLastSeedBtn")).toContainText("lh_pRF_GaussFast");
  await page.locator("#useLastSeedBtn").click();

  // Verify balanced DoG auto-mapping (FitDoG.m): Centre=Sigma×√2, Surround=Sigma×2, Delta=0.5 -> ready to run!
  await expect(page.locator('[data-seed-select="x0"]')).toHaveValue("source:x0");
  await expect(page.locator('[data-seed-select="Centre"]')).toHaveValue("source:Sigma");
  expect(Number(await page.locator('[data-seed-number="Centre"]').inputValue())).toBeCloseTo(Math.SQRT2, 12);
  await expect(page.locator('[data-seed-select="Surround"]')).toHaveValue("source:Sigma");
  await expect(page.locator('[data-seed-number="Surround"]')).toHaveValue("2");
  await expect(page.locator('[data-seed-select="Delta"]')).toHaveValue("constant:");
  await expect(page.locator('[data-seed-number="Delta"]')).toHaveValue("0.5");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Clearing Delta to unset blocks Run and survives editing TR (never resurrects auto 0.5).
  await page.locator('[data-seed-select="Delta"]').selectOption("unset:");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#runHint")).toContainText("seed values for Delta");
  await page.locator("#tr").fill("2");
  await page.locator("#tr").dispatchEvent("change");
  await expect(page.locator('[data-seed-select="Delta"]')).toHaveValue("unset:");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#tr").fill("1");
  await page.locator("#tr").dispatchEvent("change");
  await expect(page.locator('[data-seed-select="Delta"]')).toHaveValue("unset:");
  await page.locator('[data-seed-select="Delta"]').selectOption("constant:");
  await page.locator('[data-seed-number="Delta"]').fill("0.5");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("pRF maps ready", { timeout: 60000 });

  const entries = await downloadZip(page);
  const provKey = Object.keys(entries).find((k) => k.endsWith("_provenance.json"));
  expect(provKey).toBeTruthy();
  const prov = JSON.parse(new TextDecoder().decode(entries[provKey]));
  expect(prov.seedFineFit.source).toBe("lh_pRF_GaussFast");
  expect(prov.seedFineFit.rows).toEqual(["R^2", "x0", "y0", "Centre", "Surround", "Delta"]);
  expect(prov.seedFineFit.mapping.Centre.source).toBe("Sigma");
  expect(prov.seedFineFit.mapping.Centre.scale).toBeCloseTo(Math.SQRT2, 12);
  expect(prov.seedFineFit.mapping.Surround).toEqual({ mode: "source", source: "Sigma", scale: 2 });
  expect(prov.seedFineFit.mapping.Delta).toEqual({ mode: "constant", value: 0.5 });
});

test("vertex-wise HRF runs in pRF and RC (single & bilateral loose GIfTIs) and replays in Inspect via lossless v2", async ({ page }) => {
  test.setTimeout(180000);
  const apMat = syntheticApertures(60);
  const p0 = [5.0, 14.0, 1.0, 1.0, 5.0];
  const p1 = [7.5, 17.5, 1.3, 1.2, 7.0];
  const courses = synthCourses(apMat, [
    { params: [-0.5, 0.5, 0.5], hrfParams: p0, noise: 0.005 },
    { params: [0.5, -0.5, 0.6], hrfParams: p1, noise: 0.005 },
  ]);
  const runBytes = giftiRun(courses);

  const hrfMaps = {
    values: [...samsrf.VERTEX_HRF_PARAMS],
    vertices: 2,
    data: Float64Array.from([p0[0], p1[0], p0[1], p1[1], p0[2], p1[2], p0[3], p1[3], p0[4], p1[4]]),
  };
  const hrfGiis = samsrf.exportGiis(hrfMaps, "lh_hrf_fits");

  await page.goto("./");
  await page.locator("#runsInput").setInputFiles({ name: "lh_synth1.gii", mimeType: "application/octet-stream", buffer: Buffer.from(runBytes) });
  await page.locator("#aperturesInput").setInputFiles({ name: "aps_synth.mat", mimeType: "application/octet-stream", buffer: Buffer.from(apMat) });
  await page.locator("#normalise").uncheck();
  await page.locator("#advancedSettings").evaluate((el) => { el.open = true; });
  const fastModel = {
    Name: "pRF_VtxHrf",
    Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    Param_Names: ["x0", "y0", "Sigma"],
    Scaled_Param: [1, 1, 1],
    Only_Positive: [0, 0, 1],
    Scaling_Factor: 1,
    TR: 1,
    Hrf: "vertex_hrf",
    Aperture_File: "aps_synth",
    Polar_Search_Space: false,
    Param1: [-0.5, 0.5],
    Param2: [-0.5, 0.5],
    Param3: [0.5],
    Fine_Fit_Threshold: 0.01,
  };
  await page.locator("#modelJson").fill(JSON.stringify(fastModel));
  await page.locator("#modelJson").dispatchEvent("change");
  await expect(page.locator("#hrf")).toHaveValue("vertex");
  await expect(page.locator("#vertexHrfControl")).toBeVisible();
  await expect(page.locator("#runButton")).toBeDisabled();

  await page.locator("#vertexHrfInput").setInputFiles(
    hrfGiis.map(({ name, bytes }) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(bytes) })),
  );
  await expect(page.locator("#vertexHrfInfo")).toContainText("5 HRF maps");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("pRF maps ready", { timeout: 60000 });

  // Download ZIP and verify lossless v2 embeds vertexHrf
  const prfZip = await downloadZip(page);
  const losslessKey = Object.keys(prfZip).find((k) => k.endsWith("_lossless.bin"));
  const readBin = samsrf.readLossless(prfZip[losslessKey]);
  expect(readBin.vertexHrf?.values).toEqual([...samsrf.VERTEX_HRF_PARAMS]);
  expect(readBin.maps.data[0]).toBeGreaterThan(0.95);
  expect(readBin.maps.data[1]).toBeGreaterThan(0.95);

  // Switch to Reverse-correlation pRF with the same vertex-wise HRF maps
  await page.locator("#analysis").selectOption("rc");
  await page.locator("#scalingFactor").fill("1");
  await page.locator("#scalingFactor").dispatchEvent("change");
  await page.locator("#hrf").selectOption("vertex");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Reverse-correlation maps ready", { timeout: 60000 });

  // Reload the pRF ZIP from disk in a fresh session (without re-uploading HRF maps!) and verify Inspect replays exact trace!
  const zipFileBuffer = Buffer.from(
    (await (async () => {
      const { zipSync } = await import("fflate");
      return zipSync(prfZip);
    })()),
  );
  await page.locator("#clearInputs").click();
  await page.locator("#inspectSection").evaluate((el) => { el.open = true; });
  await page.locator("#resultsInput").setInputFiles({ name: "lh_pRF_VtxHrf_maps.zip", mimeType: "application/zip", buffer: zipFileBuffer });
  await expect(page.locator("#statusText")).toContainText("Loaded lh_pRF_VtxHrf", { timeout: 30000 });
  await page.locator("#runsInput").setInputFiles({ name: "lh_synth1.gii", mimeType: "application/octet-stream", buffer: Buffer.from(runBytes) });
  await page.locator("#aperturesInput").setInputFiles({ name: "aps_synth.mat", mimeType: "application/octet-stream", buffer: Buffer.from(apMat) });
  await expect(page.locator("#statusText")).toContainText("Attached time series to lh_pRF_VtxHrf", { timeout: 30000 });
  await page.locator("#openInspectBtn").click();
  await expect(page.locator("#inspectReport")).toContainText("Exact forward pRF replay", { timeout: 15000 });

  // Bilateral loose LH + RH HRF GIfTIs with unequal vertex counts (2 LH + 3 RH)
  const lhRun = giftiRun(courses);
  const rhRun = giftiRun([...courses, courses[0]]);
  const rhHrfMaps = {
    values: [...samsrf.VERTEX_HRF_PARAMS],
    vertices: 3,
    data: Float64Array.from([
      p0[0], p1[0], p0[0],
      p0[1], p1[1], p0[1],
      p0[2], p1[2], p0[2],
      p0[3], p1[3], p0[3],
      p0[4], p1[4], p0[4],
    ]),
  };
  const rhHrfGiis = samsrf.exportGiis(rhHrfMaps, "rh_hrf_fits");
  await page.locator("#clearInputs").click();
  await page.locator("#analysis").selectOption("rc");
  await page.locator("#runsInput").setInputFiles([
    { name: "lh_bi1.gii", mimeType: "application/octet-stream", buffer: Buffer.from(lhRun) },
    { name: "rh_bi1.gii", mimeType: "application/octet-stream", buffer: Buffer.from(rhRun) },
  ]);
  await page.locator("#aperturesInput").setInputFiles({ name: "aps_synth.mat", mimeType: "application/octet-stream", buffer: Buffer.from(apMat) });
  await page.locator("#scalingFactor").fill("1");
  await page.locator("#scalingFactor").dispatchEvent("change");
  await page.locator("#hrf").selectOption("vertex");
  await page.locator("#vertexHrfInput").setInputFiles(
    [...hrfGiis, ...rhHrfGiis].map(({ name, bytes }) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(bytes) })),
  );
  await expect(page.locator("#vertexHrfInfo")).toContainText("5 vertices");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Reverse-correlation maps ready", { timeout: 60000 });
});

test("volumetric 3D NIfTI seed maps and voxel-wise HRF run end-to-end", async ({ page }) => {
  test.setTimeout(180000);
  const apMat = syntheticApertures(60);
  const p0 = [5.0, 14.0, 1.0, 1.0, 5.0];
  const p1 = [7.5, 17.5, 1.3, 1.2, 7.0];
  const courses = synthCourses(apMat, [
    { params: [-0.5, 0.5, 0.5], hrfParams: p0, noise: 0.005 },
    { params: [0.5, -0.5, 0.6], hrfParams: p1, noise: 0.005 },
    { params: [0.0, 0.0, 0.5], hrfParams: p0, noise: 0.005 },
    { params: [-0.3, -0.3, 0.5], hrfParams: p1, noise: 0.005 },
  ]);
  const vol4d = makeVolume4D(courses, [2, 2, 1]);
  const volDesc = {
    dims: [2, 2, 1],
    pixdim: [2, 2, 2],
    affine: [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]],
    sformCode: 1,
    qformCode: 0,
    xyztUnits: 2,
  };
  const hrfNiis = samsrf.exportNiis({
    values: [...samsrf.VERTEX_HRF_PARAMS],
    vertices: 4,
    data: Float64Array.from([
      p0[0], p1[0], p0[0], p1[0],
      p0[1], p1[1], p0[1], p1[1],
      p0[2], p1[2], p0[2], p1[2],
      p0[3], p1[3], p0[3], p1[3],
      p0[4], p1[4], p0[4], p1[4],
    ]),
  }, "vol_hrf_fits", volDesc);
  const seedNiis = samsrf.exportNiis({
    values: ["R^2", "x0", "y0", "Sigma"],
    vertices: 4,
    data: Float64Array.from([
      0.9, 0.9, 0.9, 0.9,
      -0.45, 0.45, 0.05, -0.25,
      0.45, -0.45, 0.05, -0.25,
      0.5, 0.6, 0.5, 0.5,
    ]),
  }, "vol_prior", volDesc);

  await page.goto("./");
  await page.locator("#runsInput").setInputFiles({ name: "sub01_bold.nii", mimeType: "application/octet-stream", buffer: Buffer.from(vol4d) });
  await page.locator("#aperturesInput").setInputFiles({ name: "aps_synth.mat", mimeType: "application/octet-stream", buffer: Buffer.from(apMat) });
  await page.locator("#advancedSettings").evaluate((el) => { el.open = true; });
  const volModel = {
    Name: "pRF_VolSeedHrf",
    Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    Param_Names: ["x0", "y0", "Sigma"],
    Scaled_Param: [1, 1, 1],
    Only_Positive: [0, 0, 1],
    Scaling_Factor: 1,
    TR: 1,
    Hrf: "vol_hrf_fits",
    Aperture_File: "aps_synth",
    Polar_Search_Space: false,
    Param1: [-0.5, 0.5],
    Param2: [-0.5, 0.5],
    Param3: [0.5],
    Fine_Fit_Threshold: 0.01,
  };
  await page.locator("#modelJson").fill(JSON.stringify(volModel));
  await page.locator("#modelJson").dispatchEvent("change");
  await page.locator("#vertexHrfInput").setInputFiles(
    hrfNiis.map(({ name, bytes }) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(bytes) })),
  );
  await page.locator("#seedSection").evaluate((el) => { el.open = true; });
  await page.locator("#seedMapsInput").setInputFiles(
    seedNiis.map(({ name, bytes }) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(bytes) })),
  );
  await expect(page.locator("#seedSourceInfo")).toContainText("4 voxels");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("pRF maps ready", { timeout: 60000 });

  const entries = await downloadZip(page);
  const provKey = Object.keys(entries).find((k) => k.endsWith("_provenance.json"));
  const prov = JSON.parse(new TextDecoder().decode(entries[provKey]));
  expect(prov.space).toBe("volume");
  expect(prov.vertexHrf).toBeTruthy();
  expect(prov.seedFineFit).toBeTruthy();
});
