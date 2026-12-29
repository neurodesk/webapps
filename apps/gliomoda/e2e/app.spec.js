import { test, expect } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { readVolume } from "@neurodesk/synthsr";
import { compareLabels } from "@neurodesk/gliomoda/results";
import { MODELS } from "@neurodesk/gliomoda/models";
import { runGlioModa } from "@neurodesk/gliomoda/node";
import { BRAIN_EXTRACTION_NOTICE, readNativeNifti } from "@neurodesk/brats-preprocess";
import reference from "../../../packages/gliomoda/validation/container-reference.json" with { type: "json" };

import { readContainerReference } from "../../../packages/gliomoda/validation/reference.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(await readFile(new URL("../examples.json", import.meta.url), "utf8"));
const example = examples[0];
const defaultModel = MODELS.find(({ id }) => id === "t1c-t2f-t1n-t2w");
const containerLabels = async (file) => readVolume(gunzipSync(await readContainerReference(file)).buffer);
const bytesOf = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);

async function loadExample(page) {
  await page.goto("./");
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled();
}

async function download(page, name) {
  if (!await page.locator("#outputSection").evaluate((element) => element.open)) {
    await page.locator("#outputSection summary").click();
  }
  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: name }).locator(".nd-download-btn").click();
  const file = await pending;
  return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

