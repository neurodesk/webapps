// Run on compute server against the built app and the protocol's Node reference server
// (simulated histo2mri, test-utils/compute-reference-server.mjs) started on a free loopback port:
// the open section, same-origin marker detection, readiness, connecting, a run whose grid loads in
// the 3D panel and the MRI on histology view, the downloads, cancellation with a retry, and a
// failed job. No network beyond loopback and no data downloads.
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
import { fakeGpu } from "./fake-gpu.mjs";
import { expectHint } from "./hint.mjs";
import { zipEntries } from "./zip-entries.mjs";

const TOKEN = "e2e-token";
let server;
test.beforeAll(async () => {
  server = await startReferenceServer({ token: TOKEN, stageDelayMs: 120 });
});
test.afterAll(async () => {
  await server?.close();
});
// The server is the route under test: this browser cannot preprocess, whatever GPU the machine has.
test.beforeEach(({ page }) => fakeGpu(page, null));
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

/** The sidebar's one primary button is `primary`; the other run button is secondary. */
async function expectPrimary(page, primary) {
  const other = primary === "#remoteRunButton" ? "#browserRunButton" : "#remoteRunButton";
  await expect(page.locator(primary)).toHaveClass(/nd-btn-primary/);
  await expect(page.locator(primary)).not.toHaveClass(/nd-btn-secondary/);
  await expect(page.locator(other)).toHaveClass(/nd-btn-secondary/);
  await expect(page.locator(other)).not.toHaveClass(/nd-btn-primary/);
  await expect(page.locator("#controls .nd-btn-primary")).toHaveCount(1);
}

async function download(page, stage) {
  const pending = page.waitForEvent("download");
  await page.locator(`#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-download-btn`).click();
  const file = await pending;
  return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
}

test("the compute server section leads to its setup steps", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#computeSection")).toHaveAttribute("open", "");
  await expect(page.locator("#remoteRunButton")).toBeVisible();
  await expect(page.locator("#remoteRunButton")).toHaveText("Run on compute server");
  await page.locator("#computeConnection").getByRole("button", { name: "Download and set up compute server" }).click();
  const dialog = page.locator("#neurodeskStandaloneDialog");
  await expect(dialog.locator("#compute-pull")).toHaveText(/^docker pull vnmd\/histo2mri_/);
  await expect(dialog.locator("#compute-doctor")).toHaveText("./neurodesk-compute doctor");
  expect(await dialog.evaluate((root) => Boolean(
    root.querySelector("#compute-pull").compareDocumentPosition(root.querySelector("#compute-doctor")) & Node.DOCUMENT_POSITION_FOLLOWING,
  ))).toBe(true);
  await expect(dialog).toContainText("Check that Histology to MRI is reported as ready.");
  await expect(dialog.locator("#compute-start")).toContainText(`--allow-origin '${new URL(page.url()).origin}'`);
});

test("a page marked as served by a compute server offers its origin without probing normal hosts", async ({ page, browser, baseURL }) => {
  const infoRequests = [];
  const errors = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/info") infoRequests.push(request.url());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });

  await page.goto("/");
  await expect(page.locator("#computeSection")).toHaveAttribute("open", "");
  const panel = page.locator("#computeConnection");
  await expect(panel.locator('input[type="text"]')).toHaveValue("");
  await expect(panel.locator('input[type="password"]')).toHaveValue("");
  await expect(panel).toHaveAttribute("data-state", "idle");
  expect(infoRequests).toEqual([]);
  expect(errors).toEqual([]);

  const appUrl = new URL(page.url());
  const markedContext = await browser.newContext({ baseURL });
  try {
    const markedPage = await markedContext.newPage();
    const markedInfoRequests = [];
    const markedErrors = [];
    markedPage.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/v1/info") markedInfoRequests.push(request.url());
    });
    markedPage.on("pageerror", (error) => markedErrors.push(error.message));
    markedPage.on("console", (message) => { if (message.type() === "error") markedErrors.push(message.text()); });

    await markedContext.route((url) => url.origin === appUrl.origin && url.pathname === appUrl.pathname, async (route) => {
      const response = await route.fetch();
      const html = (await response.text()).replace("<head>", '<head>\n    <meta name="neurodesk-compute" content="same-origin" />');
      await route.fulfill({ response, body: html });
    });
    await markedContext.route(`${appUrl.origin}/api/v1/info`, (route) => route.fulfill({
      status: 200,
      json: { service: "neurodesk-compute", version: "0.8.20261229", protocol: 1, auth: "pairing" },
    }));

    await markedPage.goto(appUrl.href);
    await expect(markedPage.locator("#computeSection")).toHaveAttribute("open", "");
    const markedPanel = markedPage.locator("#computeConnection");
    await expect(markedPanel.locator('input[type="text"]')).toHaveValue(appUrl.origin);
    await expect(markedPanel.locator('input[type="password"]')).toHaveValue("");
    await expect(markedPanel.locator(".nd-message")).toContainText("served by a compute server");
    await expect(markedPanel.getByRole("button", { name: "Download and set up compute server" })).toBeHidden();
    expect(markedInfoRequests).toEqual([`${appUrl.origin}/api/v1/info`]);
    expect(markedErrors).toEqual([]);
  } finally {
    await markedContext.close();
  }
});

