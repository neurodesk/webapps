// Browser tests against `vite preview` of the production build: shared shell, cross-origin
// isolation, prepared BraTS/SRI24 grid validation, example loading/failure/cancel/retry,
// running-job cancellation, and full @heavy metastasis segmentation parity on BraTS-MET.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DEFAULT_MODEL_ID, modelById } from "@neurodesk/aurora/models";
import { compareLabels } from "@neurodesk/aurora/results";
import { runAurora } from "@neurodesk/aurora/node";
import { BRAIN_EXTRACTION_NOTICE, readNativeNifti } from "@neurodesk/brats-preprocess";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const primaryExample = examples[0];
const primaryFile = primaryExample.files[0];
const primaryModel = modelById(DEFAULT_MODEL_ID);
// Upstream BrainLesion/AURORA v0.2.7 AuroraInferer(tta=False) counts on BraTS-MET-00110-000-t1c.nii.gz.
const ORACLE_COUNTS = { oedema: 47078, metastasis: 51796 };

function makeOffGridNifti(dims = [32, 32, 32], pixdim = [1, 1, 1]) {
  const [nx, ny, nz] = dims;
  const nvox = nx * ny * nz;
  const buf = new Uint8Array(352 + nvox * 2);
  const dv = new DataView(buf.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, 4, true);
  dv.setInt16(72, 16, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, pixdim[0], true);
  dv.setFloat32(84, pixdim[1], true);
  dv.setFloat32(88, pixdim[2], true);
  dv.setFloat32(108, 352, true);
  dv.setInt16(252, 1, true);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, pixdim[0], true);
  dv.setFloat32(300, pixdim[1], true);
  dv.setFloat32(320, pixdim[2], true);
  buf.set([0x6e, 0x2b, 0x31, 0x00], 344);
  return { name: "offgrid_t1c.nii", mimeType: "application/octet-stream", buffer: Buffer.from(buf) };
}

test("app boots in workspace with idle status and disabled run", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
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
  await expect(page.locator("dialog[open]")).toContainText("240 × 240 × 155");
  await page.locator("dialog[open]").getByRole("button", { name: "Close" }).click();
  await bar.getByRole("button", { name: "Cite", exact: true }).click();
  await expect(page.locator("dialog[open]").last()).toContainText("Identifying core MRI sequences for reliable automatic brain metastasis segmentation");
  await page.locator("dialog[open]").last().getByRole("button", { name: "Close" }).click();
  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(page.locator("dialog[open]").last()).toContainText("never uploaded");
  await page.locator("dialog[open]").last().getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("off-grid files are accepted in Auto mode and refused in Never mode; non-images are refused", async ({ page }) => {
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hi") });
  await expect(page.locator("#statusText")).toContainText("not a NIfTI or DICOM image");
  await expect(page.locator("#runButton")).toBeDisabled();

  // In Auto mode (default), an off-grid 3D NIfTI is accepted for automatic SRI24 preprocessing.
  await page.locator("#imageInput").setInputFiles(makeOffGridNifti([32, 32, 32]));
  await expect(page.locator("#fileInfo")).toContainText("32 × 32 × 32");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Switching to Never (strict atlas mode) refuses off-grid scans before inference.
  await page.locator("#preprocess").selectOption("never");
  await expect(page.locator("#skullStrip")).toBeDisabled();
  await page.locator("#imageInput").setInputFiles(makeOffGridNifti([32, 32, 32]));
  await expect(page.locator("#statusText")).toContainText("AURORA needs the 240 × 240 × 155, 1 mm BraTS/SRI24 grid");
});

test("hosted example loads cleanly, handles download failure retry, and cancels cleanly", async ({ page }) => {
  test.setTimeout(150000);
  let attempts = 0;
  await page.context().route(primaryFile.url, (route) => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 503, body: "" });
    return route.fallback();
  });
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(primaryExample.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await expect(page.locator("#runButton")).toBeDisabled();

  await selectExample(page, primaryExample.id);
  await expect(page.locator("#fileInfo")).toContainText("240 × 240 × 155");
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(attempts).toBeGreaterThanOrEqual(2);
});