test("the example assigns each file to its sequence and picks the four-sequence model", async ({ page }) => {
  await loadExample(page);
  for (const { role, name } of example.files) {
    await expect(page.locator(`#${role}Select option:checked`)).toHaveText(name);
  }
  await expect(page.locator("#modelHint")).toHaveText("Model: T1c + FLAIR + T1 + T2");
  await page.locator("#advancedSettings summary").click();
  await expect(page.locator("#resEncL")).toBeEnabled();
  await page.locator("#t1nSelect").selectOption("");
  await expect(page.locator("#modelHint")).toHaveText("GlioMODA has no T1c + FLAIR + T2 model. Add or remove a sequence.");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#resEncL")).toBeDisabled();
  await page.locator("#t2wSelect").selectOption("");
  await expect(page.locator("#modelHint")).toHaveText("Model: T1c + FLAIR");
  await expect(page.locator("#runButton")).toBeEnabled();
  for (const role of ["t1c", "t2f"]) await page.locator(`#${role}Select`).selectOption("");
  await expect(page.locator("#modelHint")).toHaveText("Load at least one of T1c, FLAIR, T1 or T2.");
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("an off-grid image is accepted in Auto mode and refused by sequence role in Never mode", async ({ page }) => {
  await page.goto("./");
  const header = Buffer.alloc(352);
  header.writeInt32LE(348, 0);
  for (const [k, n] of [3, 182, 218, 182, 1, 1, 1, 1].entries()) header.writeInt16LE(n, 40 + 2 * k);
  header.writeInt16LE(2, 70);
  header.writeInt16LE(8, 72);
  for (let k = 0; k < 4; k++) header.writeFloatLE(1, 76 + 4 * k);
  header.writeFloatLE(352, 108);
  header.write("n+1\0", 344, "latin1");
  const offGridFile = { name: "mni_t1c.nii", mimeType: "application/octet-stream", buffer: Buffer.concat([header, Buffer.alloc(182 * 218 * 182)]) };

  await page.locator("#imageInput").setInputFiles(offGridFile);
  await expect(page.locator("#t1cSelect option:checked")).toHaveText("mni_t1c.nii");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#preprocess").selectOption("never");
  await expect(page.locator("#skullStrip")).toBeDisabled();
  await page.locator("#imageInput").setInputFiles(offGridFile);
  await expect(page.locator("#statusText")).toContainText("T1c is 182 × 218 × 182 at 1.00 × 1.00 × 1.00 mm. GlioMODA needs the 240 × 240 × 155, 1 mm BraTS/SRI24 grid.");
  await expect(page.locator("#statusText")).not.toContainText("mni_t1c.nii");
});

// The untagged run: the default model without mirroring, on the CPU (CI's headless Chromium has no
// WebGPU adapter in workers), against the container's nnU-Net with use_mirroring=False.
test("automation segments the example without mirroring like the container", async ({ page }) => {
  test.setTimeout(30 * 60 * 1000);
  await loadExample(page);
  const inputs = {};
  for (const { role, name, url, sha256 } of example.files) {
    const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
    inputs[role] = { name, bytes };
  }
  for (const [role, file] of Object.entries(inputs)) {
    await page.locator("#neurodesk-input-transfer").setInputFiles({ name: file.name, mimeType: "application/gzip", buffer: file.bytes });
    await page.evaluate((role) => window.neurodeskAutomation.dispatch("adopt", { role }), role);
  }
  await page.evaluate(() => window.neurodeskAutomation.dispatch("start", { operation: "segment", parameters: { mirror: false } }));
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText(/^Segmentation complete · whole tumour [\d.]+ ml$/, { timeout: 28 * 60 * 1000 });
  await expect(page.locator("#resultLimitationNotice")).toBeVisible();
  await expect(page.locator("#resultLimitationNotice")).toHaveText(BRAIN_EXTRACTION_NOTICE);
  await expect.poll(() => page.evaluate(() => window.neurodeskAutomation.dispatch("snapshot").then((value) => value.state))).toBe("succeeded");
  const report = await page.evaluate(() => window.neurodeskAutomation.dispatch("snapshot").then((value) => value.report));
  expect(report.measurements.qc.notices).toEqual([BRAIN_EXTRACTION_NOTICE]);
  expect(Object.keys(report.artifacts).sort()).toEqual(["segmentation", "volumes"]);
  expect(report.provenance.backend).toBe("wasm");
  expect(report.provenance.mirroring).toBe(false);
  expect(report.provenance.model.sha256).toBe(defaultModel.sha256);
  const segmentation = await download(page, "Tumour labels");
  expect(segmentation.name).toBe("UPENN-GBM-00002_11_gliomoda_seg.nii.gz");
  const labels = readVolume(bytesOf(gunzipSync(segmentation.bytes)));
  const t1c = readVolume(bytesOf(gunzipSync(inputs.t1c.bytes)));
  expect(labels.dims).toEqual(t1c.dims);
  expect(labels.affine).toEqual(t1c.affine);
  const expected = reference.runs.find(({ model, mirror }) => model === "t1c-t2f-t1n-t2w" && !mirror);
  const comparison = compareLabels(Uint8Array.from(labels.data), Uint8Array.from((await containerLabels(expected.file)).data));
  console.log(`Browser against the container: ${JSON.stringify(comparison)}`);
  expect(comparison.differing).toBeLessThanOrEqual(reference.gates.differingVoxels);
  for (const region of ["WT", "TC", "ET"]) expect(comparison.dice[region]).toBeGreaterThanOrEqual(reference.gates.dice);
  const table = await download(page, "Volumes");
  const rows = table.bytes.toString().trim().split("\n");
  expect(rows[0]).toBe("label\tstructure\tvoxels\tvolume_ml");
  expect(rows.map((row) => row.split("\t")[0])).toEqual(["label", "1", "2", "3", "WT", "TC", "ET"]);
  expect(rows.slice(1, 4).map((row) => Number(row.split("\t")[2]))).toEqual(comparison.counts.slice(1));
  await expect(page.locator("#labelLegend")).toContainText("Enhancing tumour");
});

// The container's own command line, mirroring included, on the four-sequence model.
test("the default run with mirroring matches the container's command line", { tag: '@heavy' }, async ({ page }) => {
  test.setTimeout(240 * 60 * 1000);
  await loadExample(page);
  await page.locator("#advancedSettings summary").click();
  await page.locator("#backend").selectOption("wasm");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Segmentation complete · whole tumour [\d.]+ ml$/, { timeout: 238 * 60 * 1000 });
  const segmentation = await download(page, "Tumour labels");
  const labels = readVolume(bytesOf(gunzipSync(segmentation.bytes)));
  const expected = reference.runs.find(({ model, mirror }) => model === "t1c-t2f-t1n-t2w" && mirror);
  const comparison = compareLabels(Uint8Array.from(labels.data), Uint8Array.from((await containerLabels(expected.file)).data));
  console.log(`Browser against the container: ${JSON.stringify(comparison)}`);
  expect(comparison.differing).toBeLessThanOrEqual(reference.gates.differingVoxels);
  for (const region of ["WT", "TC", "ET"]) expect(comparison.dice[region]).toBeGreaterThanOrEqual(reference.gates.dice);
});

test("a failed model download is reported and the run can be retried", async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);
  let attempts = 0;
  await page.context().route(defaultModel.url, (route) => {
    attempts++;
    return route.fulfill({ status: 503, body: "" });
  });
  await loadExample(page);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/Model download failed \(503\)/, { timeout: 120000 });
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/Model download failed \(503\)/, { timeout: 120000 });
  expect(attempts).toBeGreaterThanOrEqual(2);
});