test("a server started with --cpu reports processor execution without saying no GPU visible", async ({ page }) => {
  await page.context().route(`${server.origin}/api/v1/info`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), simulated: false, runner: "docker", cpu: true } });
  });
  await page.goto("/");
  const panel = await connect(page);
  await expect(panel).toHaveAttribute("data-state", "connected");
  await expect(panel.locator(".nd-message.success")).toContainText("docker, CPU. Slower than a GPU.");
  await expect(panel.locator(".nd-message.success")).not.toContainText("no GPU visible");
  await expect(page.locator("#technicalLog")).toContainText("CPU (--cpu)");
});

test("the compute server section starts open, stays user-controlled, is secondary until paired, and says what blocks it", async ({ page }) => {
  const probes = [];
  const errors = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.url().startsWith(server.origin) || url.pathname === "/api/v1/info") probes.push(request.url());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });

  await page.goto("/");
  await expect(page.locator("#computeSection")).toHaveAttribute("open", "");
  await expect(page.locator("#computeSection summary")).toHaveText("Compute server");
  await expect(page.locator("#remoteRunButton")).toBeVisible();
  await expectPrimary(page, "#browserRunButton");
  await expect(page.locator("#remoteRunButton")).toBeDisabled();
  await expect(page.locator("#remoteRunMessage")).toBeHidden();
  await expect(page.locator("#computeConnection")).toHaveAttribute("data-state", "idle");

  // If the user closes Compute server, loading files does not reopen it behind their back.
  await page.locator("#computeSection summary").click();
  await expect(page.locator("#computeSection")).not.toHaveAttribute("open", "");
  await page.locator("#mriInput").setInputFiles(mri);
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
  await expect(page.locator("#computeSection")).not.toHaveAttribute("open", "");

  await loadCase(page);
  await expect(page.locator("#computeSection")).toHaveAttribute("open", "");
  await expect(page.locator("#remoteRunMessage")).toHaveText("Connect to a compute server first.");
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  expect(probes).toEqual([]);
  expect(errors).toEqual([]);
  // Not connected: Run in browser is the one primary action.
  await expectPrimary(page, "#browserRunButton");
  const panel = await connect(page, "wrong");
  await expect(panel.locator(".nd-message")).toContainText("rejected the pairing code");
  await expect(page.locator("#remoteRunButton")).toBeDisabled();
  await expectPrimary(page, "#browserRunButton");
  await connect(page);
  await expect(panel).toHaveAttribute("data-state", "simulated");
  await expect(panel.locator(".nd-message")).toContainText("histo2mri 0.2.0");
  await expect(page.locator("#remoteRunButton")).toBeEnabled();
  await expect(page.locator("#remoteRunMessage")).toBeHidden();
  // Connected to a server offering histo2mri, the compute route is the one primary action; the
  // browser route stays available beside it.
  await expectPrimary(page, "#remoteRunButton");
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  await expect(page.locator("#technicalLog")).toContainText(`histo2mri 0.2.0 (register, preprocess-mri) in ${HISTO2MRI_IMAGE}`);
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
  await expect(page.locator("#computeSection")).toHaveAttribute("open", "");
  await expectPrimary(page, "#browserRunButton");
});

