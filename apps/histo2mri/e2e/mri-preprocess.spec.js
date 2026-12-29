// In-browser MRI preprocessing (histo2mri 0.2.0 preprocess-mri: N4 in WebAssembly, SynthSeg 2.0 on
// WebGPU, src/mri-preprocess-worker.js) against the built app: the default clean-MRI path loads
// none of it, the strict preflight says why it cannot run (no WebGPU, a GPU buffer too small for
// SynthSeg at 1 mm) and names the other routes, and the wiring around the worker (progress, the
// footer ×, the prepared files under Output, the per-MRI cache) with the worker replaced by a
// stand-in. Real N4 and SynthSeg runs are measured outside this suite (they need WebGPU and
// minutes); packages/histo2mri/test/mri-preprocess.test.js runs the module and real N4 in Node.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";
import { syntheticTransformGrid } from "../../../test-utils/histo2mri-simulator.mjs";
import { fakeGpu } from "./fake-gpu.mjs";
import { expectHint } from "./hint.mjs";
import { zipEntries } from "./zip-entries.mjs";

const DIMS = [24, 28, 20];
const mri = { name: "sub-01_T1w.nii.gz", mimeType: "application/octet-stream", buffer: syntheticNifti({ dims: DIMS, spacing: [1, 1, 1], value: (i) => (i * 7) % 97 }) };
const brainMask = { name: "sub-01_desc-brain_mask.nii.gz", mimeType: "application/octet-stream", buffer: syntheticNifti({ dims: DIMS, spacing: [1, 1, 1], value: () => 1 }) };
function slide(name, width = 48, height = 32) {
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = ((i % width) * 5) & 255;
  return { name, mimeType: "image/tiff", buffer: Buffer.from(writeTiffStack({ width, height, data })) };
}
const section = slide("sub-01_sample-A_stain-HE_desc-clean_BF.tif");
const tissueMask = slide("sub-01_sample-A_stain-HE_desc-tissue_mask.tif");
const GRID = syntheticTransformGrid({ mri: mri.buffer, mriFile: mri.name, histo: section.buffer, orientation: "coronal" });
// What only MRI preprocessing may fetch: N4, SynthSeg, its model and the preprocessing worker.
const PREPROCESSING = /n4-bias|n4-worker|synthseg|\.onnx|mri-preprocess-worker|huggingface\.co/i;
// The example service worker would answer requests past page.route and the request records.
test.use({ serviceWorkers: "block" });

/** Requests of the page and its workers. */
function recordRequests(context) {
  const urls = [];
  context.on("request", (request) => urls.push(request.url()));
  return urls;
}

async function loadCase(page, { mask = true } = {}) {
  await page.goto("/");
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await page.locator("#mriInput").setInputFiles(mri);
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
  await page.locator("#histologyInput").setInputFiles(section);
  await expect(page.locator("#histologyInfo")).toContainText(section.name, { timeout: 60000 });
  if (mask) {
    await page.locator("#brainMaskInput").setInputFiles(brainMask);
    await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name);
  }
  await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
  await expect(page.locator("#tissueMaskInfo")).toContainText(tissueMask.name);
  await page.locator("#orientation").selectOption("coronal");
  await page.locator("#rotation").fill("0");
  await page.locator("#flip").selectOption("x");
  await page.locator("#pixelSize").fill("4");
}

async function download(page, stage) {
  const pending = page.waitForEvent("download");
  await page.locator(`#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-download-btn`).click();
  const file = await pending;
  return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
}

test("a clean-MRI case loads and runs without fetching N4, SynthSeg, its model or the preprocessing worker", async ({ page, context }) => {
  test.setTimeout(120000);
  const urls = recordRequests(context);
  await loadCase(page);
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  await page.locator("#browserRunButton").click();
  // The synthetic case is too small to register; the engine stops with its own message.
  await expect(page.locator("#statusText")).toHaveText(/^Registration failed: /, { timeout: 90000 });
  expect(urls.some((url) => /histo2mri-[\w-]+\.wasm/.test(url)), "the registration module was fetched").toBe(true);
  expect(urls.filter((url) => PREPROCESSING.test(url))).toEqual([]);
  // Nor does the preflight's module load until preprocessing is turned on.
  expect(urls.filter((url) => /mri-preprocess-/.test(url))).toEqual([]);
});

