// SyN-SDC in the browser: the acquisition fields and their refusal, the mask fields, the example
// end to end against packages/sdc's Node pipeline (e2e/syn-reference.json, written by
// scripts/syn-node-reference.mjs), cancellation and a retry after a failed prior download.
// MindGrab runs on its CPU modules, which headless Chromium can finish (#394).
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { routeExample, syntheticPair } from "./fixtures.mjs";
import { synthetic as syntheticSyn } from "../../../packages/sdc/test/syn-fixture.js";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const manifest = JSON.parse(readFileSync(new URL("../../../models/sdc.manifest.json", import.meta.url), "utf8"));
const reference = JSON.parse(readFileSync(new URL("./syn-reference.json", import.meta.url), "utf8"));
const example = examples.find((entry) => entry.method === "syn");
const exampleUrls = examples.flatMap((entry) => entry.files.map((file) => file.url));
const HOUR = 3600000;

/** A small DWI series (b = 0, 0, 1000) with the given sidecar and a T1w, for setInputFiles. */
function synFiles(sidecar) {
  const [dwi, , bval, image] = syntheticPair();
  return [
    dwi,
    { name: "sub-01_dir-AP_dwi.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(sidecar)) },
    bval,
    { name: "sub-01_dir-AP_dwi.bvec", mimeType: "text/plain", buffer: Buffer.from("0 0 1\n0 0 0\n0 0 0\n") },
    { ...image, name: "sub-01_T1w.nii.gz" },
  ];
}

/** Drops files on the viewer, as a person does; the shell's page drop routes them. */
async function dropFiles(page, files) {
  const box = await page.locator("#gl1").boundingBox();
  const payload = files.map((entry) => [entry.name, Array.from(entry.buffer)]);
  await page.locator("#gl1").dispatchEvent("drop", {
    dataTransfer: await page.evaluateHandle((entries) => {
      const transfer = new DataTransfer();
      for (const [name, bytes] of entries) transfer.items.add(new File([new Uint8Array(bytes)], name));
      return transfer;
    }, payload),
    bubbles: true,
    cancelable: true,
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height / 2,
  });
}

async function chooseSyn(page) {
  await page.goto("/");
  await page.locator("#method").selectOption("syn");
  await expect(page.locator("#runButton")).toHaveText("Correct distortion");
}

test("SyN-SDC asks only for a missing direction, and its readout box starts from the sidecar or 0.05 s", async ({ page }) => {
  await chooseSyn(page);
  await page.locator("#imageInput").setInputFiles(synFiles({ EchoTime: 0.09 }));
  await expect(page.locator("#fileInfo")).toHaveText("DWI: sub-01_dir-AP_dwi.nii.gz · 8×40×4×3 · b = 0 mean of 2");
  await expect(page.locator("#pairInfo")).toHaveText("T1w: sub-01_T1w.nii.gz");
  await expect(page.locator("#statusText")).toHaveText("No sidecar gives the phase-encoding direction; enter it; the total readout time is 0.05 s unless you change it");
  await expect(page.locator("#directionField")).toBeVisible();
  await expect(page.locator("#readoutField")).toBeVisible();
  await expect(page.locator("#readout")).toHaveValue("0.05");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("The phase-encoding direction is missing");
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await page.locator("#direction").selectOption("j-");
  await page.locator("#readout").fill("");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Enter the total readout time as a positive number of seconds");
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);

  // EffectiveEchoSpacing without a direction: loading resets the direction and the readout follows the chosen axis (40 lines).
  await page.locator("#imageInput").setInputFiles(synFiles({ EffectiveEchoSpacing: 0.0005 }));
  await expect(page.locator("#direction")).toHaveValue("");
  await expect(page.locator("#readout")).toHaveValue("0.05");
  await page.locator("#direction").selectOption("j-");
  await expect(page.locator("#readout")).toHaveValue("0.0195");

  // A sidecar with both hides the direction and fills the box.
  await page.locator("#imageInput").setInputFiles(synFiles({ PhaseEncodingDirection: "j-", EffectiveEchoSpacing: 0.0005 }));
  await expect(page.locator("#statusText")).toHaveText("sub-01_dir-AP_dwi.nii.gz and sub-01_T1w.nii.gz loaded");
  await expect(page.locator("#directionField")).toBeHidden();
  await expect(page.locator("#readoutField")).toBeVisible();
  await expect(page.locator("#readout")).toHaveValue("0.0195");
});

