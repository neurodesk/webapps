// Run on compute server against the built app and the protocol's Node reference server
// (simulated histo2mri, test-utils/compute-reference-server.mjs) started on a free loopback port:
// the closed section, readiness, connecting, a run whose grid loads in the 3D panel and the MRI on
// histology view, the downloads, cancellation with a retry, and a failed job. No network beyond
// loopback and no data downloads.
import { test, expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { readTiffStack, writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { startReferenceServer } from "../../../test-utils/compute-reference-server.mjs";
import { syntheticTransformGrid } from "../../../test-utils/histo2mri-simulator.mjs";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";
import { readNpz } from "../src/npz.js";
import { greyColours, mriGrey, readTransformGrid } from "../src/result.js";
import { HISTO2MRI_IMAGE } from "../src/remote-spec.js";
import { gunzipSync } from "node:zlib";
import { zipEntries } from "./zip-entries.mjs";

const TOKEN = "e2e-token";
let server;
test.beforeAll(async () => {
  server = await startReferenceServer({ token: TOKEN, stageDelayMs: 120 });
});
test.afterAll(async () => {
  await server?.close();
});
const host = () => new URL(server.origin).host;

const DIMS = [24, 28, 20];
const mri = { name: "sub-01_T1w.nii.gz", mimeType: "application/octet-stream", buffer: syntheticNifti({ dims: DIMS, spacing: [1, 1, 1], value: (i) => (i * 7) % 97 }) };
const brainMask = { name: "sub-01_desc-brain_mask.nii.gz", mimeType: "application/octet-stream", buffer: syntheticNifti({ dims: DIMS, spacing: [1, 1, 1], value: () => 1 }) };
function slide(name, width = 48, height = 32) {
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = ((i % width) * 5) & 255;
  return { name, mimeType: "image/tiff", buffer: Buffer.from(writeTiffStack({ width, height, data })) };
}
const sectionStem = "sub-01_sample-A_stain-HE";
const section = slide(`${sectionStem}_desc-clean_BF.tif`);
const tissueMask = slide("sub-01_sample-A_stain-HE_desc-tissue_mask.tif");

async function loadCase(page, { histology = section } = {}) {
  await page.goto("/");
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await page.locator("#mriInput").setInputFiles(mri);
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
  await page.locator("#histologyInput").setInputFiles(histology);
  await expect(page.locator("#histologyInfo")).toContainText(histology.name, { timeout: 60000 });
  await page.locator("#brainMaskInput").setInputFiles(brainMask);
  await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name);
  await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
  await expect(page.locator("#tissueMaskInfo")).toContainText(tissueMask.name);
  await page.locator("#orientation").selectOption("coronal");
  await page.locator("#rotation").fill("0");
  await page.locator("#flip").selectOption("x");
  await page.locator("#pixelSize").fill("4");
}

async function connect(page, token = TOKEN) {
  const section = page.locator("#computeSection");
  if (!(await section.evaluate((element) => element.open))) await section.locator("summary").click();
  const panel = page.locator("#computeConnection");
  await panel.locator('input[type="text"]').fill(server.origin);
  await panel.locator('input[type="password"]').fill(token);
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(panel).not.toHaveAttribute("data-state", "connecting", { timeout: 30000 });
  return panel;
}

async function download(page, stage) {
  const pending = page.waitForEvent("download");
  await page.locator(`#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-download-btn`).click();
  const file = await pending;
  return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
}

test("the compute server section is closed, secondary, and says what blocks it", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#computeSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#computeSection summary")).toHaveText("Compute server");
  await expect(page.locator("#controls .nd-btn-primary")).toHaveCount(1);
  await expect(page.locator("#browserRunButton")).toHaveClass(/nd-btn-primary/);
  await expect(page.locator("#remoteRunButton")).toHaveClass(/nd-btn-secondary/);
  await expect(page.locator("#remoteRunButton")).toBeDisabled();
  await expect(page.locator("#remoteRunMessage")).toBeHidden();
  await expect(page.locator("#computeConnection")).toHaveAttribute("data-state", "idle");
  // Nothing is probed until the user connects.
  const probes = [];
  page.on("request", (request) => {
    if (request.url().startsWith(server.origin)) probes.push(request.url());
  });
  await loadCase(page);
  await page.locator("#computeSection summary").click();
  await expect(page.locator("#remoteRunMessage")).toHaveText("Connect to a compute server first.");
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  expect(probes).toEqual([]);
  // Not connected: Run in browser is the one primary action.
  await expect(page.locator("#browserRunButton")).toHaveClass(/nd-btn-primary/);
  await expect(page.locator("#remoteRunButton")).toHaveClass(/nd-btn-secondary/);
  await expect(page.locator("#controls .nd-btn-primary")).toHaveCount(1);
  const panel = await connect(page, "wrong");
  await expect(panel.locator(".nd-message")).toContainText("rejected the access token");
  await expect(page.locator("#remoteRunButton")).toBeDisabled();
  await connect(page);
  await expect(panel).toHaveAttribute("data-state", "simulated");
  await expect(panel.locator(".nd-message")).toContainText("histo2mri 0.1.0");
  await expect(page.locator("#remoteRunButton")).toBeEnabled();
  await expect(page.locator("#remoteRunMessage")).toBeHidden();
  // Connected to a server offering histo2mri, the compute route is primary beside Run in browser.
  await expect(page.locator("#remoteRunButton")).toHaveClass(/nd-btn-primary/);
  await expect(page.locator("#remoteRunButton")).not.toHaveClass(/nd-btn-secondary/);
  await expect(page.locator("#browserRunButton")).toHaveClass(/nd-btn-primary/);
  await expect(page.locator("#browserRunButton")).not.toHaveClass(/nd-btn-secondary/);
  await expect(page.locator("#controls .nd-btn-primary")).toHaveCount(2);
  await expect(page.locator("#technicalLog")).toContainText(`histo2mri 0.1.0 in ${HISTO2MRI_IMAGE}`);
  await expect(page.locator("#technicalLog")).toContainText("CPU, no GPU visible");
  // The form's own errors are listed above the run buttons, not repeated under this one.
  await page.locator("#flip").selectOption("unset");
  await expect(page.locator("#remoteRunButton")).toBeDisabled();
  await expect(page.locator("#remoteRunMessage")).toBeHidden();
  // Privacy states the compute server's data flow.
  await page.locator(".nd-app-bar:visible").getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(page.locator("#infoDialog")).toContainText("never pass through Neurodesk");
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await expect(page.locator("#infoDialog")).toBeHidden();
  // Disconnected, the compute route is secondary again and Run in browser the one primary.
  await panel.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(panel).toHaveAttribute("data-state", "idle");
  await expect(page.locator("#remoteRunButton")).toHaveClass(/nd-btn-secondary/);
  await expect(page.locator("#remoteRunButton")).not.toHaveClass(/nd-btn-primary/);
  await expect(page.locator("#browserRunButton")).toHaveClass(/nd-btn-primary/);
  await expect(page.locator("#controls .nd-btn-primary")).toHaveCount(1);
});

