// Synb0-DisCo in the browser: its controls (SyN-SDC's inputs without the prior, the registration
// choice or the DWI mask), the refusal while its model files are not hosted, and a whole run
// against packages/sdc's Node pipeline on the same inputs.
import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { syntheticPair } from "./fixtures.mjs";

const manifest = JSON.parse(readFileSync(new URL("../../../models/sdc-synb0.manifest.json", import.meta.url), "utf8"));
const HOUR = 3600000;

/** A small DWI series (b = 0, 0, 1000) with its sidecar and a T1w, for setInputFiles. */
function synFiles() {
  const [dwi, , bval, image] = syntheticPair();
  return [
    dwi,
    { name: "sub-01_dir-AP_dwi.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ PhaseEncodingDirection: "j-", TotalReadoutTime: 0.05 })) },
    bval,
    { name: "sub-01_dir-AP_dwi.bvec", mimeType: "text/plain", buffer: Buffer.from("0 0 1\n0 0 0\n0 0 0\n") },
    { ...image, name: "sub-01_T1w.nii.gz" },
  ];
}

/** The voxels of a little-endian NIfTI-1 file (gzipped or not) of uint8 or float32 data. */
function voxels(bytes) {
  const raw = bytes[0] === 0x1f ? gunzipSync(bytes) : bytes;
  const data = raw.buffer.slice(raw.byteOffset + raw.readFloatLE(108), raw.byteOffset + raw.length);
  const datatype = raw.readInt16LE(70);
  if (datatype === 2) return new Uint8Array(data);
  if (datatype === 16) return new Float32Array(data);
  throw new Error(`NIfTI datatype ${datatype} is not uint8 or float32.`);
}

const median = (values) => Float64Array.from(values).sort()[Math.floor(values.length / 2)];

test("Synb0-DisCo takes SyN-SDC's inputs, keeps them across the switch, and refuses to run while its models are not hosted", async ({ page }) => {
  await page.goto("/");
  await page.locator("#method").selectOption("syn");
  await page.locator("#imageInput").setInputFiles(synFiles());
  await expect(page.locator("#pairInfo")).toHaveText("T1w: sub-01_T1w.nii.gz");
  await page.locator("#method").selectOption("synb0");
  // The inputs stay; SyN-SDC's own settings go.
  await expect(page.locator("#pairInfo")).toHaveText("T1w: sub-01_T1w.nii.gz");
  await expect(page.locator("#runButton")).toHaveText("Correct distortion");
  await page.locator("#advancedSettings summary").click();
  await expect(page.locator("#priorField")).toBeHidden();
  await expect(page.locator("#registrationField")).toBeHidden();
  await expect(page.locator("#dwiMaskRow")).toBeHidden();
  await expect(page.locator("#t1wMaskInput")).toBeEnabled();
  test.skip(Boolean(manifest.base_url), "the model files are hosted");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("The Synb0-DisCo model files are not hosted yet");
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#runButton")).toBeEnabled();
});

// SDC_SYNB0_SESSION_DIR: a DWI series with its sidecar, bval and bvec, a *_T1w.nii.gz,
// reference_field.nii.gz (packages/sdc's Node field for them: src/synb0/node.js's correctFiles) and
// brain_mask.nii.gz on the DWI grid. The two fields are compared in the brain after the median
// offset is removed, as the evaluation scores fields: ONNX Runtime Web's synthetic b0 differs from
// ONNX Runtime for Node's by up to 0.04 %, which moves the field's constant level (a translation
// along the phase-encoding axis) by up to about 0.15 Hz.
// SDC_SYNB0_MODEL_DIR, if set, serves the manifest's files from a local copy. Tagged slow, not heavy
// with a CPU owner, until the models and a whole-brain example are hosted and a CPU provisioner
// can supply the session (scripts/lib/e2e-test-data.mjs lists it as unpublished).
test("Synb0-DisCo in the browser writes the Node pipeline's field", { tag: "@slow" }, async ({ page }, testInfo) => {
  const sessionDir = process.env.SDC_SYNB0_SESSION_DIR;
  test.skip(!sessionDir, "set SDC_SYNB0_SESSION_DIR");
  test.skip(!manifest.base_url, "the model files are not hosted yet");
  test.setTimeout(HOUR);
  const modelDir = process.env.SDC_SYNB0_MODEL_DIR;
  if (modelDir) {
    for (const asset of manifest.assets) {
      await page.context().route(manifest.base_url + asset.filename, (route) => route.fulfill({ status: 200, body: readFileSync(join(modelDir, asset.filename)), contentType: "application/octet-stream" }));
    }
  }
  const names = readdirSync(sessionDir).filter((name) => !["reference_field.nii.gz", "brain_mask.nii.gz"].includes(name));
  await page.goto("/");
  await page.locator("#method").selectOption("synb0");
  await page.locator("#imageInput").setInputFiles(names.map((name) => join(sessionDir, name)));
  await expect(page.locator("#pairInfo")).toHaveText(/^T1w: /, { timeout: 60000 });
  const started = Date.now();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Distortion corrected", { timeout: HOUR - 120000 });
  await expect(page.locator("#technicalLog")).toContainText(/Registration check: the T1w brain overlaps the template's brain by a Dice of 0\.\d+/);
  // The field and the synthetic b0 are kept in the test's output folder, for a closer look.
  const download = async (label) => {
    const event = page.waitForEvent("download", { timeout: 30000 });
    await page.locator("#resultList .nd-volume-toggle", { hasText: label }).getByRole("button", { name: "Download" }).click();
    const file = await event;
    const path = testInfo.outputPath(file.suggestedFilename());
    await file.saveAs(path);
    return readFileSync(path);
  };
  await download("Synthetic undistorted b0");
  await page.waitForTimeout(1100);
  const field = voxels(await download("Field map (Hz)"));
  const reference = voxels(readFileSync(join(sessionDir, "reference_field.nii.gz")));
  const brain = voxels(readFileSync(join(sessionDir, "brain_mask.nii.gz")));
  expect(field.length).toBe(reference.length);
  expect(brain.length).toBe(reference.length);
  const differences = [];
  field.forEach((value, i) => brain[i] > 0 && differences.push(value - reference[i]));
  const offset = median(differences);
  const residual = Float64Array.from(differences, (d) => Math.abs(d - offset)).sort();
  const result = { minutes: (Date.now() - started) / 60000, offset, median: median(residual), p99: residual[Math.floor(0.99 * residual.length)] };
  console.log(JSON.stringify(result));
  expect(result.median).toBeLessThan(0.1);
  expect(result.p99).toBeLessThan(1);
  expect(Math.abs(offset)).toBeLessThan(0.5);
});