test("without WebGPU the browser does not preprocess, and says where it can be done", async ({ page, context }) => {
  await fakeGpu(page, null);
  const urls = recordRequests(context);
  await loadCase(page, { mask: false });
  await page.locator("#preprocessMri").check();
  await expectHint(
    page.locator("#preprocessMriHint"),
    "This browser has no WebGPU for preprocessing. Use Run on compute server or Export CLI.",
    "In the browser, SynthSeg 2.0 makes the brain mask on WebGPU only. There is no slower fallback.",
  );
  await expect(page.locator("#preprocessMriButton")).toBeDisabled();
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  await expect(page.locator("#browserRunMessage")).toBeHidden();
  // The exported command still prepares the MRI with histo2mri itself.
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#technicalLog")).toContainText("In-browser MRI preprocessing for sub-01_T1w.nii.gz: not available (no WebGPU");
  expect(urls.filter((url) => PREPROCESSING.test(url))).toEqual([]);
});

test("an MRI whose 1 mm SynthSeg grid exceeds the GPU's buffer limit is refused, with no coarser fallback", async ({ page, context }) => {
  await fakeGpu(page, 256 * 2 ** 20);
  const urls = recordRequests(context);
  await loadCase(page, { mask: false });
  await page.locator("#preprocessMri").check();
  // 24 × 28 × 20 at 1 mm pads to SynthSeg's 128³ minimum: 128³ × 288 bytes = 576 MiB.
  const detail = "SynthSeg 2.0 at 1 mm needs a 576 MiB GPU buffer (128 × 128 × 128 grid); this GPU allows 256 MiB.";
  await expectHint(page.locator("#preprocessMriHint"), "SynthSeg needs more GPU memory for this MRI. Use Run on compute server or Export CLI.", detail);
  await expect(page.locator("#technicalLog")).toContainText(detail);
  // An update that leaves the hint as it is keeps the open tooltip.
  const icon = page.locator("#preprocessMriHint .nd-info-icon");
  await icon.focus();
  await page.locator("#pixelSize").evaluate((field) => field.dispatchEvent(new Event("input", { bubbles: true })));
  await expect(icon).toBeFocused();
  await expect(page.locator("#preprocessMriHint .nd-info-tooltip")).toBeVisible();
  await icon.blur();
  await expect(page.locator("#preprocessMriButton")).toBeDisabled();
  await expect(page.locator("#browserRunMessage")).toBeHidden();
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  expect(urls.filter((url) => PREPROCESSING.test(url))).toEqual([]);
});

test("an MRI whose qform and sform disagree is refused with the fix, and the check's own failure with the other routes", async ({ page }) => {
  await fakeGpu(page, 2 ** 31 - 1);
  await loadCase(page, { mask: false });
  // The same scan with a qform (code 1, no rotation) 40 mm away from its sform.
  const bytes = gunzipSync(mri.buffer);
  bytes.writeInt16LE(1, 252);
  for (const at of [256, 260, 264]) bytes.writeFloatLE(0, at);
  for (const [k, at] of [268, 272, 276].entries()) bytes.writeFloatLE(bytes.readFloatLE(292 + 16 * k) + (k === 0 ? 40 : 0), at);
  bytes.writeInt16LE(1, 254);
  await page.locator("#mriInput").setInputFiles({ ...mri, name: "sub-02_T1w.nii", buffer: bytes });
  await expect(page.locator("#mriInfo")).toContainText("sub-02_T1w.nii", { timeout: 60000 });
  await page.locator("#preprocessMri").check();
  const hint = page.locator("#preprocessMriHint");
  await expect(hint).toContainText("disagree");
  const detail = await hint.locator(".nd-info-tooltip").textContent();
  expect(detail).toMatch(/^The NIfTI qform and sform place the volume differently \(up to \d+\.\d{3} mm apart\); keep the correct one in both/);
  await expectHint(hint, "The MRI's qform and sform disagree. Keep the correct one in both and load it again.", detail);
  await expect(page.locator("#preprocessMriButton")).toBeDisabled();

  // The check cannot load its module: the error, of any length, is in the tooltip and the log.
  await page.route(/\/mri-preprocess-(?!worker)[^/]*\.js/, (route) => route.abort());
  await loadCase(page, { mask: false });
  await page.locator("#preprocessMri").check();
  await expect(hint).toContainText("check failed");
  const error = await hint.locator(".nd-info-tooltip").textContent();
  expect(error).not.toBe("");
  await expectHint(hint, "The in-browser preprocessing check failed. Use Run on compute server or Export CLI.", error);
  await expect(page.locator("#technicalLog")).toContainText(error);
  await expect(page.locator("#browserRunMessage")).toBeHidden();
});