test("a run on the compute server loads its grid in the 3D panel and the MRI on histology view, and offers its files", async ({ page }) => {
  test.setTimeout(180000);
  await loadCase(page);
  await connect(page);
  await page.locator("#remoteRunButton").click();
  // The shared status bar carries the run: × visible, inputs locked.
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("#orientation")).toBeDisabled();
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  await expect(page.locator("#remoteRunButton")).toBeDisabled();
  await expect(page.locator("#computeConnection").getByRole("button", { name: "Disconnect" })).toBeDisabled();
  await expect(page.locator("#statusText")).toContainText("(compute server)", { timeout: 30000 });
  await expect(page.locator("#statusText")).toHaveText(`Simulated result from ${host()} loaded · the server did not run histo2mri`, { timeout: 60000 });
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#orientation")).toBeEnabled();
  await expect(page.locator("#remoteRunButton")).toBeEnabled();
  await expect(page.locator("#technicalLog")).toContainText(/Job [0-9a-f-]+ submitted/);
  await expect(page.locator("#technicalLog")).toContainText("[19/19] Save the transform");

  // The grid is loaded as a browser run's is: result controls, the 3D overlay, the Output rows.
  await expect(page.locator("#resultInfo")).toContainText("sub-01_sample-A_stain-HE_transform_grid.npz · v5 · coronal");
  await expect(page.locator("#resultControls")).toBeVisible();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="grid"]')).toContainText("simulated placeholder");
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="log"]')).toHaveCount(1);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="overlay"]')).toHaveCount(1, { timeout: 60000 });

  // The MRI on histology view draws from the returned grid without errors.
  await page.locator("#panelView").selectOption("mri-on-histo");
  await expect(page.locator("#mohPanel")).toBeVisible();
  await expect(page.locator("#mohHint")).toBeHidden({ timeout: 60000 });
  await page.waitForFunction(() => {
    const data = document.getElementById("mohPanel").dataset;
    return data.pending === "0" && data.missing === "0" && Number(data.drawn) > 0;
  }, null, { timeout: 60000 });
  await expect(page.locator("#technicalLog")).toContainText("MRI on histology: slide as loaded");
  await expect(page.locator("#statusText")).not.toHaveClass(/error/);

  const grid = await download(page, "grid");
  expect(grid.name).toBe(`${sectionStem}_transform_grid.npz`);
  const parsed = readTransformGrid(await readNpz(new Uint8Array(grid.bytes)));
  expect(parsed.sectionId).toBe("section");
  expect(parsed.version).toBe(5);
  expect(parsed.mriSize.reduce((a, b) => a * b)).toBe(DIMS[0] * DIMS[1] * DIMS[2]);
  const log = await download(page, "log");
  expect(log.name).toBe(`${sectionStem}_remote_log.txt`);
  const text = log.bytes.toString();
  expect(text).toContain("--orientation coronal --histo-pixel-size 4 --rotation 0 --flip x --profile default --ransac-sample-size 5 --save-roi-qc --verbose");
  expect(text).toContain("SIMULATED histo2mri");

  const qc = [
    ["qc_01_preprocessed_inputs.png", "QC 01: preprocessed inputs"],
    ["qc_02_patch_matches.png", "QC 02: patch matches"],
    ["qc_03_roi_plane_3d.png", "QC 03: ROI plane (3D)"],
    ["qc_04_roi_support.png", "QC 04: ROI support"],
    ["qc_05_initial_surface.png", "QC 05: initial surface"],
    ["qc_06_refined_sheet.png", "QC 06: refined sheet"],
    ["qc_07_sheet_in_mri_volume.png", "QC 07: sheet in MRI volume"],
    ["qc_08_mri_on_histology.png", "QC 08: MRI on histology"],
    ["qc_09_mri_on_histology_rgb.png", "QC 09: MRI on histology (RGB)"],
    ["histo_in_mri_space.png", "Single panel: histology in MRI space"],
    ["mri_on_histo.png", "Single panel: MRI on histology"],
  ];
  const qcNames = qc.map(([name]) => `${sectionStem}_${name}`);
  const panels = page.locator('#resultList [data-stage^="remote-"]');
  await expect(panels).toContainText(qc.map(([, label], i) => `${label} · ${qcNames[i]}`));
  await expect(panels).toHaveCount(qc.length);
  await expect(panels.nth(8).locator(".nd-stage-label")).toHaveAttribute("title", `QC 09: MRI on histology (RGB) · ${qcNames[8]}`);
  const patch = await download(page, "remote-qc_02_patch_matches-png");
  expect(patch.name).toBe(qcNames[1]);
  expect([...patch.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

  // The sheet at MRI resolution, written from the returned grid when Download is pressed.
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="mri-on-histo"]')).toContainText(`${sectionStem}_mri_on_raw_histo.tif`);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="mri-on-sheet"]')).toContainText(`MRI on registered sheet (MRI resolution) · ${sectionStem}_mri_on_sheet.tif`);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="histo-on-sheet"]')).toContainText(`Histology on registered sheet (MRI resolution) · ${sectionStem}_histo_on_sheet.tif`);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="mri-on-sheet-nifti"]')).toHaveCount(0);
  const mriTiff = await download(page, "mri-on-sheet");
  expect(mriTiff.name).toBe(`${sectionStem}_mri_on_sheet.tif`);
  const mriRead = await readTiffStack(new Uint8Array(mriTiff.bytes).buffer);
  expect([mriRead.width, mriRead.height, mriRead.dtype]).toEqual([parsed.width, parsed.height, "uint8"]);
  expect(mriRead.data).toBeInstanceOf(Uint8Array);
  expect(mriRead.data).toEqual(mriGrey(parsed).map((value, i) => parsed.valid[i] ? value : 0));
  expect(mriRead.metadata.pixelSize.x).toBeCloseTo(1000 * parsed.mriSpacing[0], 3);
  expect(mriRead.metadata.pixelSize.y).toBeCloseTo(1000 * parsed.mriSpacing[1], 3);
  const histoTiff = await download(page, "histo-on-sheet");
  expect(histoTiff.name).toBe(`${sectionStem}_histo_on_sheet.tif`);
  // The synthetic slide uses the registered sheet’s greyscale fallback.
  const histoRead = await readTiffStack(new Uint8Array(histoTiff.bytes).buffer);
  expect(histoRead.dtype).toBe("uint8");
  expect(histoRead.data).toBeInstanceOf(Uint8Array);
  expect(histoRead.data).toEqual(greyColours(parsed).filter((_, i) => i % 3 === 0));

  // Download all outputs: every row in its listed order, the overlay gzipped, in <stem>_outputs.zip.
  const button = page.locator("#downloadAllButton");
  await expect(button).toBeEnabled();
  const listed = await page.locator("#resultList .nd-volume-toggle").evaluateAll((rows) => rows.map((row) => row.dataset.stage));
  const pending = page.waitForEvent("download");
  await button.click();
  const archive = await pending;
  expect(archive.suggestedFilename()).toBe(`${sectionStem}_outputs.zip`);
  const entries = zipEntries(readFileSync(await archive.path()));
  expect(entries.length).toBe(listed.length);
  expect(entries.every((entry) => entry.crcOk && entry.method === 0)).toBe(true);
  const names = entries.map((entry) => entry.name);
  expect(names.slice(0, 2)).toEqual([grid.name, log.name]);
  expect(names).toEqual(expect.arrayContaining([
    `${sectionStem}_mri_on_sheet.tif`,
    `${sectionStem}_histo_on_sheet.tif`,
    `${sectionStem}_mri_on_raw_histo.tif`,
    `${sectionStem}_histology_in_MRI_volume_grey.nii.gz`,
  ]));
  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry.data]));
  expect(names.filter((name) => name.endsWith(".png"))).toEqual(qcNames);
  expect(byName[patch.name].equals(patch.bytes)).toBe(true);
  expect(byName[histoTiff.name].equals(histoTiff.bytes)).toBe(true);
  expect(byName[grid.name].equals(grid.bytes)).toBe(true);
  expect(byName[log.name].equals(log.bytes)).toBe(true);
  expect(byName[`${sectionStem}_mri_on_sheet.tif`].equals(mriTiff.bytes)).toBe(true);
  const overlay = await download(page, "overlay");
  expect(overlay.name).toBe(`${sectionStem}_histology_in_MRI_volume_grey.nii.gz`);
  expect(byName[overlay.name].equals(overlay.bytes)).toBe(true);
  expect([...overlay.bytes.subarray(0, 2)]).toEqual([0x1f, 0x8b]);
  const nii = gunzipSync(overlay.bytes);
  expect(nii.readInt32LE(0)).toBe(348);
  expect(nii.subarray(344, 348).toString("latin1")).toBe("n+1\0");
  await expect(page.locator("#technicalLog")).toContainText(`Download all ${sectionStem}_outputs.zip: ${listed.length} file(s)`);

  // Remove result takes every Output row with it, and Download all outputs goes.
  expect(listed.length).toBeGreaterThan(1);
  await expect(button).toBeVisible();
  await page.locator("#clearResult").click();
  await expect(page.locator("#statusText")).toHaveText("Result removed");
  await expect(page.locator("#resultInfo")).toBeHidden();
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(button).toBeHidden();
  await expect(page.locator("#mriInfo")).not.toBeEmpty();
});

