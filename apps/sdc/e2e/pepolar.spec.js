// Browser tests of the clean-room B-spline PE-polar method (@neurodesk/pepolar, Apache-2.0)
// against `vite preview`: spatially varying phantom field agreement with PyHySCO (sign and
// correlation), intent_code 2016 coefficients, unequal readout times + odd dimensions, the readout
// box's 0.05 s default, the
// pinned ds005134-slab example with pepolar selected, and the `pepolar` automation operation.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { createNiftiFromData, createNiftiHeaderFromVolume, readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import examples from "../examples.json" with { type: "json" };
import { TRT, adoptPair, routeExample, syntheticPair } from "./fixtures.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

async function downloadText(page, label) {
  const event = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: label }).getByRole("button", { name: "Download" }).click();
  return readFileSync(await (await event).path(), "utf8");
}

async function downloadVolume(page, label) {
  const event = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: label }).getByRole("button", { name: "Download" }).click();
  return gunzipSync(readFileSync(await (await event).path()));
}

function correlation(a, b, mask) {
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < a.length; i++) {
    if (mask && !mask[i]) continue;
    n++; sa += a[i]; sb += b[i]; saa += a[i] * a[i]; sbb += b[i] * b[i]; sab += a[i] * b[i];
  }
  return (sab - (sa * sb) / n) / Math.sqrt((saa - (sa * sa) / n) * (sbb - (sb * sb) / n));
}

// Smooth ellipsoid phantom distorted by a spatially varying field bump (Hz) along j / j-.
// A spatially varying field (not a constant shift) is identifiable even when rigid movement is estimated.
function spatiallyVaryingPair() {
  const [nx, ny, nz] = [28, 28, 20];
  const phantom = (x, y, z) => {
    const r = ((x - 14) / 9.5) ** 2 + ((y - 14) / 10) ** 2 + ((z - 10) / 7) ** 2;
    return 1000 / (1 + Math.exp((r - 1) * 8)) + 280 * Math.exp(-((x - 10) ** 2 + (y - 16) ** 2 + (z - 10) ** 2) / 8);
  };
  const field = (x, y, z) => 45 * Math.exp(-((x - 16) ** 2 + (y - 12) ** 2 + (z - 9) ** 2) / 36) - 10;
  const acquire = (v) => {
    const out = new Float32Array(nx * ny * nz);
    const d = (x, y, z) => field(x, y, z) * TRT * v;
    for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
      let source = y;
      for (let k = 0; k < 50; k++) source = y - d(x, source, z);
      const jacobian = 1 + (d(x, source + 1e-3, z) - d(x, source - 1e-3, z)) / 2e-3;
      out[(z * ny + y) * nx + x] = phantom(x, source, z) / jacobian;
    }
    return out;
  };
  const header = createNiftiHeaderFromVolume({
    hdr: { dims: [4, nx, ny, nz, 2, 1, 1, 1], pixDims: [1, 2, 2, 2, 1, 1, 1, 1], affine: [[2, 0, 0, -28], [0, 2, 0, -28], [0, 0, 2, -20], [0, 0, 0, 1]] },
  });
  const header3d = createNiftiHeaderFromVolume({
    hdr: { dims: [3, nx, ny, nz, 1, 1, 1, 1], pixDims: [1, 2, 2, 2, 1, 1, 1, 1], affine: [[2, 0, 0, -28], [0, 2, 0, -28], [0, 0, 2, -20], [0, 0, 0, 1]] },
  });
  const ap = acquire(-1);
  const ap4d = new Float32Array(2 * nx * ny * nz);
  ap4d.set(ap, 0);
  ap4d.set(ap, nx * ny * nz);
  const pa = acquire(1);
  const mask = new Uint8Array(nx * ny * nz);
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    if (phantom(x, y, z) > 200) mask[(z * ny + y) * nx + x] = 1;
  }
  const json = (value) => Buffer.from(JSON.stringify(value));
  return {
    mask,
    files: [
      { name: "sub-01_dir-AP_dwi.nii.gz", mimeType: "application/gzip", buffer: gzipSync(Buffer.from(createNiftiFromData(ap4d, header, { dims: [nx, ny, nz, 2] }))) },
      { name: "sub-01_dir-AP_dwi.json", mimeType: "application/json", buffer: json({ PhaseEncodingDirection: "j-", TotalReadoutTime: TRT }) },
      { name: "sub-01_dir-AP_dwi.bval", mimeType: "text/plain", buffer: Buffer.from("0 0") },
      { name: "sub-01_dir-PA_epi.nii.gz", mimeType: "application/gzip", buffer: gzipSync(Buffer.from(createNiftiFromData(pa, header3d, { dims: [nx, ny, nz] }))) },
      { name: "sub-01_dir-PA_epi.json", mimeType: "application/json", buffer: json({ PhaseEncodingDirection: "j", TotalReadoutTime: TRT }) },
    ],
  };
}