test("a page drop keeps a DWI series and its T1w together, and PyHySCO pairs never reach the masks", async ({ page }) => {
  await chooseSyn(page);
  await dropFiles(page, synFiles({ PhaseEncodingDirection: "j-", TotalReadoutTime: 0.05 }));
  await expect(page.locator("#pairInfo")).toHaveText("T1w: sub-01_T1w.nii.gz");
  await expect(page.locator("#fileInfo")).toContainText("DWI: sub-01_dir-AP_dwi.nii.gz");
  await expect(page.locator("#clearMasks")).toBeHidden();
  for (const id of ["dwiMaskInput", "t1wMaskInput"]) {
    await expect(page.locator(`#${id}`)).toHaveJSProperty("files.length", 0);
    await expect(page.locator(`#${id}`)).toHaveAttribute("data-neurodesk-input", "mask");
  }

  await page.locator("#method").selectOption("pyhysco");
  await expect(page.locator("#dwiMaskInput")).toBeDisabled();
  await expect(page.locator("#t1wMaskInput")).toBeDisabled();
  await dropFiles(page, syntheticPair());
  await expect(page.locator("#fileInfo")).toHaveText("Image 1: sub-01_dir-AP_dwi.nii.gz · j- · b = 0 mean of 2/3");
  await expect(page.locator("#pairInfo")).toHaveText("Image 2: sub-01_dir-PA_epi.nii.gz · j");
});

test("SyN-SDC takes uploaded brain masks in place of MindGrab's", async ({ page }) => {
  await chooseSyn(page);
  await page.locator("#imageInput").setInputFiles(synFiles({ PhaseEncodingDirection: "j-", TotalReadoutTime: 0.05 }));
  await page.locator("#advancedSettings > summary").click();
  const [, , , mask] = syntheticPair();
  // setInputFiles does not wait for an enabled input; loading the images disables the masks.
  await expect(page.locator("#dwiMaskInput")).toBeEnabled();
  await page.locator("#dwiMaskInput").setInputFiles({ ...mask, name: "dwi_mask.nii.gz" });
  await expect(page.locator("#statusText")).toHaveText("dwi_mask.nii.gz will be the DWI brain mask");
  await expect(page.locator("#t1wMaskInput")).toBeEnabled();
  await page.locator("#t1wMaskInput").setInputFiles({ ...mask, name: "t1w_mask.nii.gz" });
  await expect(page.locator("#statusText")).toHaveText("t1w_mask.nii.gz will be the T1w brain mask");
  await expect(page.locator("#clearMasks")).toBeVisible();
  await page.locator("#clearMasks").click();
  await expect(page.locator("#statusText")).toHaveText("Using MindGrab brain masks");
  await expect(page.locator("#clearMasks")).toBeHidden();
});

test("SyN-SDC greedy registration disables the prior, fetches no prior files and runs in the browser worker", async ({ page }) => {
  test.setTimeout(300000);
  const subject = syntheticSyn();
  let priorRequests = 0;
  await page.context().route(`${manifest.base_url}**`, (route) => {
    priorRequests++;
    return route.abort();
  });
  await chooseSyn(page);
  await page.locator("#imageInput").setInputFiles([
    { name: "sub-01_dir-AP_dwi.nii.gz", mimeType: "application/gzip", buffer: Buffer.from(subject.dwi) },
    { name: "sub-01_dir-AP_dwi.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(subject.sidecar)) },
    { name: "sub-01_dir-AP_dwi.bval", mimeType: "text/plain", buffer: Buffer.from(subject.bval) },
    { name: "sub-01_dir-AP_dwi.bvec", mimeType: "text/plain", buffer: Buffer.from(subject.bvec) },
    { name: "sub-01_T1w.nii.gz", mimeType: "application/gzip", buffer: Buffer.from(subject.t1w) },
  ]);
  await expect(page.locator("#statusText")).toHaveText("sub-01_dir-AP_dwi.nii.gz and sub-01_T1w.nii.gz loaded");
  await page.locator("#advancedSettings > summary").click();
  await expect(page.locator("#prior")).toBeEnabled();
  await page.locator("#registration").selectOption("greedy");
  await expect(page.locator("#prior")).toBeDisabled();
  await page.locator("#registration").selectOption("ants");
  await expect(page.locator("#prior")).toBeEnabled();
  await page.locator("#registration").selectOption("greedy");
  await expect(page.locator("#prior")).toBeDisabled();
  await page.locator("#dwiMaskInput").setInputFiles({ name: "dwi_mask.nii.gz", mimeType: "application/gzip", buffer: Buffer.from(subject.epiMask) });
  await expect(page.locator("#statusText")).toHaveText("dwi_mask.nii.gz will be the DWI brain mask");
  await page.locator("#t1wMaskInput").setInputFiles({ name: "t1w_mask.nii.gz", mimeType: "application/gzip", buffer: Buffer.from(subject.t1wMask) });
  await expect(page.locator("#statusText")).toHaveText("t1w_mask.nii.gz will be the T1w brain mask");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Distortion corrected", { timeout: 240000 });
  expect(priorRequests).toBe(0);
  await expect(page.locator("#prior")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toContainText("Registration: greedy");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(12);
  // Download the field map and check that the browser worker recovered the expected signed shift.
  const fieldRow = page.locator("#resultList .nd-volume-toggle", { hasText: "Field map (Hz)" });
  const downloadEvent = page.waitForEvent("download", { timeout: 30000 });
  await fieldRow.getByRole("button", { name: "Download" }).click();
  const download = await downloadEvent;
  const raw = gunzipSync(readFileSync(await download.path()));
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const offset = view.getFloat32(108, true);
  const [nx, ny, nz] = subject.dims;
  const data = new Float32Array(raw.buffer, raw.byteOffset + offset, nx * ny * nz);
  let minAnterior = Infinity;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const y = 3 * j - 43;
      const z = 3 * k - 30;
      if (y <= 10 || Math.abs(z) >= 15) continue;
      for (let i = 0; i < nx; i++) {
        const v = data[i + nx * (j + ny * k)];
        if (v < minAnterior) minAnterior = v;
      }
    }
  }
  expect(minAnterior).toBeLessThan(-10);
});