test("a generic grid follows the loaded slide even when the grey overlay is cached", async ({ page }) => {
  const buffer = syntheticTransformGrid({ mri: mri.buffer, mriFile: mri.name, histo: section.buffer, orientation: "coronal" });
  await page.goto("/");
  await page.locator("#resultInput").setInputFiles({ name: "section_transform_grid.npz", mimeType: "application/octet-stream", buffer });
  const sheet = page.locator('#resultList [data-stage="mri-on-sheet"]');
  await expect(sheet).toContainText("section_mri_on_sheet.tif");
  await page.locator("#histologyInput").setInputFiles(section);
  await expect(sheet).toContainText(`${sectionStem}_mri_on_sheet.tif`);
  await page.locator("#mriInput").setInputFiles(mri);
  const original = await download(page, "overlay");
  expect(original.name).toBe(`${sectionStem}_histology_in_MRI_volume_grey.nii.gz`);

  const replacement = "sub-01_sample-B_stain-HE";
  await page.locator("#histologyInput").setInputFiles(slide(`${replacement}_desc-clean_BF.tif`));
  await expect(sheet).toContainText(`${replacement}_mri_on_sheet.tif`);
  await expect(page.locator('#resultList [data-stage="mri-on-histo"]')).toContainText(`${replacement}_mri_on_raw_histo.tif`);
  const renamed = await download(page, "overlay");
  expect(renamed.name).toBe(`${replacement}_histology_in_MRI_volume_grey.nii.gz`);
  expect(renamed.bytes.equals(original.bytes)).toBe(true);
});