test("B-spline PE-polar estimates a spatially varying field with PyHySCO's sign and writes intent 2016 coefficients", async ({ page }) => {
  const { files, mask } = spatiallyVaryingPair();
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles(files);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Field estimated", { timeout: 60000 });
  const pyhysco = readNiftiFrames(await downloadVolume(page, "Field map (Hz)")).data;

  await page.locator("#method").selectOption("pepolar");
  await expect(page.locator("#pairHint")).toContainText("jointly aligned and unwarped");
  await page.locator("#imageInput").setInputFiles(files);
  await expect(page.locator("#fileInfo")).toContainText("b = 0 mean of 2/2");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Field estimated with B-spline PE-polar", { timeout: 120000 });

  for (const label of ["Field map (Hz)", "Corrected image 1 (QC)", "Corrected image 2 (QC)", "B-spline field coefficients", "Head movement parameters", "Acquisition parameters"]) {
    await expect(page.locator("#resultList")).toContainText(label);
  }
  const pepolar = readNiftiFrames(await downloadVolume(page, "Field map (Hz)")).data;
  expect(pepolar.length).toBe(pyhysco.length);
  expect(pepolar.every(Number.isFinite)).toBe(true);
  const r = correlation(pepolar, pyhysco, mask);
  expect(r, `B-spline PE-polar vs PyHySCO field correlation inside object ${r.toFixed(3)}`).toBeGreaterThan(0.85);

  const coefBytes = await downloadVolume(page, "B-spline field coefficients");
  const coefView = new DataView(coefBytes.buffer, coefBytes.byteOffset);
  expect(coefView.getInt16(68, true)).toBe(2016);
});

test("B-spline PE-polar handles unequal readout times and odd spatial dimensions", async ({ page }) => {
  const files = syntheticPair({ dims: [9, 41, 5] });
  files[4] = {
    ...files[4],
    buffer: Buffer.from(JSON.stringify({ PhaseEncodingDirection: "j", TotalReadoutTime: 0.075 })),
  };
  await page.goto("/");
  await page.locator("#method").selectOption("pepolar");
  await page.locator("#imageInput").setInputFiles(files);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Field estimated with B-spline PE-polar", { timeout: 120000 });
  const field = readNiftiFrames(await downloadVolume(page, "Field map (Hz)"));
  expect(field.dims).toEqual([9, 41, 5]);
  expect(field.data.every(Number.isFinite)).toBe(true);
  // Unequal sidecar values are each image's own, so there is no shared box to edit.
  await expect(page.locator("#pairReadoutField")).toBeHidden();
  expect(await downloadText(page, "Acquisition parameters")).toBe("0 -1 0 0.05\n0 1 0 0.075\n");
  // Swapping the field reference swaps each image's readout time along with it.
  await page.locator("#reference").selectOption({ label: "sub-01_dir-PA_epi.nii.gz" });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Field estimated with B-spline PE-polar", { timeout: 120000 });
  expect(await downloadText(page, "Acquisition parameters")).toBe("0 1 0 0.075\n0 -1 0 0.05\n");
  expect(JSON.parse(await downloadText(page, "Field map sidecar"))).toMatchObject({ TotalReadoutTime: 0.075, TotalReadoutTimeSource: "sidecar" });
});

test("B-spline PE-polar runs without TotalReadoutTime with the box's 0.05 s", async ({ page }) => {
  await page.goto("/");
  await page.locator("#method").selectOption("pepolar");
  await page.locator("#imageInput").setInputFiles(syntheticPair({ readout: null }));
  await expect(page.locator("#pairReadout")).toHaveValue("0.05");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Field estimated with B-spline PE-polar", { timeout: 120000 });
  expect(await downloadText(page, "Acquisition parameters")).toBe("0 -1 0 0.05\n0 1 0 0.05\n");
  expect(JSON.parse(await downloadText(page, "Field map sidecar"))).toMatchObject({ TotalReadoutTime: 0.05, TotalReadoutTimeSource: "default" });
});

test("loading the reverse-PE example while B-spline PE-polar is selected keeps the method and estimates the slab field", async ({ page, context }) => {
  const slab = examples.find((entry) => entry.id === "ds005134-slab");
  await routeExample(context, slab.files.map((file) => file.url));
  await page.goto("/");
  await page.locator("#method").selectOption("pepolar");
  await selectExample(page, slab.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60000 });
  await expect(page.locator("#method")).toHaveValue("pepolar");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Field estimated with B-spline PE-polar", { timeout: 120000 });
  const field = readNiftiFrames(await downloadVolume(page, "Field map (Hz)"));
  expect(field.data.every(Number.isFinite)).toBe(true);
  const coefBytes = await downloadVolume(page, "B-spline field coefficients");
  expect(new DataView(coefBytes.buffer, coefBytes.byteOffset).getInt16(68, true)).toBe(2016);
});

test("the pepolar automation operation estimates the field and returns all seven artifacts", async ({ page }) => {
  const snapshot = () => page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  const start = () => page.evaluate(() => globalThis.neurodeskAutomation.dispatch("start", { operation: "pepolar", parameters: { totalReadoutTime: 0.07 } }));
  await page.goto("/");
  await adoptPair(page);
  await start();
  await expect.poll(async () => (await snapshot()).state, { timeout: 120000 }).toBe("succeeded");
  const { report } = await snapshot();
  expect(report.provenance).toMatchObject({ method: "pepolar-bspline-clean-room", reference: "image1_sub-01_dir-AP_dwi.nii.gz", totalReadoutTimes: [0.07, 0.07], totalReadoutTimeSources: ["entered", "entered"] });
  expect(Object.keys(report.artifacts).sort()).toEqual(["acqparams", "corrected1", "corrected2", "field", "fieldcoef", "movpar", "sidecar"]);

  // An explicit totalReadoutTime also overrides unequal sidecar readout times.
  const unequal = syntheticPair();
  unequal[4] = { ...unequal[4], buffer: Buffer.from(JSON.stringify({ PhaseEncodingDirection: "j", TotalReadoutTime: 0.075 })) };
  await page.reload();
  await adoptPair(page, unequal);
  await start();
  await expect.poll(async () => (await snapshot()).state, { timeout: 120000 }).toBe("succeeded");
  expect((await snapshot()).report.provenance).toMatchObject({ totalReadoutTimes: [0.07, 0.07], totalReadoutTimeSources: ["entered", "entered"] });
});