test("cancelling a run stops it and keeps the inputs ready", async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);
  await page.context().route(defaultModel.url, () => {});
  await loadExample(page);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Downloading the GlioMODA model…", { timeout: 60000 });
  await page.locator("#cancelButton").click();
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#t1cSelect option:checked")).toHaveText(example.files[0].name);
});

test("automation refuses busy jobs without mutating controls, restores settings on failed load, and omits filenames from logs", async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);
  await page.context().route(defaultModel.url, () => {});
  await loadExample(page);

  const header = Buffer.alloc(352);
  header.writeInt32LE(348, 0);
  for (const [k, n] of [3, 32, 32, 32, 1, 1, 1, 1].entries()) header.writeInt16LE(n, 40 + 2 * k);
  header.writeInt16LE(2, 70);
  header.writeInt16LE(8, 72);
  for (let k = 0; k < 4; k++) header.writeFloatLE(1, 76 + 4 * k);
  header.writeFloatLE(352, 108);
  header.write("n+1\0", 344, "latin1");
  const secretToken = "SMITH_JOHN_MRN654321";
  const offGridFile = { name: `${secretToken}_offgrid_t1c.nii`, mimeType: "application/octet-stream", buffer: Buffer.concat([header, Buffer.alloc(32 * 32 * 32)]) };

  // Failed automation load (never mode on off-grid file) must restore prior controls and never log the filename.
  await page.locator("#neurodesk-input-transfer").setInputFiles(offGridFile);
  await page.evaluate(() => window.neurodeskAutomation.dispatch("adopt", { role: "t1c" }));
  await page.evaluate(() => window.neurodeskAutomation.dispatch("start", {
    operation: "segment",
    parameters: { preprocess: "never", skullStrip: "bet", mirror: false },
  }));
  await expect.poll(() => page.evaluate(() => window.neurodeskAutomation.dispatch("snapshot").then((v) => v.state))).toBe("failed");
  await expect(page.locator("#preprocess")).toHaveValue("auto");
  await expect(page.locator("#skullStrip")).toHaveValue("synthstrip");
  expect(await page.locator("#statusText").textContent()).not.toContain(secretToken);
  expect(await page.locator("#technicalLog").textContent()).not.toContain(secretToken);

  // Corrupt gzip with identifying filename must not leak into status or technical log.
  const corruptFile = {
    name: `${secretToken}_corrupt_flair.nii.gz`,
    mimeType: "application/gzip",
    buffer: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]),
  };
  await page.locator("#imageInput").setInputFiles(corruptFile);
  await expect(page.locator("#statusText")).toHaveClass(/error/, { timeout: 15000 });
  await expect(page.locator("#statusText")).toContainText(/\((damaged gzip|file is incomplete or damaged)\)/i);
  expect(await page.locator("#statusText").textContent()).not.toContain(secretToken);
  expect(await page.locator("#technicalLog").textContent()).not.toContain(secretToken);

  // Conflicting sform/qform handedness with identifying filename must fail in worker with role label only.
  const conflictHeader = Buffer.alloc(352);
  conflictHeader.writeInt32LE(348, 0);
  for (const [k, n] of [3, 16, 16, 16, 1, 1, 1, 1].entries()) conflictHeader.writeInt16LE(n, 40 + 2 * k);
  conflictHeader.writeInt16LE(16, 70);
  conflictHeader.writeInt16LE(32, 72);
  conflictHeader.writeFloatLE(-1, 76); // det(qform) < 0
  conflictHeader.writeFloatLE(1, 80);
  conflictHeader.writeFloatLE(1, 84);
  conflictHeader.writeFloatLE(1, 88);
  conflictHeader.writeFloatLE(352, 108);
  conflictHeader.writeFloatLE(1, 112);
  conflictHeader.writeUInt8(2, 123);
  conflictHeader.writeInt16LE(1, 252);
  conflictHeader.writeInt16LE(1, 254);
  conflictHeader.writeFloatLE(1, 280);
  conflictHeader.writeFloatLE(1, 300);
  conflictHeader.writeFloatLE(1, 320); // det(sform) > 0
  conflictHeader.write("n+1\0", 344, "latin1");
  const conflictFile = {
    name: `${secretToken}_conflict_t1c.nii`,
    mimeType: "application/octet-stream",
    buffer: Buffer.concat([conflictHeader, Buffer.alloc(16 * 16 * 16 * 4)]),
  };
  await page.locator("#imageInput").setInputFiles(conflictFile);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(/opposite handedness/i, { timeout: 30000 });
  expect(await page.locator("#statusText").textContent()).not.toContain(secretToken);
  expect(await page.locator("#technicalLog").textContent()).not.toContain(secretToken);

  // Round 4 border-error privacy cases: prefix overlap, DICOM folder path, short filename "1", unicode, and intact "1 mm".
  await page.locator("#imageInput").setInputFiles([
    { name: "scan.nii", mimeType: "application/octet-stream", buffer: Buffer.from("not nifti") },
    { name: "scan_Smith.nii.gz", mimeType: "application/gzip", buffer: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad]) },
  ]);
  await expect(page.locator("#statusText")).toHaveClass(/error/, { timeout: 15000 });
  expect(await page.locator("#statusText").textContent()).not.toContain("Smith");
  expect(await page.locator("#technicalLog").textContent()).not.toContain("Smith");

  await page.locator("#imageInput").setInputFiles({
    name: "Smith Folder/001.dcm",
    mimeType: "application/dicom",
    buffer: Buffer.from("not a valid dicom"),
  });
  await expect(page.locator("#statusText")).toHaveClass(/error/, { timeout: 30000 });
  expect(await page.locator("#statusText").textContent()).not.toContain("Smith Folder");
  expect(await page.locator("#statusText").textContent()).not.toContain("001.dcm");
  expect(await page.locator("#technicalLog").textContent()).not.toContain("Smith Folder");

  // Short filename "1" (both extensionless and .nii) must not corrupt "1 mm" or "T1c", and unicode filename must not leak.
  await page.locator("#imageInput").setInputFiles({
    name: "1",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not a valid dicom or nifti"),
  });
  await expect(page.locator("#statusText")).toHaveClass(/error/, { timeout: 30000 });
  await expect(page.locator("#statusText")).not.toContainText("Selected image mm");

  await page.locator("#preprocess").selectOption("never");
  await page.locator("#imageInput").setInputFiles({ ...offGridFile, name: "1.nii" });
  await expect(page.locator("#statusText")).toContainText("1 mm BraTS/SRI24 grid");
  await expect(page.locator("#statusText")).toContainText("T1c");
  await page.locator("#preprocess").selectOption("auto");

  await page.locator("#imageInput").setInputFiles({
    name: "患者_Müller_flair.nii.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]),
  });
  await expect(page.locator("#statusText")).toContainText(/\((damaged gzip|file is incomplete or damaged)\)/i, { timeout: 15000 });
  expect(await page.locator("#statusText").textContent()).not.toContain("Müller");
  expect(await page.locator("#statusText").textContent()).not.toContain("患者");
  expect(await page.locator("#technicalLog").textContent()).not.toContain("Müller");

  // Reload the four-sequence example before testing concurrent automation start.
  await selectExample(page, example.id);

  // Start an active run (paused at model download) and dispatch concurrent automation start.
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Downloading the GlioMODA model…", { timeout: 60000 });
  await page.evaluate(() => window.neurodeskAutomation.dispatch("start", {
    operation: "segment",
    parameters: { preprocess: "always", skullStrip: "mindgrab", mirror: false },
  }));
  await expect.poll(() => page.evaluate(() => window.neurodeskAutomation.dispatch("snapshot").then((v) => v.state))).toBe("failed");
  await expect(page.locator("#preprocess")).toHaveValue("auto");
  await expect(page.locator("#skullStrip")).toHaveValue("synthstrip");

  // Browser log panel must log sequence roles and dimensions rather than clinical input filenames.
  const logText = await page.locator("#technicalLog").textContent();
  expect(logText).toContain("t1c (240×240×155)");
  expect(logText).not.toContain(example.files[0].name);
  expect(logText).not.toContain(secretToken);

  await page.locator("#cancelButton").click();
  await expect(page.locator("#cancelButton")).toBeHidden();
});