test("the footer × cancels the server job, the form unlocks, and a re-run succeeds", async ({ page }) => {
  test.setTimeout(180000);
  await loadCase(page);
  await connect(page);
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#statusText")).toContainText("(compute server)", { timeout: 30000 });
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Compute server run cancelled", { timeout: 30000 });
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#orientation")).toBeEnabled();
  await expect(page.locator("#remoteRunButton")).toBeEnabled();
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="grid"]')).toHaveCount(0);
  await page.locator("#cleanslide").check();
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#statusText")).toHaveText(`Simulated result from ${host()} loaded · the server did not run histo2mri`, { timeout: 60000 });
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="grid"]')).toHaveCount(1);
  const panels = page.locator('#resultList [data-stage^="remote-"]');
  await expect(panels).toHaveCount(13);
  await expect(panels.nth(0)).toContainText("QC 00: cleanslide stages");
  await expect(panels.nth(1)).toContainText("cleanslide: outputs");
});

test("a failed job is reported with the server's reason and the app stays usable", async ({ page }) => {
  test.setTimeout(180000);
  await loadCase(page);
  await connect(page);
  await fetch(`${server.origin}/__test/fail-next`, { method: "POST" });
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#statusText")).toHaveText("Compute server run failed: histo2mri exited with status 1", { timeout: 60000 });
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#technicalLog")).toContainText("FAILED");
  await expect(page.locator("#remoteRunButton")).toBeEnabled();
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="grid"]')).toHaveCount(0);
});