test("cancelling during example read prevents a late commit and permits retry", async ({ page }) => {
  test.setTimeout(150000);
  await page.goto("./");
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      const blob = this;
      if (blob.size !== 352) return read.call(blob);
      return new Promise((resolve, reject) => {
        window.finishExampleRead = () => {
          Blob.prototype.arrayBuffer = read;
          read.call(blob).then(resolve, reject);
        };
      });
    };
  });
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(primaryExample.id);
  await page.waitForFunction(() => typeof window.finishExampleRead === "function", null, { timeout: 120000 });
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await selectExample(page, primaryExample.id);
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("cancelling a running segmentation terminates the worker and re-enables controls", async ({ page }) => {
  test.setTimeout(150000);
  let releaseModel;
  await page.context().route(primaryModel.url, async (route) => {
    await new Promise((resolve) => { releaseModel = resolve; });
    await route.abort("aborted").catch(() => {});
  });
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await selectExample(page, primaryExample.id);
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("#statusText")).toContainText(/Starting AURORA segmentation|Reading T1c image|Downloading the AURORA model/, { timeout: 30000 });
  await page.locator("#cancelButton").click();
  releaseModel?.();
  await expect(page.locator("#statusText")).toHaveText("Segmentation cancelled");
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("automation refuses busy jobs without mutating controls, restores settings on failed load, and omits filenames from logs", async ({ page }) => {
  test.setTimeout(150000);
  let releaseModel;
  await page.context().route(primaryModel.url, async (route) => {
    await new Promise((resolve) => { releaseModel = resolve; });
    await route.abort("aborted").catch(() => {});
  });
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles(makeOffGridNifti([32, 32, 32]));
  await expect(page.locator("#preprocess")).toHaveValue("auto");
  await expect(page.locator("#skullStrip")).toHaveValue("synthstrip");

  // Failed automation load (never mode on off-grid file with identifying patient name) must restore controls and never log the filename.
  const secretToken = "SMITH_JANE_MRN123456";
  const secretOffGrid = { ...makeOffGridNifti([32, 32, 32]), name: `${secretToken}_offgrid_t1c.nii` };
  await page.locator("#neurodesk-input-transfer").setInputFiles(secretOffGrid);
  await page.evaluate(() => window.neurodeskAutomation.dispatch("adopt", { role: "t1c" }));
  await page.evaluate(() => window.neurodeskAutomation.dispatch("start", {
    operation: "segment",
    parameters: { preprocess: "never", skullStrip: "bet" },
  }));
  await expect.poll(() => page.evaluate(() => window.neurodeskAutomation.dispatch("snapshot").then((v) => v.state))).toBe("failed");
  await expect(page.locator("#preprocess")).toHaveValue("auto");
  await expect(page.locator("#skullStrip")).toHaveValue("synthstrip");
  expect(await page.locator("#statusText").textContent()).not.toContain(secretToken);
  expect(await page.locator("#technicalLog").textContent()).not.toContain(secretToken);

  // Corrupt gzip with identifying filename must not leak into status or technical log.
  const secretCorrupt = {
    name: `${secretToken}_corrupt_t1c.nii.gz`,
    mimeType: "application/gzip",
    buffer: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]),
  };
  await page.locator("#imageInput").setInputFiles(secretCorrupt);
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
  conflictHeader.writeInt16LE(1, 252); // qform_code = 1
  conflictHeader.writeInt16LE(1, 254); // sform_code = 1
  conflictHeader.writeFloatLE(1, 280);
  conflictHeader.writeFloatLE(1, 300);
  conflictHeader.writeFloatLE(1, 320); // det(sform) > 0
  conflictHeader.write("n+1\0", 344, "latin1");
  const secretConflict = {
    name: `${secretToken}_conflict_t1c.nii`,
    mimeType: "application/octet-stream",
    buffer: Buffer.concat([conflictHeader, Buffer.alloc(16 * 16 * 16 * 4)]),
  };
  await page.locator("#imageInput").setInputFiles(secretConflict);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(/opposite handedness/i, { timeout: 30000 });
  expect(await page.locator("#statusText").textContent()).not.toContain(secretToken);
  expect(await page.locator("#technicalLog").textContent()).not.toContain(secretToken);

  // Round 4 border-error privacy cases: prefix overlap, DICOM folder path, short filename "1", unicode, and intact "1 mm".
  await page.locator("#imageInput").setInputFiles([
    { name: "scan.nii", mimeType: "application/octet-stream", buffer: Buffer.from("bad") },
    { name: "scan_Smith.nii.gz", mimeType: "application/gzip", buffer: Buffer.from("bad") },
  ]);
  await expect(page.locator("#statusText")).toHaveClass(/error/, { timeout: 15000 });
  expect(await page.locator("#statusText").textContent()).not.toContain("Smith");
  expect(await page.locator("#technicalLog").textContent()).not.toContain("Smith");

  // Corrupt DICOM in an identifying folder name must not leak folder or file names from dcm2niix.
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
  await expect(page.locator("#statusText")).not.toContainText("T1c image mm");

  await page.locator("#preprocess").selectOption("never");
  await page.locator("#imageInput").setInputFiles({ ...makeOffGridNifti([32, 32, 32]), name: "1.nii" });
  await expect(page.locator("#statusText")).toContainText("1 mm BraTS/SRI24 grid");
  await expect(page.locator("#statusText")).toContainText("T1c image");
  await page.locator("#preprocess").selectOption("auto");

  await page.locator("#imageInput").setInputFiles({
    name: "患者_Müller_t1c.nii.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]),
  });
  await expect(page.locator("#statusText")).toContainText(/\((damaged gzip|file is incomplete or damaged)\)/i, { timeout: 15000 });
  expect(await page.locator("#statusText").textContent()).not.toContain("Müller");
  expect(await page.locator("#statusText").textContent()).not.toContain("患者");
  expect(await page.locator("#technicalLog").textContent()).not.toContain("Müller");

  // Start a real run (paused at model download) and try a concurrent automation start.
  await selectExample(page, primaryExample.id);
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("#statusText")).toContainText(/Starting AURORA segmentation|Reading T1c image|Downloading the AURORA model/, { timeout: 30000 });

  await page.evaluate(() => window.neurodeskAutomation.dispatch("start", {
    operation: "segment",
    parameters: { preprocess: "always", skullStrip: "mindgrab" },
  }));
  await expect.poll(() => page.evaluate(() => window.neurodeskAutomation.dispatch("snapshot").then((v) => v.state))).toBe("failed");
  await expect(page.locator("#preprocess")).toHaveValue("auto");
  await expect(page.locator("#skullStrip")).toHaveValue("synthstrip");

  // Browser log panel must log role and dimensions rather than clinical input filenames.
  const logText = await page.locator("#technicalLog").textContent();
  expect(logText).toContain("t1c (240×240×155");
  expect(logText).not.toContain(primaryFile.name);
  expect(logText).not.toContain(secretToken);

  await page.locator("#cancelButton").click();
  releaseModel?.();
  await expect(page.locator("#statusText")).toHaveText("Segmentation cancelled");
});