test("a server without histo2mri leaves Run in browser the primary action", async ({ page }) => {
  await loadCase(page);
  await page.route(`${server.origin}/api/v1/info`, async (route) => {
    const response = await route.fetch();
    const info = await response.json();
    if (info.tools) info.tools = info.tools.filter((tool) => tool.id !== "histo2mri");
    await route.fulfill({ response, json: info });
  });
  const panel = await connect(page);
  await expect(panel).toHaveAttribute("data-state", "simulated");
  await expect(page.locator("#remoteRunMessage")).toHaveText("This server offers no histo2mri register tool.");
  await expect(page.locator("#remoteRunButton")).toBeDisabled();
  await expectPrimary(page, "#browserRunButton");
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
  for (const id of ["mriInput", "histologyInput", "tissueMaskInput", "brainMaskInput"]) await expect(page.locator(`#${id}`)).toBeDisabled();
  // A run keeps its case, also from the Undo of an earlier drop (checked again after the run).
  await page.locator("#histologyInput").evaluate((input) => {
    input.dispatchEvent(new CustomEvent("nd-replace", { bubbles: true, detail: { undo: true } }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(page.locator("#remoteRunButton")).toBeDisabled();
  await expect(page.locator("#computeConnection").getByRole("button", { name: "Disconnect" })).toBeDisabled();
  await expect(page.locator("#statusText")).toContainText("(compute server)", { timeout: 30000 });
  await expect(page.locator("#statusText")).toHaveText(`Simulated result from ${host()} loaded · the server did not run histo2mri`, { timeout: 60000 });
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#orientation")).toBeEnabled();
  await expect(page.locator("#remoteRunButton")).toBeEnabled();
  await expect(page.locator("#histologyInfo")).toContainText(section.name);
  await expect(page.locator("#technicalLog")).toContainText(/Job [0-9a-f-]+ submitted/);
  await expect(page.locator("#technicalLog")).toContainText("[19/19] Save the transform");

  // The grid is loaded as a browser run's is: result controls, the 3D overlay, the Output rows.
  await expect(page.locator("#resultInfo")).toContainText("sub-01_sample-A_stain-HE_transform_grid.npz · v5 · coronal");
  await expect(page.locator("#resultControls")).toBeVisible();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="grid"]')).toContainText("simulated placeholder");
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="log"]')).toHaveCount(1);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="overlay"]')).toHaveCount(1, { timeout: 60000 });
  // Output rows offer Download only: no View button is shown.
  await expect(page.locator("#resultList .nd-view-btn:visible")).toHaveCount(0);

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

test("the log names the GPU that histo2mri gets, which can differ from the server's", async ({ page }) => {
  test.setTimeout(120000);
  await loadCase(page);
  await page.route(`${server.origin}/api/v1/info`, async (route) => {
    const response = await route.fetch();
    const info = await response.json();
    const tool = info.tools?.find((entry) => entry.id === "histo2mri");
    if (tool) {
      info.gpu = { available: true, name: "Test GPU" };
      tool.gpu = { available: false, name: "Test GPU" };
    }
    await route.fulfill({ response, json: info });
  });
  await connect(page);
  await page.locator("#remoteRunButton").click();
  const log = page.locator("#technicalLog");
  await expect(log).toContainText("Run on compute server", { timeout: 30000 });
  const lines = (await log.textContent()).match(/(?:CPU, cannot use|GPU) Test GPU/g);
  expect(lines).toEqual(["CPU, cannot use Test GPU", "CPU, cannot use Test GPU"]);
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Compute server run cancelled", { timeout: 30000 });
});

test("the footer × cancels the server job, the form unlocks, and a re-run succeeds", async ({ page }) => {
  test.setTimeout(180000);
  await loadCase(page);
  await connect(page);
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#statusText")).toContainText("(compute server)", { timeout: 30000 });
  await expectPrimary(page, "#remoteRunButton");
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Compute server run cancelled", { timeout: 30000 });
  await expectPrimary(page, "#remoteRunButton");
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
  await expectPrimary(page, "#remoteRunButton");
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#resultInfo")).toContainText("sub-02_sample-A_stain-HE_transform_grid.npz", { timeout: 60000 });
  const log = await download(page, "log");
  expect(log.bytes.toString()).toContain("--histo-pixel-size 4 --rotation 0 --flip x");
  await page.locator("#bidsSubject").selectOption("sub-01");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

// --- MRI preprocessing on the compute server (histo2mri preprocess-mri / --preprocess-mri). The
// reference server's prepared MRI is a placeholder: the raw MRI and a mask of its nonzero voxels.
const rawStem = "sub-01";
const preparedNames = [`${rawStem}_preproc_T1w.nii.gz`, `${rawStem}_brain_mask.nii.gz`, `${rawStem}_preproc_T1w.json`, `${rawStem}_qc_00_mri_preproc.png`];
const nonzeroVoxels = Array.from({ length: DIMS[0] * DIMS[1] * DIMS[2] }, (_, i) => (i * 7) % 97).filter(Boolean).length;
const preparedHint = `Simulated MRI: ${DIMS.join("×")} voxels at 1×1×1 mm · mask ${(nonzeroVoxels / 1000).toFixed(1)} cm³`;

test("Preprocess MRI prepares the raw MRI once, can be cancelled, and its result serves both run routes", async ({ page }) => {
  test.setTimeout(180000);
  await loadCase(page);
  await page.locator("#preprocessMri").check();
  await expect(page.locator("#brainMaskGroup")).toBeHidden();
  await expect(page.locator("#preprocessMriButton")).toBeDisabled();
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  await connect(page);
  await expect(page.locator("#preprocessMriButton")).toBeEnabled();
  await expect(page.locator("#preprocessMriButton")).toHaveText("Preprocess MRI on compute server");
  await expect(page.locator("#preprocessMriButton")).toHaveClass(/nd-btn-secondary/);
  await expect(page.locator("#preprocessMriHint")).toBeHidden();
  // The server can prepare it and this browser cannot: said once, under Run in browser.
  await expectHint(
    page.locator("#browserRunMessage"),
    "This browser has no WebGPU for preprocessing. Use Run on compute server or Export CLI.",
    "In the browser, SynthSeg 2.0 makes the brain mask on WebGPU only. There is no slower fallback.",
  );
  await expect(page.locator("#technicalLog")).toContainText("register, preprocess-mri");

  // Cancelled from the footer ×: nothing is kept.
  await page.locator("#preprocessMriButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("#remoteRunButton")).toBeDisabled();
  await expect(page.locator("#preprocessMriButton")).toBeDisabled();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("MRI preprocessing cancelled", { timeout: 30000 });
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="prepared-mri"]')).toHaveCount(0);
  await expect(page.locator("#browserRunButton")).toBeDisabled();

  await page.locator("#preprocessMriButton").click();
  await expect(page.locator("#statusText")).toHaveText(`Simulated MRI preparation from ${host()} loaded · the server did not run N4 or SynthSeg`, { timeout: 60000 });
  await expect(page.locator("#technicalLog")).toContainText('"command":"preprocess-mri"');
  await expect(page.locator("#technicalLog")).toContainText("SynthSeg 2.0");
  // Measurements only: the prepared geometry and the mask volume.
  await expectHint(page.locator("#preprocessMriHint"), preparedHint);
  // The raw MRI stays the loaded input; the prepared files are listed under Output.
  await expect(page.locator("#mriInfo")).toContainText(mri.name);
  const rows = page.locator('#resultList [data-stage^="prepared-"]');
  await expect(rows).toHaveCount(4);
  await expect(rows).toContainText(preparedNames);
  const t1w = await download(page, "prepared-mri");
  expect(t1w.name).toBe(preparedNames[0]);
  expect(gunzipSync(t1w.bytes).readInt32LE(0)).toBe(348);
  const mask = await download(page, "prepared-mask");
  expect(mask.name).toBe(preparedNames[1]);
  const sidecar = JSON.parse((await download(page, "prepared-sidecar")).bytes.toString());
  expect(sidecar).toMatchObject({ SkullStripped: true, Simulated: true });
  expect(sidecar.Measurements.brain_mask_cm3).toBeCloseTo(nonzeroVoxels / 1000, 6);

  // Simulated placeholder preparation stays isolated from real browser registration, while
  // Run on compute server against the same simulated server reuses it.
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#statusText")).toHaveText(`Simulated result from ${host()} loaded · the server did not run histo2mri`, { timeout: 60000 });
  await expect(page.locator("#technicalLog")).toContainText(`reusing the prepared MRI ${preparedNames[0]}`);
  await expect(page.locator("#technicalLog")).toContainText('"preprocessMri":false');
  const log = await download(page, "log");
  expect(log.bytes.toString()).not.toContain("--preprocess-mri");
  expect(log.bytes.toString()).toContain(`--mri-mask`);
  const grid = readTransformGrid(await readNpz(new Uint8Array((await download(page, "grid")).bytes)));
  expect(grid.mriSize.reduce((a, b) => a * b)).toBe(DIMS[0] * DIMS[1] * DIMS[2]);
  await expect(page.locator('#resultList [data-stage^="prepared-"]')).toHaveCount(4);
  await expect(page.locator("#statusText")).not.toHaveClass(/error/);

  // Unchecked, the loaded brain mask is back and the cache waits for the next time.
  await page.locator("#preprocessMri").uncheck();
  await expect(page.locator("#brainMaskGroup")).toBeVisible();
  await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name);
  await page.locator("#preprocessMri").check();
  await expect(page.locator("#preprocessMriHint")).toHaveText(preparedHint);
});

test("a run with --preprocess-mri prepares the MRI on the server, keeps the prepared files, and zips them", async ({ page }) => {
  test.setTimeout(180000);
  await loadCase(page);
  await page.locator("#preprocessMri").check();
  await connect(page);
  await expect(page.locator("#remoteRunButton")).toBeEnabled();
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#statusText")).toHaveText(`Simulated result from ${host()} loaded · the server did not run histo2mri`, { timeout: 60000 });
  await expect(page.locator("#technicalLog")).toContainText("preparing the raw MRI first (--preprocess-mri)");
  await expect(page.locator("#technicalLog")).toContainText('"preprocessMri":true');
  await expect(page.locator("#technicalLog")).toContainText("prepared the MRI");
  const log = await download(page, "log");
  expect(log.bytes.toString()).toContain("--flip x --preprocess-mri --profile default");
  expect(log.bytes.toString()).not.toContain("--mri-mask");
  // The grid is on the prepared MRI, which the viewer now shows.
  const gridFile = await download(page, "grid");
  const grid = readTransformGrid(await readNpz(new Uint8Array(gridFile.bytes)));
  expect(grid.mriSource).toBe("section_T1w.nii.gz");
  await expect(page.locator("#resultMessage")).toBeHidden();
  await expect(page.locator("#preprocessMriHint")).toHaveText(preparedHint);
  // NiiVue shows the prepared MRI and the histology overlay: the prepared brain mask is never overlaid.
  const volumes = (await page.locator("#gl1").getAttribute("data-volumes")).split("\n");
  expect(volumes).toHaveLength(2);
  expect(volumes[0]).toMatch(/preproc_T1w/);
  expect(volumes.join("\n")).not.toMatch(/mask/);
  const rows = page.locator('#resultList [data-stage^="prepared-"]');
  await expect(rows).toHaveCount(4);
  await expect(rows).toContainText(preparedNames);
  // Kept once, under the raw MRI's name: no second copy among the run's own outputs.
  await expect(page.locator('#resultList [data-stage^="remote-"]', { hasText: "Prepared MRI" })).toHaveCount(0);
  // Simulated placeholder preparation must not enable a real in-browser registration.
  await expect(page.locator("#browserRunButton")).toBeDisabled();

  const pending = page.waitForEvent("download");
  await page.locator("#downloadAllButton").click();
  const names = zipEntries(readFileSync(await (await pending).path())).map((entry) => entry.name);
  expect(names).toEqual(expect.arrayContaining([...preparedNames, gridFile.name]));

  await page.locator("#clearResult").click();
  await expect(page.locator("#statusText")).toHaveText("Result removed");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#downloadAllButton")).toBeHidden();
  await expect(page.locator("#preprocessMriHint")).toBeHidden();
  await expect(page.locator("#mriInfo")).toContainText(mri.name);
});

test("a BIDS subject without a brain mask turns preprocessing on, exports it, and prepares its MRI once", async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const root = testInfo.outputPath("Study");
  const anat = join(root, "sub-01", "anat");
  const micr = join(root, "sub-01", "micr");
  for (const dir of [anat, micr]) await mkdir(dir, { recursive: true });
  await writeFile(join(anat, "sub-01_T1w.nii.gz"), mri.buffer);
  for (const sample of ["A", "B"]) {
    await writeFile(join(micr, `sub-01_sample-${sample}_stain-HE_BF.tif`), section.buffer);
    await writeFile(join(micr, `sub-01_sample-${sample}_stain-HE_BF.json`), JSON.stringify({
      PixelSize: [4, 4], PixelSizeUnits: "um", SectionOrientation: "coronal", SectionRotation: 0, SectionFlip: "x",
    }));
  }
  await page.goto("/");
  await expect(page.locator("#bidsFolderInput")).toBeAttached();
  await page.locator("#inputMode").selectOption("bids");
  await page.locator("#bidsFolderInput").setInputFiles(root);
  await page.locator("#bidsSection").selectOption("sub-01_sample-A_stain-HE");
  await expect(page.locator("#preprocessMri")).toBeChecked({ timeout: 60000 });
  await expect(page.locator("#preprocessMriNote")).toHaveText("No brain mask in BIDS; MRI preprocessing enabled (uncheck to load a mask manually).");
  await expect(page.locator("#brainMaskGroup")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  const command = await download(page, "command");
  const text = command.bytes.toString();
  expect(text).toContain("--preprocess-mri");
  expect(text).not.toContain("--mri-mask");
  expect(text).toMatch(/# Whole dataset: histo2mri bids \S+ out participant .*--preprocess-mri/);

  await connect(page);
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#resultInfo")).toContainText("sub-01_sample-A_stain-HE_transform_grid.npz", { timeout: 60000 });
  await expect(page.locator("#technicalLog")).toContainText("preparing the raw MRI first (--preprocess-mri)");
  await expect(page.locator("#preprocessMriHint")).toHaveText(preparedHint);
  // Another section of the same subject reuses the prepared MRI.
  await page.locator("#bidsSection").selectOption("sub-01_sample-B_stain-HE");
  await expect(page.locator("#preprocessMri")).toBeChecked();
  await expect(page.locator("#preprocessMriHint")).toHaveText(preparedHint);
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#resultInfo")).toContainText("sub-01_sample-B_stain-HE_transform_grid.npz", { timeout: 60000 });
  await expect(page.locator("#technicalLog")).toContainText(`reusing the prepared MRI ${preparedNames[0]}`);
  const log = await download(page, "log");
  expect(log.bytes.toString()).not.toContain("--preprocess-mri");
  expect(log.bytes.toString()).toContain("--mri-mask");
});

test("opening an external transform grid after a completed run drops prior run rows from Output and Download all", async ({ page }) => {
  test.setTimeout(180000);
  await loadCase(page);
  await connect(page);
  await page.locator("#remoteRunButton").click();
  await expect(page.locator("#statusText")).toHaveText(`Simulated result from ${host()} loaded · the server did not run histo2mri`, { timeout: 60000 });
  const runAGrid = await download(page, "grid");
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="log"]')).toHaveCount(1);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="grid"]')).toHaveCount(1);

  // Import a different external grid (re-labeled bytes of a valid v5 grid): run A's rows must disappear.
  await page.locator("#resultInput").setInputFiles({
    name: "external-grid-B_transform_grid.npz",
    mimeType: "application/octet-stream",
    buffer: runAGrid.bytes,
  });
  await expect(page.locator("#resultInfo")).toContainText("external-grid-B_transform_grid.npz", { timeout: 30000 });
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="grid"]')).toHaveCount(0);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="log"]')).toHaveCount(0);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage^="remote-"]')).toHaveCount(0);

  const pending = page.waitForEvent("download");
  await page.locator("#downloadAllButton").click();
  const names = zipEntries(readFileSync(await (await pending).path())).map((entry) => entry.name);
  expect(names.some((name) => name.includes("_remote_log.txt") || name.includes("_qc_"))).toBe(false);
  expect(names.some((name) => name.includes("_mri_on_sheet.tif"))).toBe(true);
});