test("BIDS compute run submits the selected section and current mounting through register", async ({ page }, testInfo) => {
  const root = testInfo.outputPath("Dataset");
  for (const id of ["01", "02"]) {
    const sub = "sub-" + id;
    const base = sub + "_sample-A_stain-HE";
    const anat = join(root, sub, "anat");
    const micr = join(root, sub, "micr");
    const masks = join(root, "derivatives/brainmask", sub, "anat");
    for (const dir of [anat, micr, masks]) await mkdir(dir, { recursive: true });
    await writeFile(join(anat, sub + "_T1w.nii.gz"), mri.buffer);
    await writeFile(join(masks, sub + "_desc-brain_mask.nii.gz"), brainMask.buffer);
    await writeFile(join(micr, base + "_BF.tif"), section.buffer);
    await writeFile(join(micr, base + "_BF.json"), JSON.stringify({
      PixelSize: [6, 6], PixelSizeUnits: "um", SectionOrientation: "coronal", SectionRotation: 0, SectionFlip: "",
    }));
  }
  await page.goto("/");
  await expect(page.locator("#bidsFolderInput")).toBeAttached();
  await page.locator("#inputMode").selectOption("bids");
  await page.locator("#bidsFolderInput").setInputFiles(root);
  await page.locator("#bidsSubject").selectOption("sub-02");
  await page.locator("#bidsSection").selectOption("sub-02_sample-A_stain-HE");
  await page.locator("#flip").selectOption("x");
  await page.locator("#pixelSize").fill("4");
  await connect(page);
  await expect(page.locator("#browserRunButton")).toHaveClass(/nd-btn-primary/);
  await expect(page.locator("#remoteRunButton")).toHaveClass(/nd-btn-primary/);
  await expect(page.locator("#remoteRunButton")).not.toHaveClass(/nd-btn-secondary/);
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#resultInfo")).toContainText("sub-02_sample-A_stain-HE_transform_grid.npz", { timeout: 60000 });
  const log = await download(page, "log");
  expect(log.bytes.toString()).toContain("--histo-pixel-size 4 --rotation 0 --flip x");
  await page.locator("#bidsSubject").selectOption("sub-01");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});