for (const failure of ["download", "empty image"]) {
  test(`a failed example ${failure} can retry the same example`, async ({ page }) => {
    const [first] = example.files;
    let attempts = 0;
    await page.route(first.url, async (route) => {
      attempts++;
      if (attempts === 1) return route.fulfill({ status: failure === "download" ? 503 : 200, body: "" });
      return route.continue();
    });
    await page.goto("./");
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 120000 });
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    await selectExample(page, example.id);
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(attempts).toBeGreaterThanOrEqual(2);
  });
}

test("cancelling an example download leaves nothing loaded and permits a retry", async ({ page }) => {
  const [first] = example.files;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let attempts = 0;
  await page.route(first.url, async (route) => {
    attempts++;
    if (attempts === 1) await held;
    return route.continue();
  });
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "loading");
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  release();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#sequenceFields")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await selectExample(page, example.id);
});

test("segments native full-head ds007045 multi-sequence example end to end and matches CLI output on native grid", { tag: '@heavy' }, async ({ page }) => {
  test.setTimeout(35 * 60 * 1000);
  const nativeExample = examples.find(({ id }) => id === "ds007045-sub-bo101");
  expect(nativeExample).toBeTruthy();
  await page.goto("./");
  await selectExample(page, nativeExample.id);
  for (const { role, name } of nativeExample.files) {
    await expect(page.locator(`#${role}Select option:checked`)).toHaveText(name);
  }
  await expect(page.locator("#preprocess")).toHaveValue("auto");
  await expect(page.locator("#skullStrip")).toHaveValue("synthstrip");
  await page.locator("#advancedSettings summary").click();
  await page.locator("#mirror").uncheck();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Segmentation complete · whole tumour [\d.]+ ml$/, { timeout: 30 * 60 * 1000 });
  await expect(page.locator("#resultLimitationNotice")).toBeVisible();
  await expect(page.locator("#resultLimitationNotice")).toHaveText(BRAIN_EXTRACTION_NOTICE);
  await expect(page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Brain mask" })).toBeVisible();

  const seg = await download(page, "Tumour labels");
  expect(seg.name).toBe("sub-BO101_gliomoda_seg.nii.gz");
  const brain = await download(page, "Brain mask");
  expect(brain.name).toBe("sub-BO101_gliomoda_brain_mask.nii.gz");
  const table = await download(page, "Volumes");
  expect(table.bytes.toString("utf8")).toContain("\tgrid");
  expect(table.bytes.toString("utf8")).toContain("\tnative");

  // Changing an inference-affecting setting must clear the stale result immediately.
  await page.locator("#skullStrip").selectOption("bet");
  await expect(page.locator("#labelLegend")).toBeHidden();
  await expect(page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Tumour labels" })).toHaveCount(0);

  const browserSeg = readNativeNifti(seg.bytes, { label: seg.name, decompress: gunzipSync });
  const browserBrain = readNativeNifti(brain.bytes, { label: brain.name, decompress: gunzipSync });
  expect(browserSeg.dims).toEqual([169, 240, 240]);
  expect(browserBrain.dims).toEqual([169, 240, 240]);

  // Run the GlioMODA CLI on the exact same 4 native files and verify browser vs CLI parity.
  const scratch = await mkdtemp(join(tmpdir(), "gliomoda-e2e-cli-parity-"));
  try {
    const cliInputs = {};
    for (const file of nativeExample.files) {
      const dest = join(scratch, file.name);
      await writeFile(dest, Buffer.from(await (await fetch(file.url)).arrayBuffer()));
      cliInputs[file.role] = dest;
    }
    const cliRes = await runGlioModa({
      inputs: cliInputs,
      outputDir: join(scratch, "out"),
      mirror: false,
      preprocess: "auto",
      skullStrip: "synthstrip",
      sequences: "t1c-t2f-t1n-t2w",
      threads: 4,
    });
    const cliSegPath = cliRes.files.find((f) => f.endsWith("_gliomoda_seg.nii.gz"));
    const cliBrainPath = cliRes.files.find((f) => f.endsWith("_gliomoda_brain_mask.nii.gz"));
    const cliSeg = readNativeNifti(await readFile(cliSegPath), { label: "cli_seg.nii.gz", decompress: gunzipSync });
    const cliBrain = readNativeNifti(await readFile(cliBrainPath), { label: "cli_brain.nii.gz", decompress: gunzipSync });
    expect(browserSeg.dims).toEqual(cliSeg.dims);
    const cmp = compareLabels(Uint8Array.from(browserSeg.data), Uint8Array.from(cliSeg.data));
    console.log(`GlioMODA native browser vs CLI: ${JSON.stringify(cmp)}`);
    for (const region of ["WT", "TC", "ET"]) {
      expect(cmp.dice[region]).toBeGreaterThanOrEqual(0.99);
    }

    let inter = 0; let sa = 0; let sb = 0;
    for (let i = 0; i < browserBrain.data.length; i++) {
      const a = browserBrain.data[i] > 0 ? 1 : 0;
      const b = cliBrain.data[i] > 0 ? 1 : 0;
      sa += a; sb += b;
      if (a && b) inter++;
    }
    const brainDice = (2 * inter) / (sa + sb);
    console.log(`GlioMODA native browser vs CLI brain mask Dice: ${brainDice.toFixed(6)}`);
    expect(brainDice).toBeGreaterThanOrEqual(0.99);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