test("segments hosted BraTS-MET T1c example matching upstream AuroraInferer(tta=False) parity", { tag: '@heavy' }, async ({ page }) => {
  test.setTimeout(25 * 60 * 1000);
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await selectExample(page, primaryExample.id);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Segmentation complete · /, { timeout: 24 * 60 * 1000 });
  await expect(page.locator("#resultLimitationNotice")).toBeVisible();
  await expect(page.locator("#resultLimitationNotice")).toHaveText(BRAIN_EXTRACTION_NOTICE);
  await expect(page.locator("#labelLegend")).toBeVisible();
  await expect(page.locator("#labelLegend")).toContainText("Peritumoral oedema");
  await expect(page.locator("#labelLegend")).toContainText("Metastasis (enhancing + necrosis)");

  const segEvent = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Metastasis labels" }).getByRole("button", { name: "Download" }).click();
  const segDl = await segEvent;
  expect(segDl.suggestedFilename()).toBe("BraTS-MET-00110-000-t1c_aurora_seg.nii.gz");
  const raw = gunzipSync(readFileSync(await segDl.path()));
  expect(raw.readInt16LE(252)).toBe(1); // qform_code preserved from input
  expect(raw.readInt16LE(254)).toBe(1); // sform_code preserved from input
  const voxels = raw.subarray(352);
  let oedema = 0;
  let metastasis = 0;
  for (let i = 0; i < voxels.length; i++) {
    if (voxels[i] === 1) oedema++;
    else if (voxels[i] === 2) metastasis++;
  }
  expect(Math.abs(oedema - ORACLE_COUNTS.oedema)).toBeLessThanOrEqual(50);
  expect(Math.abs(metastasis - ORACLE_COUNTS.metastasis)).toBeLessThanOrEqual(50);

  const tsvEvent = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Volumes (TSV)" }).getByRole("button", { name: "Download" }).click();
  const tsvDl = await tsvEvent;
  const tsvText = readFileSync(await tsvDl.path(), "utf8");
  expect(tsvText).toContain("Peritumoral oedema");
  expect(tsvText).toContain("Metastasis (enhancing + necrosis)");
  expect(tsvText).toContain("lesions_26conn_ge5");
  expect(tsvText).toMatch(/^MET\tMetastasis \(label 2\)\t\d+\t[\d.]+\t1$/m);
});

