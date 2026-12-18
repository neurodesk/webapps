import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti";
import { assertHardwareAdapter, gpuBrowser, hardwareGpu, readAdapterInfo } from "../../../test-utils/hardware-gpu.mjs";
import { readNpz } from "../src/npz.js";
import { readTransformGrid } from "../src/result.js";
import { download, registerNextBrainSection, upload } from "./nextbrain-browser.mjs";

const fixtures = process.env.HISTO2MRI_GPU_FIXTURES;
const full = process.env.HISTO2MRI_FULL_WEBGPU === "1";
test.skip(!fixtures, "Provision the pinned NextBrain data with scripts/e2e-test-data.mjs.");
test.use({ ...gpuBrowser, serviceWorkers: "block" });

function assertPreparation(actualMri, actualMask, cpuMri, cpuMask) {
  const volume = (bytes, ctor) => parseNiftiVolume(gunzipSync(bytes), { OutputCtor: ctor });
  const actual = volume(actualMri, Float32Array);
  const expected = volume(cpuMri, Float32Array);
  const mask = volume(actualMask, Uint8Array);
  const expectedMask = volume(cpuMask, Uint8Array);
  // The affine rows are typed arrays, which Array.prototype.flat does not flatten.
  const flat = affine => affine.flatMap(row => Array.from(row));
  for (const other of [mask, expected, expectedMask]) {
    expect(other.dims).toEqual(actual.dims);
    expect(Math.max(...flat(other.affine).map((value, i) => Math.abs(value - flat(actual.affine)[i])))).toBeLessThan(1e-5);
  }
  let sum = 0;
  let overlap = 0;
  const intensityErrors = [];
  for (let i = 0; i < mask.imageData.length; i++) {
    const a = mask.imageData[i];
    const b = expectedMask.imageData[i];
    if (a > 1 || b > 1) throw new Error("The brain masks must be binary.");
    sum += a + b;
    overlap += a & b;
    const reference = expected.imageData[i];
    if (a && b && i % 37 === 0 && Math.abs(reference) > 1e-5) {
      intensityErrors.push(Math.abs(actual.imageData[i] - reference) / Math.abs(reference));
    }
  }
  intensityErrors.sort((a, b) => a - b);
  expect(2 * overlap / sum, "brain mask Dice").toBeGreaterThanOrEqual(0.9999);
  expect(intensityErrors[Math.floor(intensityErrors.length * 0.95)], "95th percentile relative T1w difference").toBeLessThan(1e-4);
}

async function assertGrid(actualBytes, referenceBytes) {
  const read = async bytes => readTransformGrid(await readNpz(new Uint8Array(bytes)));
  const [actual, reference] = await Promise.all([read(actualBytes), read(referenceBytes)]);
  expect([actual.width, actual.height, actual.mriSize]).toEqual([reference.width, reference.height, reference.mriSize]);
  expect(actual.mriSpacing).toEqual(reference.mriSpacing);
  const mm = [];
  const scale = reference.mriSize.map((size, axis) => (size - 1) * reference.mriSpacing[axis]);
  let maxHistologyDifference = 0;
  for (let i = 0; i < actual.valid.length; i++) {
    if (!actual.valid[i] || !reference.valid[i]) continue;
    maxHistologyDifference = Math.max(maxHistologyDifference,
      Math.abs(actual.xyHist[2 * i] - reference.xyHist[2 * i]),
      Math.abs(actual.xyHist[2 * i + 1] - reference.xyHist[2 * i + 1]));
    mm.push(Math.hypot(...scale.map((factor, axis) => factor * (actual.xyz[3 * i + axis] - reference.xyz[3 * i + axis]))));
  }
  expect(maxHistologyDifference).toBeLessThan(1e-4);
  expect(mm.length).toBeGreaterThanOrEqual(0.99 * reference.validCount);
  mm.sort((a, b) => a - b);
  expect(mm[Math.floor(mm.length * 0.95)], "95th percentile grid displacement (mm)").toBeLessThan(1.0);
}

test("NextBrain raw MRI preparation agrees with the CPU reference", { tag: ["@heavy", "@gpu-owned"] }, async ({ page }) => {
  test.skip(!hardwareGpu, "Run this reference on a hardware WebGPU adapter.");
  test.setTimeout(600000);
  const directory = full ? fixtures : join(fixtures, "crop");
  await page.goto("/");
  assertHardwareAdapter(await readAdapterInfo(page));
  await upload(page, "mri", join(directory, "raw_T1w.nii.gz"));
  await page.locator("#preprocessMri").check();
  await page.locator("#preprocessMriButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^MRI prepared in the browser/, { timeout: 300000 });
  const matrix = await download(page, "prepared-mri");
  const mask = await download(page, "prepared-mask");
  assertPreparation(matrix, mask, await readFile(join(directory, "cpu_T1w.nii.gz")), await readFile(join(directory, "cpu_brain_mask.nii.gz")));
  // The macOS CI lane uses the crop for its lower unified-memory requirement.
  // The full scan additionally registers the matched whole-hemisphere section.
  if (full) {
    const grid = await registerNextBrainSection(page, fixtures);
    await assertGrid(grid, await readFile(join(directory, "cpu_registration_grid.npz")));
  }
});