test("a SyN-SDC run after a failed prior download can run again and be cancelled", async ({ page }) => {
  test.skip(!process.env.SDC_EXAMPLE_DIR, "set SDC_EXAMPLE_DIR (node scripts/e2e-test-data.mjs sdc --cpu)");
  test.setTimeout(600000);
  await routeExample(page.context(), exampleUrls);
  const atlas = manifest.base_url + manifest.assets[0].filename;
  let failures = 0;
  await page.context().route(atlas, (route) => {
    if (failures) return route.fallback();
    failures++;
    return route.fulfill({ status: 503, body: "" });
  });
  await page.goto("/");
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 120000 });
  await expect(page.locator("#method")).toHaveValue("syn");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveClass(/error/, { timeout: 120000 });
  expect(failures).toBe(1);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/Building the EPI reference|Brain masks/, { timeout: 300000 });
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("SyN-SDC on the example writes the Node pipeline's outputs", { tag: ['@heavy', '@cpu-owned'] }, async ({ page }) => {
  test.skip(!process.env.SDC_EXAMPLE_DIR, "set SDC_EXAMPLE_DIR (node scripts/e2e-test-data.mjs sdc --cpu)");
  test.setTimeout(4 * HOUR);
  await routeExample(page.context(), exampleUrls);
  await page.goto("/");
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(example.id);
  await expect(page.locator("#fileInfo")).toHaveText("DWI: sub-01_dir-AP_desc-slab_dwi.nii.gz · 67×92×10×137 · b = 0 mean of 13", { timeout: 120000 });
  await expect(page.locator("#pairInfo")).toHaveText("T1w: sub-01_run-001_T1w.nii.gz");
  await expect(page.locator("#directionField")).toBeHidden();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Distortion corrected", { timeout: 4 * HOUR - 300000 });
  await expect(page.locator("#technicalLog")).toContainText("MindGrab brain masks on cpu, cpu");
  await expect(page.locator("#technicalLog")).toContainText(/Field in the DWI brain mask \(\d+ voxels\): median \|f\| [\d.]+ Hz/);

  const rows = page.locator("#resultList .nd-volume-toggle");
  const downloaded = {};
  for (let i = 0; i < (await rows.count()); i++) {
    // Chromium suppresses the eleventh download in a one-second burst.
    // Pace these real button clicks so all twelve outputs reach the hash check.
    if (i) await page.waitForTimeout(1100);
    const event = page.waitForEvent("download", { timeout: 30000 });
    await rows.nth(i).getByRole("button", { name: "Download" }).click();
    const download = await event;
    const bytes = readFileSync(await download.path());
    const name = download.suggestedFilename();
    downloaded[name] = createHash("sha256").update(name.endsWith(".gz") ? gunzipSync(bytes) : bytes).digest("hex");
  }
  console.log(JSON.stringify({ downloaded }, null, 2));
  for (const [name, sha256] of Object.entries(reference.outputs)) expect(downloaded[name], name).toBe(sha256);
  expect(Object.keys(downloaded)).toEqual(expect.arrayContaining(["sub-01_dir-AP_desc-beforeQC_b0.nii.gz", "sub-01_dir-AP_desc-afterQC_b0.nii.gz"]));
});