// The preprocessing worker replaced by a stand-in that answers as the real one does: its prepared
// MRI is the raw MRI and its mask a mask of the same grid. The first worker the page starts waits,
// so the footer × can cancel it; later ones answer at once.
const STAND_IN = (delayMs) => `
self.onmessage = async ({ data }) => {
  if (data?.type !== "run") return;
  self.postMessage({ type: "progress", fraction: 0.05, message: "N4 bias-field correction…" });
  self.postMessage({ type: "log", line: "stand-in preparation of " + data.file.name + " for " + data.app });
  await new Promise((resolve) => setTimeout(resolve, ${delayMs}));
  self.postMessage({ type: "progress", fraction: 0.5, message: "SynthSeg 2.0 · Segmenting…" });
  const t1w = await data.file.arrayBuffer();
  const mask = t1w.slice(0);
  const measurements = { raw_size: [24, 28, 20], raw_spacing_mm: [1, 1, 1], crop_index_xyz: [0, 0, 0], crop_size_xyz: [24, 28, 20],
    resampled_isotropic: false, final_size: [24, 28, 20], final_spacing_mm: [1, 1, 1], brain_mask_cm3: 12.345, n4_sec: 1.5, synthseg_sec: 2.5, total_sec: 4.5 };
  const sidecar = { SkullStripped: true, Sources: [data.file.name], GeneratedBy: [{ Name: "histo2mri", Version: "0.2.0" }], Measurements: measurements };
  self.postMessage({ type: "done", t1w, mask, sidecar, measurements, details: {}, memory: { histo2mriWasmBytes: 2 ** 24 } }, [t1w, mask]);
};
`;

async function standInWorker(page) {
  let served = 0;
  await page.route(/mri-preprocess-worker-[\w-]+\.js$/, async (route) => {
    const original = await route.fetch();
    served += 1;
    await route.fulfill({ response: original, body: STAND_IN(served === 1 ? 60000 : 50), headers: { ...original.headers(), "cache-control": "no-store" } });
  });
  // Every preprocessing worker the page starts, and whether the page terminated it.
  await page.addInitScript(() => {
    const Native = window.Worker;
    const started = (window.__preprocessWorkers = []);
    window.Worker = class extends Native {
      constructor(url, options) {
        super(url, options);
        if (!/mri-preprocess-worker/.test(String(url))) return;
        const entry = { terminated: false };
        started.push(entry);
        const terminate = this.terminate.bind(this);
        this.terminate = () => {
          entry.terminated = true;
          terminate();
        };
      }
    };
  });
  return () => page.evaluate(() => window.__preprocessWorkers.map((entry) => entry.terminated));
}

const preparedNames = ["sub-01_preproc_T1w.nii.gz", "sub-01_brain_mask.nii.gz", "sub-01_preproc_T1w.json", "sub-01_qc_00_mri_preproc.png"];
const preparedHint = "Prepared MRI: 24×28×20 voxels at 1×1×1 mm · mask 12.3 cm³";