test("segments native full-head BEAMSTER T1c example end to end and matches CLI output on native grid", { tag: '@heavy' }, async ({ page }) => {
  test.setTimeout(30 * 60 * 1000);
  const nativeExample = examples.find(({ id }) => id === "beamster-a-038");
  expect(nativeExample).toBeTruthy();
  await page.goto("./");
  await selectExample(page, nativeExample.id);
  await expect(page.locator("#fileInfo")).toContainText("157 × 218 × 169");
  await expect(page.locator("#preprocess")).toHaveValue("auto");
  await expect(page.locator("#skullStrip")).toHaveValue("synthstrip");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Segmentation complete · /, { timeout: 24 * 60 * 1000 });
  await expect(page.locator("#resultLimitationNotice")).toBeVisible();
  await expect(page.locator("#resultLimitationNotice")).toHaveText(BRAIN_EXTRACTION_NOTICE);
  await expect(page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Brain mask" })).toBeVisible();

  const brainEvent = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Brain mask" }).getByRole("button", { name: "Download" }).click();
  const brainDl = await brainEvent;
  expect(brainDl.suggestedFilename()).toBe("BEAMSTER_A_038_T1c_aurora_brain_mask.nii.gz");
  const brainRaw = gunzipSync(readFileSync(await brainDl.path()));
  const brainVol = readNativeNifti(brainRaw, { label: "browser_brain_mask.nii" });
  expect(brainVol.dims).toEqual([157, 218, 169]);
  expect(brainRaw.readFloatLE(108)).toBe(352);

  const segEvent = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Metastasis labels" }).getByRole("button", { name: "Download" }).click();
  const segDl = await segEvent;
  expect(segDl.suggestedFilename()).toBe("BEAMSTER_A_038_T1c_aurora_seg.nii.gz");
  const segRaw = gunzipSync(readFileSync(await segDl.path()));
  const segVol = readNativeNifti(segRaw, { label: "browser_seg.nii" });
  expect(segVol.dims).toEqual([157, 218, 169]);
  expect(segRaw.readFloatLE(108)).toBe(352);

  const tsvEvent = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Volumes (TSV)" }).getByRole("button", { name: "Download" }).click();
  const tsvDl = await tsvEvent;
  const tsvText = readFileSync(await tsvDl.path(), "utf8");
  expect(tsvText).toContain("\tgrid");
  expect(tsvText).toContain("\tnative");

  // Changing a setting that affects inference must clear the stale result immediately.
  await page.locator("#skullStrip").selectOption("bet");
  await expect(page.locator("#labelLegend")).toBeHidden();
  await expect(page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Metastasis labels" })).toHaveCount(0);

  // Compare downloaded browser segmentation and brain mask directly against the CLI on the same scan.
  const scratch = await mkdtemp(join(tmpdir(), "aurora-e2e-cli-parity-"));
  try {
    const inputPath = join(scratch, nativeExample.files[0].name);
    const inputBytes = Buffer.from(await (await fetch(nativeExample.files[0].url)).arrayBuffer());
    await writeFile(inputPath, inputBytes);
    const cliOut = join(scratch, "out");
    const cliRes = await runAurora({
      t1c: inputPath,
      outputDir: cliOut,
      preprocess: "auto",
      skullStrip: "synthstrip",
      threads: 4,
    });
    const cliSegPath = cliRes.files.find((f) => f.endsWith("_aurora_seg.nii.gz"));
    const cliBrainPath = cliRes.files.find((f) => f.endsWith("_aurora_brain_mask.nii.gz"));
    const cliSegRaw = gunzipSync(await readFile(cliSegPath));
    const cliBrainRaw = gunzipSync(await readFile(cliBrainPath));
    expect(cliSegRaw.readFloatLE(108)).toBe(352);
    expect(cliBrainRaw.readFloatLE(108)).toBe(352);
    const cliSegVol = readNativeNifti(cliSegRaw, { label: "cli_seg.nii" });
    const cliBrainVol = readNativeNifti(cliBrainRaw, { label: "cli_brain_mask.nii" });
    const browserLabels = Uint8Array.from(segVol.data);
    const cliLabels = Uint8Array.from(cliSegVol.data);
    const cmp = compareLabels(browserLabels, cliLabels);
    console.log(`AURORA native browser vs CLI: ${JSON.stringify(cmp)}`);
    expect(cmp.dice.WL).toBeGreaterThanOrEqual(0.99);
    expect(cmp.dice.MET).toBeGreaterThanOrEqual(0.99);

    const bBrain = brainVol.data;
    const cBrain = cliBrainVol.data;
    let inter = 0; let sa = 0; let sb = 0;
    for (let i = 0; i < bBrain.length; i++) {
      const a = bBrain[i] > 0 ? 1 : 0;
      const b = cBrain[i] > 0 ? 1 : 0;
      sa += a; sb += b;
      if (a && b) inter++;
    }
    const brainDice = (2 * inter) / (sa + sb);
    console.log(`AURORA native browser vs CLI brain mask Dice: ${brainDice.toFixed(6)}`);
    expect(brainDice).toBeGreaterThanOrEqual(0.999);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