test("Preprocess MRI runs in the browser with progress and the footer ×, lists the prepared files and caches them", async ({ page }) => {
  test.setTimeout(180000);
  await fakeGpu(page, 2 ** 31 - 1);
  const workers = await standInWorker(page);
  await loadCase(page, { mask: false });
  await page.locator("#preprocessMri").check();
  await expect(page.locator("#preprocessMriButton")).toBeEnabled();
  await expect(page.locator("#preprocessMriHint")).toBeHidden();
  await expect(page.locator("#preprocessMriButton")).toHaveAttribute("title", /Runs in this browser: N4 \(WebAssembly\) and SynthSeg 2\.0 \(WebGPU; its 53 MB model/);
  await expect(page.locator("#technicalLog")).toContainText("In-browser MRI preprocessing for sub-01_T1w.nii.gz: available (WebGPU buffer limit 2048 MiB, SynthSeg 1 mm grid 128×128×128");
  // Run in browser would prepare the MRI first.
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  await expect(page.locator("#browserRunMessage")).toBeHidden();

  // Cancelled from the footer ×: the worker is terminated and nothing is kept.
  await page.locator("#preprocessMriButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("MRI preprocessing cancelled", { timeout: 30000 });
  expect(await workers()).toEqual([true]);
  await expect(page.locator('#resultList [data-stage^="prepared-"]')).toHaveCount(0);

  await page.locator("#preprocessMriButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^MRI prepared in the browser in [\d.]+ s · Prepared MRI: 24×28×20 voxels at 1×1×1 mm · mask 12\.3 cm³$/, { timeout: 60000 });
  expect(await workers()).toEqual([true, true]);
  await expect(page.locator("#technicalLog")).toContainText("stand-in preparation of sub-01_T1w.nii.gz");
  await expect(page.locator("#technicalLog")).toContainText("MRI prepared in the browser in");
  await expect(page.locator("#preprocessMriHint")).toHaveText(preparedHint);
  // NiiVue shows the prepared MRI alone: its brain mask is never overlaid.
  await expect(page.locator("#gl1")).toHaveAttribute("data-volumes", /^[^\n]*preproc_T1w[^\n]*$/);
  await expect(page.locator("#gl1")).not.toHaveAttribute("data-volumes", /mask/);
  // The prepared files and QC figure are named after the raw MRI.
  const rows = page.locator('#resultList [data-stage^="prepared-"]');
  await expect(rows).toHaveCount(4);
  await expect(rows).toContainText(preparedNames);
  const t1w = await download(page, "prepared-mri");
  expect(t1w.name).toBe(preparedNames[0]);
  expect(gunzipSync(t1w.bytes).readInt32LE(0)).toBe(348);
  const sidecar = JSON.parse((await download(page, "prepared-sidecar")).bytes.toString());
  expect(sidecar).toMatchObject({ SkullStripped: true, GeneratedBy: [{ Name: "histo2mri", Version: "0.2.0" }], Measurements: { brain_mask_cm3: 12.345 } });
  const pendingZip = page.waitForEvent("download");
  await page.locator("#downloadAllButton").click();
  const zip = readFileSync(await (await pendingZip).path());
  expect(zipEntries(zip).map((entry) => entry.name)).toEqual(preparedNames);
  const qc = await download(page, "prepared-qc");
  expect(qc.name).toBe(preparedNames[3]);
  expect(qc.bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await expect(page.locator("#downloadAllButton")).toBeVisible();

  // Run in browser reuses the prepared MRI: no new preprocessing worker.
  await page.locator("#browserRunButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Registration failed: /, { timeout: 90000 });
  await expect(page.locator("#technicalLog")).toContainText(`Run in browser: ${section.name} on ${preparedNames[0]}`);
  expect(await workers()).toEqual([true, true]);
  await expect(rows).toHaveCount(4);

  // Undo of a result dropped on the page keeps the prepared MRI, which takes minutes to make.
  await page.locator("#viewer").evaluate((node, { name, base64 }) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name));
    node.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, composed: true, dataTransfer }));
  }, { name: "sub-01_transform_grid.npz", base64: GRID.toString("base64") });
  await expect(page.locator("#resultInfo")).toContainText("sub-01_transform_grid.npz", { timeout: 60000 });
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#resultInfo")).toBeHidden({ timeout: 30000 });
  await expect(rows).toHaveCount(4);
});

test("Run in browser prepares the raw MRI first when none is prepared, then reuses it", async ({ page }) => {
  test.setTimeout(180000);
  await fakeGpu(page, 2 ** 31 - 1);
  const workers = await standInWorker(page);
  await loadCase(page, { mask: false });
  await page.locator("#preprocessMri").check();
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  // The first stand-in waits a minute: cancel it, then run again.
  await page.locator("#browserRunButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Registration cancelled", { timeout: 30000 });
  expect(await workers()).toEqual([true]);

  await page.locator("#browserRunButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Registration failed: /, { timeout: 90000 });
  await expect(page.locator("#technicalLog")).toContainText("Run in browser: preparing the raw MRI sub-01_T1w.nii.gz first");
  await expect(page.locator("#technicalLog")).toContainText(`Run in browser: ${section.name} on ${preparedNames[0]}`);
  expect(await workers()).toEqual([true, true]);
  // Kept although the registration failed, and reused by the next run.
  await expect(page.locator('#resultList [data-stage^="prepared-"]')).toHaveCount(4);
  // Output rows offer Download only: no View button is shown.
  await expect(page.locator("#resultList .nd-view-btn:visible")).toHaveCount(0);
  await expect(page.locator("#preprocessMriHint")).toHaveText(preparedHint);
  await page.locator("#browserRunButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Registration failed: /, { timeout: 90000 });
  expect(await workers()).toEqual([true, true]);
});
