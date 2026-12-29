// Browser tests against the built app (vite preview, see playwright.config.js): boot, the shared
// shell, the input order, the mounting controls, the export, the hosted examples with their
// failure, retry and cancellation paths, and the browser-agent operation. The examples' files are
// full-resolution NextBrain slides of 165-240 MB; the tests serve small stand-ins at the same URLs
// (see serveExampleFixtures) and never download them.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { readTiffStack, writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { parseNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";
import { mriViewGeometry } from "../src/section-geometry.js";
import { readNpz } from "../src/npz.js";
import { greyColours, mriGrey, readTransformGrid, sheetSliceSpan } from "../src/result.js";
import { syntheticTransformGrid } from "../test/npz-fixture.mjs";
import { fakeGpu } from "./fake-gpu.mjs";
import { holdMri } from "./hold-mri.mjs";
import { zipEntries } from "./zip-entries.mjs";
import { execFileSync } from "node:child_process";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

const mri = { name: "sub-01_T1w.nii.gz", mimeType: "application/octet-stream", buffer: syntheticNifti() };
const brainMask = { name: "sub-01_desc-brain_mask.nii.gz", mimeType: "application/octet-stream", buffer: syntheticNifti() };
function slide(name, width = 48, height = 32, seed = 0) {
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = ((i % width) * 5 + seed) & 255;
  return { name, mimeType: "image/tiff", buffer: Buffer.from(writeTiffStack({ width, height, data })) };
}
const section = slide("sub-01_sample-A_stain-HE_desc-clean_BF.tif");
// A registration result made in code for a synthetic coronal MRI: no run output or lab data.
const runMri = { name: "sub-02_T1w.nii.gz", mimeType: "application/octet-stream", buffer: syntheticNifti({ dims: [24, 28, 20], spacing: [1, 1, 1], value: (i) => (i * 7) % 97 }) };
const runLayout = (() => {
  const volume = parseNiftiVolume(new Uint8Array(gunzipSync(runMri.buffer)).buffer);
  return mriViewGeometry(volume.affine, volume.dims, "coronal");
})();
const npz = (name, options) => ({ name, mimeType: "application/octet-stream", buffer: syntheticTransformGrid(runLayout, options) });
const grid = npz("sub-02_sample-A_stain-HE_transform_grid.npz");
// The same volume stored L, A, I (as NextBrain is) through its sform alone: NiiVue then reorients it,
// so its own voxel indices differ from the stored ones along x and z.
const LAI_AFFINE = [[-1, 0, 0, 23], [0, 1, 0, 0], [0, 0, -1, 19], [0, 0, 0, 1]];
const laiMri = (() => {
  const bytes = Buffer.from(gunzipSync(runMri.buffer));
  bytes.writeInt16LE(0, 252);
  bytes.writeInt16LE(1, 254);
  LAI_AFFINE.slice(0, 3).forEach((row, r) => row.forEach((value, c) => bytes.writeFloatLE(value, 280 + 16 * r + 4 * c)));
  return { name: "sub-03_T1w.nii.gz", mimeType: "application/octet-stream", buffer: gzipSync(bytes) };
})();
// The cutting-axis slices the synthetic sheet spans, as the app computes them.
const gridSpan = async () => sheetSliceSpan(readTransformGrid(await readNpz(grid.buffer)));

// The RGBA pixels of a 2D canvas, or of a PNG screenshot decoded in the page (for the WebGL panel).
const canvasPixels = (page, id) => page.evaluate((id) => {
  const canvas = document.getElementById(id);
  return Array.from(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data);
}, id);
const screenshotPixels = (page, png) => page.evaluate(async (base64) => {
  const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext("2d");
  context.drawImage(bitmap, 0, 0);
  return { width: bitmap.width, height: bitmap.height, data: Array.from(context.getImageData(0, 0, bitmap.width, bitmap.height).data) };
}, png.toString("base64"));
// The share of a region's pixels that differ from the panel's background (its top-left pixel).
function drawnShare({ width, height, data }, [x0, y0, x1, y1]) {
  const background = data.slice(0, 3);
  let drawn = 0;
  let total = 0;
  for (let y = Math.floor(y0 * height); y < Math.floor(y1 * height); y++) {
    for (let x = Math.floor(x0 * width); x < Math.floor(x1 * width); x++) {
      const i = 4 * (y * width + x);
      total++;
      if ([0, 1, 2].some((k) => Math.abs(data[i + k] - background[k]) > 8)) drawn++;
    }
  }
  return drawn / total;
}
// A colour slide covering the synthetic sheet (canvas 24 × 20 → slide pixels up to about 94 × 78).
const colourSlide = (() => {
  const [width, height] = [84, 100];
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) data.set([200, 60 + (i % width), 120], 3 * i);
  return { name: "sub-02_sample-A_stain-HE_BF.tif", mimeType: "image/tiff", buffer: Buffer.from(writeTiffStack({ width, height, data, rgb: true })) };
})();
const oldGrid = npz("sub-02_sample-B_stain-HE_transform_grid.npz", { version: 4 });
const tissueMask = slide("sub-01_sample-A_stain-HE_desc-tissue_mask.tif");

async function open(page) {
  await page.goto("/");
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
}

async function loadInputs(page) {
  await page.locator("#mriInput").setInputFiles(mri);
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
  await page.locator("#histologyInput").setInputFiles(section);
  await expect(page.locator("#histologyInfo")).toContainText(section.name, { timeout: 60000 });
  await page.locator("#brainMaskInput").setInputFiles(brainMask);
  await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name);
  await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
  await expect(page.locator("#tissueMaskInfo")).toContainText(tissueMask.name);
}

async function mount(page, { orientation = "coronal", rotation = "30", flip = "x", pixel = "4" } = {}) {
  await page.locator("#orientation").selectOption(orientation);
  await page.locator("#rotation").fill(rotation);
  await page.locator("#flip").selectOption(flip);
  await page.locator("#pixelSize").fill(pixel);
}

async function downloadText(page, stage) {
  const download = page.waitForEvent("download");
  await page.locator(`#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-download-btn`).click();
  const file = await download;
  return { name: file.suggestedFilename(), text: readFileSync(await file.path(), "utf8") };
}

test("app boots", async ({ page }) => {
  await open(page);
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await open(page);
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await expect(page.locator("#infoDialog")).toContainText("common curved surface");
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await open(page);
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("mounting is never defaulted and the mirror indicator follows the flip", async ({ page }) => {
  await open(page);
  await expect(page.locator("#orientation")).toHaveValue("");
  await expect(page.locator("#rotation")).toHaveValue("");
  await expect(page.locator("#flip")).toHaveValue("unset");
  await expect(page.locator("#pixelSize")).toHaveValue("");
  await expect(page.locator("#mirroredValue")).toHaveText("Not set");
  for (const [flip, mirrored] of [["none", "No"], ["x", "Yes"], ["y", "Yes"], ["xy", "No"], ["unset", "Not set"]]) {
    await page.locator("#flip").selectOption(flip);
    await expect(page.locator("#mirroredValue")).toHaveText(mirrored);
  }
  await page.locator("#rotateCcw").click();
  await expect(page.locator("#rotation")).toHaveValue("90");
  await page.locator("#rotateCcw").click();
  await page.locator("#rotateCcw").click();
  await expect(page.locator("#rotation")).toHaveValue("-90");
  await page.locator("#rotateCw").click();
  await expect(page.locator("#rotation")).toHaveValue("180");
});

test("export and Run in browser stay disabled until every input, the pixel size and the mounting are set", async ({ page }) => {
  await open(page);
  await loadInputs(page);
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#exportMessage")).toBeVisible();
  // A plain TIFF records no calibrated pixel size: the field stays empty, never guessed, and the
  // message right above the run buttons asks for it.
  await expect(page.locator("#pixelSize")).toHaveValue("");
  await expect(page.locator("#pixelSource")).toHaveText("No calibrated pixel size in the file; enter it.");
  await mount(page, { pixel: "" });
  await expect(page.locator("#pixelSize")).toHaveValue("");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  await expect(page.locator("#exportMessage")).toHaveText("Enter the pixel size (µm) first: the slide records no calibrated size.");
  const message = await page.locator("#exportMessage").boundingBox();
  const button = await page.locator("#browserRunButton").boundingBox();
  expect(message.y + message.height).toBeLessThanOrEqual(button.y);
  // A typed size is used as it is: no separate confirmation.
  await expect(page.locator("#pixelConfirm")).toHaveCount(0);
  await page.locator("#pixelSize").fill("4");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  await expect(page.locator("#exportMessage")).toBeHidden();
  await page.locator("#flip").selectOption("unset");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#flip").selectOption("none");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#pixelSize").fill("0");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  await expect(page.locator("#exportMessage")).toHaveText("The pixel size must be a positive number of µm.");
  await page.locator("#pixelSize").fill("");
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  await expect(page.locator("#exportMessage")).toHaveText("Enter the pixel size (µm) first: the slide records no calibrated size.");
});

test("the exported command holds exactly what was set, and no sidecar is written", async ({ page }) => {
  await open(page);
  await loadInputs(page);
  await mount(page);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Command ready · mirrored: yes");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  const command = await downloadText(page, "command");
  expect(command.name).toBe("histo2mri_register.sh");
  expect(command.text).toContain([
    "histo2mri register \\",
    `  --histo ${section.name} \\`,
    `  --histo-mask ${tissueMask.name} \\`,
    `  --mri ${mri.name} \\`,
    `  --mri-mask ${brainMask.name} \\`,
    "  -o out/sub-01_sample-A_stain-HE_desc-clean_BF \\",
    "  --orientation coronal \\",
    "  --histo-pixel-size 4 \\",
    "  --rotation 30 \\",
    "  --flip x \\",
    "  --profile default",
  ].join("\n"));
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="sidecar"]')).toHaveCount(0);
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="command"] .nd-download-btn')).toBeVisible();
  // Output rows offer Download only: no View button is shown.
  await expect(page.locator("#resultList .nd-view-btn:visible")).toHaveCount(0);
  // Changing an input withdraws the stale export.
  await page.locator("#flip").selectOption("y");
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="command"]')).toHaveCount(0);
});

test("cleanslide keeps the tissue mask loadable, refuses anisotropic pixels and passes the threshold", async ({ page }) => {
  await open(page);
  await page.locator("#mriInput").setInputFiles(mri);
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
  await page.locator("#histologyInput").setInputFiles(section);
  await expect(page.locator("#histologyInfo")).toContainText(section.name, { timeout: 60000 });
  await page.locator("#brainMaskInput").setInputFiles(brainMask);
  const title = page.locator("#histologyPanelTitle");
  const canvas = page.locator("#histologyPreview");
  await expect(page.locator("#cleanViewField")).toBeHidden();
  await page.locator("#cleanslide").check();
  await expect(page.locator("#tissueMaskDrop")).toBeVisible();
  await expect(page.locator("#cleanslideHint")).toHaveText("cleanslide will make the tissue mask if none is loaded.");
  await expect(page.locator("#thresholdField")).toBeVisible();
  // The cleaning preview starts on the raw slide; the cleaned views are one choice away.
  await expect(page.locator("#cleanViewField")).toBeVisible();
  await expect(page.locator("#cleanView")).toHaveValue("raw");
  await expect(title).toHaveText("Histology as mounted · rotation, flip not set");
  await page.locator("#cleanView").selectOption("rgb");
  // The cleaning preview needs the pixel size; until then the raw slide is shown.
  await expect(title).toHaveText("Cleaning preview needs one pixel size · raw slide shown · rotation, flip not set");
  await mount(page, { pixel: "4 5", flip: "none" });
  await expect(page.locator("#exportMessage")).toContainText("square pixels");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#pixelSize").fill("4");
  // Cleaned RGB as chosen, recomputed as the threshold changes, inverted grey on request.
  await expect(title).toHaveText("Cleaning preview (approx.) · cleaned RGB");
  await expect(canvas).toHaveAttribute("data-clean-threshold", "240");
  await page.locator("#threshold").fill("120");
  await expect(canvas).toHaveAttribute("data-clean-threshold", "120");
  await page.locator("#cleanView").selectOption("raw");
  await expect(title).toHaveText("Histology as mounted");
  await expect(canvas).not.toHaveAttribute("data-clean-threshold");
  await page.waitForTimeout(200);
  const raw = await canvas.screenshot();
  await page.locator("#cleanView").selectOption("grey");
  await expect(title).toHaveText("Cleaning preview (approx.) · inverted grey");
  await page.waitForTimeout(200);
  expect((await canvas.screenshot()).equals(raw)).toBe(false);
  await page.locator("#cleanView").selectOption("rgb");
  await page.locator("#threshold").fill("auto");
  await expect(canvas).toHaveAttribute("data-clean-threshold", /^\d+$/);
  // Unchecking returns to the raw slide at once; checking again brings the preview back.
  await page.locator("#cleanslide").uncheck();
  await expect(title).toHaveText("Histology as mounted");
  await expect(page.locator("#cleanViewField")).toBeHidden();
  await page.locator("#cleanslide").check();
  await expect(title).toHaveText("Cleaning preview (approx.) · cleaned RGB");
  await page.locator("#runButton").click();
  const command = await downloadText(page, "command");
  expect(command.text).not.toContain("--histo-mask");
  expect(command.text).toContain("--flip '' \\\n  --cleanslide \\\n  --cleanslide-background-threshold auto");
});

test("cancelling a tissue mask in the preview worker leaves the previous mask in place", async ({ page }) => {
  await holdMri(page, "tissue");
  await open(page);
  await page.locator("#tissueMaskInput").setInputFiles(slide("previous.tif"));
  await expect(page.locator("#tissueMaskInfo")).toContainText("previous.tif");
  await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
  await page.waitForFunction(() => window.mriHeld);
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Loading cancelled");
  await expect(page.locator("#tissueMaskInfo")).toContainText("previous.tif");
  await page.evaluate(() => window.releaseMri());
  await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
  await expect(page.locator("#tissueMaskInfo")).toContainText(tissueMask.name);
});

test("a tissue mask loaded with --cleanslide on turns it off; removing it leaves both routes open", async ({ page }) => {
  await open(page);
  await page.locator("#mriInput").setInputFiles(mri);
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
  await page.locator("#histologyInput").setInputFiles(section);
  await expect(page.locator("#histologyInfo")).toContainText(section.name, { timeout: 60000 });
  await page.locator("#brainMaskInput").setInputFiles(brainMask);
  await mount(page);
  await page.locator("#cleanslide").check();
  await expect(page.locator("#tissueMaskDrop")).toBeVisible();
  await expect(page.locator("#cleanslideHint")).toHaveText("cleanslide will make the tissue mask if none is loaded.");
  // Loading a mask with --cleanslide on: the mask is used and --cleanslide is turned off.
  await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
  await expect(page.locator("#tissueMaskInfo")).toContainText(tissueMask.name);
  await expect(page.locator("#cleanslide")).not.toBeChecked();
  await expect(page.locator("#statusText")).toHaveText(`${tissueMask.name} loaded · --cleanslide turned off, so this tissue mask is used`);
  await expect(page.locator("#cleanslideHint")).toBeHidden();
  await expect(page.locator("#clearTissueMask")).toBeVisible();
  await expect(page.locator("#runButton")).toBeEnabled();
  // Turning --cleanslide on over a loaded mask says the mask is ignored; the command leaves it out.
  await page.locator("#cleanslide").check();
  await expect(page.locator("#cleanslideHint")).toHaveText("Turn off cleanslide to use the loaded tissue mask.");
  await expect(page.locator("#statusText")).toContainText(`--cleanslide makes its own tissue mask and ignores ${tissueMask.name}`);
  await expect(page.locator("#tissueMaskInfo")).toBeVisible();
  await page.locator("#runButton").click();
  expect((await downloadText(page, "command")).text).not.toContain("--histo-mask");
  // Removed with --cleanslide off: another mask or --cleanslide is needed.
  await page.locator("#cleanslide").uncheck();
  await page.locator("#clearTissueMask").click();
  await expect(page.locator("#tissueMaskInfo")).toBeHidden();
  await expect(page.locator("#clearTissueMask")).toBeHidden();
  await expect(page.locator("#tissueMaskDrop")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Tissue mask removed: load another, or turn on --cleanslide to make one");
  await expect(page.locator("#exportMessage")).toContainText("Load the tissue mask");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#cleanslide").check();
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("the MRI and the histology have separate shared pickers after the example menu, and no swap", async ({ page }) => {
  await open(page);
  const mriInput = page.locator("#mriDrop input#mriInput");
  const histologyInput = page.locator("#histologyDrop input#histologyInput");
  await expect(mriInput).toHaveAttribute("data-neurodesk-input", "image");
  await expect(histologyInput).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#mriDrop label.nd-file")).toBeVisible();
  await expect(page.locator("#histologyDrop label.nd-file")).toBeVisible();
  await expect(page.locator("#swapButton, nd-image-pair")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /swap/i })).toHaveCount(0);
  const options = await page.locator("select[data-neurodesk-example] option").evaluateAll((nodes) => nodes.map((node) => node.value).filter(Boolean));
  expect(options).toEqual(examples.map((example) => example.id));
  await expect(page.locator("#clearMri")).toBeHidden();
  await expect(page.locator("#clearHistology")).toBeHidden();
  await expect(page.locator("#clearBrainMask")).toBeHidden();
});

test("each image is followed by its mask: example, MRI, brain mask, histology, tissue mask", async ({ page }) => {
  await open(page);
  await expect(page.locator("#optionalInputs, #rgbInput, #sidecarInput")).toHaveCount(0);
  await expect(page.locator("#tissueMaskGroup > label").first()).toContainText("Tissue mask optional, TIFF or PNG");
  await expect(page.locator("#brainMaskGroup > label").first()).toContainText("Brain mask optional, NIfTI");
  // Each mask's info icon shows its tooltip and, sitting outside the drop zone, never opens the file picker.
  for (const [group, text] of [["brainMaskGroup", "Leave empty when Preprocess raw MRI is on;"], ["tissueMaskGroup", "Leave empty when Clean the raw slide is on;"]]) {
    const icon = page.locator(`#${group} .nd-info-icon`);
    expect(await icon.evaluate((node) => Boolean(node.closest(".nd-file")))).toBe(false);
    let chooser = false;
    const onChooser = () => { chooser = true; };
    page.on("filechooser", onChooser);
    await icon.click();
    await expect(icon.locator(".nd-info-tooltip")).toBeVisible();
    await expect(icon.locator(".nd-info-tooltip")).toContainText(text);
    await page.waitForTimeout(200);
    page.off("filechooser", onChooser);
    expect(chooser).toBe(false);
    await page.keyboard.press("Escape");
  }
  await expect(page.locator("#runButton")).toHaveText("Export CLI");
  const ids = ["mriDrop", "brainMaskDrop", "histologyDrop", "tissueMaskDrop"];
  // Document order, starting from the example menu.
  const order = await page.evaluate((ids) => {
    const nodes = [document.querySelector("select[data-neurodesk-example]"), ...ids.map((id) => document.getElementById(id))];
    return nodes.slice(1).map((node, index) => Boolean(nodes[index].compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING));
  }, ids);
  expect(order).toEqual(ids.map(() => true));
  // On screen, top to bottom in the same order.
  const tops = [];
  for (const id of ["exampleControl", ...ids]) tops.push((await page.locator(`#${id}`).boundingBox()).y);
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
  // Brain mask right under the MRI field, tissue mask right under the histology field.
  const next = (id) => page.evaluate((id) => document.getElementById(id).closest(".nd-field").nextElementSibling?.id ?? null, id);
  expect(await next("mriDrop")).toBe("brainMaskGroup");
  expect(await next("brainMaskDrop")).toBe("histologyGroup");
  expect(await next("histologyDrop")).toBe("tissueMaskGroup");
  // The section ends with Clear all, under the last field.
  expect(await next("tissueMaskDrop")).toBe("clearAll");
  expect(await page.evaluate(() => document.getElementById("clearAll").nextElementSibling)).toBe(null);
  // All four drop zones share one typography: the masks match the MRI and histology fields.
  // #mriDrop and #histologyDrop are <nd-file-field> hosts; their visible zone is the inner label.nd-file.
  const typography = await page.evaluate((ids) => ids.map((id) => {
    const root = document.getElementById(id);
    const style = getComputedStyle(root.matches(".nd-file") ? root : root.querySelector(".nd-file"));
    return { fontSize: style.fontSize, fontWeight: style.fontWeight, color: style.color, gap: style.gap, display: style.display };
  }), ids);
  for (const style of typography) expect(style).toEqual(typography[0]);
  // A loaded brain mask can be removed on its own.
  await page.locator("#brainMaskInput").setInputFiles(brainMask);
  await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name);
  await page.locator("#clearBrainMask").click();
  await expect(page.locator("#brainMaskInfo")).toBeHidden();
  await expect(page.locator("#clearBrainMask")).toBeHidden();
  await expect(page.locator("#statusText")).toHaveText("Brain mask removed");
});

test("the brain mask is checked and exported but never drawn: the 3D panel shows the MRI alone", async ({ page }) => {
  await open(page);
  await page.locator("#mriInput").setInputFiles(mri);
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
  await page.waitForTimeout(500);
  const before = await page.locator("#gl1").screenshot();
  await page.locator("#brainMaskInput").setInputFiles(brainMask);
  await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name);
  await expect(page.locator("#statusText")).toHaveText(`${brainMask.name} loaded`);
  await page.waitForTimeout(500);
  const after = await page.locator("#gl1").screenshot();
  expect(after.equals(before)).toBe(true);
  // With no histology overlay the opacity slider waits for one, at full opacity.
  await expect(page.locator('[data-nd-control="overlayOpacityValue"]')).toHaveText("100%");
});

test("files chosen on either field go to the input they belong to", async ({ page }) => {
  await open(page);
  await page.locator("#mriInput").setInputFiles([mri, section]);
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
  await expect(page.locator("#mriInfo")).toContainText("mm");
  await expect(page.locator("#histologyInfo")).toContainText(section.name, { timeout: 60000 });
  await expect(page.locator("#histologyInfo")).toContainText("48×32 · TIFF");
  await page.locator("#histologyInput").setInputFiles(brainMask);
  await expect(page.locator("#mriInfo")).toContainText(brainMask.name, { timeout: 60000 });
  await expect(page.locator("#histologyInfo")).toContainText(section.name);
  await page.locator("#mriInput").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
  await expect(page.locator("#statusText")).toContainText("choose the MRI as a NIfTI file");
  await expect(page.locator("#mriInfo")).toContainText(brainMask.name);
});

test("each field clears on its own and the export waits for it again", async ({ page }) => {
  await open(page);
  await loadInputs(page);
  await mount(page);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#clearHistology").click();
  await expect(page.locator("#histologyInfo")).toBeHidden();
  await expect(page.locator("#clearHistology")).toBeHidden();
  await expect(page.locator("#mriInfo")).toContainText(mri.name);
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#histologyInput").setInputFiles(section);
  await expect(page.locator("#histologyInfo")).toContainText(section.name, { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#clearMri").click();
  await expect(page.locator("#mriInfo")).toBeHidden();
  await expect(page.locator("#sliceIndex")).toBeDisabled();
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("a long file name without spaces wraps in its field and never widens the sidebar", async ({ page }) => {
  test.setTimeout(120000);
  const long = (file, name) => ({ ...file, name });
  const stem = "sub-01_sample-A_stain-HE_desc-clean_BF_with_a_very_long_unbroken_name";
  // Every visible drop zone and Remove button must have the width of the Input mode select, and
  // the sidebar must not scroll sideways.
  const widths = (ids) => page.evaluate((ids) => {
    const width = (node) => node.getBoundingClientRect().width;
    const controls = document.getElementById("controls");
    const scroller = controls.closest(".nd-imaging-controls") || controls;
    return {
      reference: width(document.getElementById("inputMode")),
      controls: { scroll: controls.scrollWidth, client: controls.clientWidth },
      scroller: { scroll: scroller.scrollWidth, client: scroller.clientWidth },
      items: Object.fromEntries(ids.map((id) => [id, width(document.querySelector(id))])),
    };
  }, ids);
  const expectAligned = async (ids) => {
    const measured = await widths(ids);
    expect(measured.controls.scroll).toBeLessThanOrEqual(measured.controls.client);
    expect(measured.scroller.scroll).toBeLessThanOrEqual(measured.scroller.client);
    for (const id of ids) expect(Math.abs(measured.items[id] - measured.reference), `${id} width`).toBeLessThanOrEqual(1);
  };
  await open(page);
  const longGrid = long(grid, `${stem}_transform_grid.npz`);
  await page.locator("#resultInput").setInputFiles(longGrid);
  await expect(page.locator("#resultInfo")).toContainText(longGrid.name, { timeout: 60000 });
  await expect(page.locator("#resultDrop .nd-file")).toContainText(longGrid.name);
  await expect(page.locator("#clearResult")).toBeVisible();
  await expectAligned(["#resultDrop .nd-file", "#clearResult"]);
  await page.locator("#clearResult").click();
  await expect(page.locator("#clearResult")).toBeHidden();
  await page.locator("#mriInput").setInputFiles(long(mri, `${stem}_T1w.nii.gz`));
  await expect(page.locator("#mriInfo")).toContainText(`${stem}_T1w.nii.gz`, { timeout: 60000 });
  await page.locator("#brainMaskInput").setInputFiles(long(brainMask, `${stem}_desc-brain_mask.nii.gz`));
  await expect(page.locator("#brainMaskInfo")).toContainText(`${stem}_desc-brain_mask.nii.gz`);
  await page.locator("#histologyInput").setInputFiles(long(section, `${stem}.tif`));
  await expect(page.locator("#histologyInfo")).toContainText(`${stem}.tif`, { timeout: 60000 });
  await page.locator("#tissueMaskInput").setInputFiles(long(tissueMask, `${stem}_desc-tissue_mask.tif`));
  await expect(page.locator("#tissueMaskInfo")).toContainText(`${stem}_desc-tissue_mask.tif`);
  await expect(page.locator("#mriDrop .nd-file")).toContainText(`${stem}_T1w.nii.gz`);
  await expect(page.locator("#histologyDrop .nd-file")).toContainText(`${stem}.tif`);
  await expectAligned([
    "#mriDrop .nd-file", "#clearMri", "#brainMaskDrop", "#clearBrainMask",
    "#histologyDrop .nd-file", "#clearHistology", "#tissueMaskDrop", "#clearTissueMask",
  ]);
});

test("the Slice slider and the 3D crosshair follow each other on an MRI stored L, A, I", async ({ page }) => {
  test.setTimeout(60000);
  await open(page);
  await page.locator("#mriInput").setInputFiles(laiMri);
  await expect(page.locator("#mriInfo")).toContainText(laiMri.name, { timeout: 60000 });
  await page.locator("#orientation").selectOption("axial");
  const layout = mriViewGeometry(LAI_AFFINE, [24, 28, 20], "axial");
  const depth = layout.size[2];
  const slider = page.locator("#sliceIndex");
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveAttribute("max", String(depth - 1));
  // The slider moves the 2D MRI slice and the 3D crosshair.
  await page.waitForTimeout(500);
  const slice = await canvasPixels(page, "mriSlice");
  const location = (await page.locator("#location").textContent()) ?? "";
  await slider.fill("2");
  await expect(page.locator("#sliceLabel")).toHaveText(`3 of ${depth} · increasing toward ${layout.viewAxes[2]}`);
  await expect(page.locator("#location")).not.toHaveText(location);
  await page.waitForTimeout(300);
  expect(await canvasPixels(page, "mriSlice")).not.toEqual(slice);
  // A click on the axial tile moves the crosshair within the cutting plane: the slice stays.
  await page.locator("#viewer .nd-view-tab", { hasText: "Axial" }).click();
  await page.waitForTimeout(500);
  const box = await page.locator("#gl1").boundingBox();
  const moved = (await page.locator("#location").textContent()) ?? "";
  await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.4);
  await expect(page.locator("#location")).not.toHaveText(moved);
  await page.waitForTimeout(300);
  await expect(slider).toHaveValue("2");
  // On the sagittal tile superior is up, and the axial slices increase toward S: a click higher
  // up lands on a higher slice, and the 2D MRI slice follows.
  await page.locator("#viewer .nd-view-tab", { hasText: "Sagittal" }).click();
  await page.waitForTimeout(500);
  const picked = [];
  for (const fraction of [0.35, 0.65]) {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height * fraction);
    await page.waitForTimeout(300);
    const value = Number(await slider.inputValue());
    picked.push(value);
    await expect(page.locator("#sliceLabel")).toHaveText(`${value + 1} of ${depth} · increasing toward S`);
  }
  expect(layout.viewAxes[2]).toBe("S");
  expect(picked[0]).toBeGreaterThan(picked[1]);
  expect(picked[1]).not.toBe(2);
});

test("the browser-agent operation exports the command and resets any loaded example", async ({ page }) => {
  await serveExampleFixtures(page, examples.slice(0, 1));
  await open(page);
  await selectExample(page, examples[0].id);
  const picker = page.locator("select[data-neurodesk-example]");
  const selectedText = () => picker.evaluate((select) => select.selectedOptions[0]?.textContent ?? "");
  expect(await selectedText()).toBe(examples[0].label);

  const report = await page.evaluate(async ({ files, parameters }) => {
    const toFile = ({ name, bytes }) => new File([new Uint8Array(bytes)], name);
    const automation = globalThis.neurodeskAutomation;
    const transfer = document.querySelector("#neurodesk-input-transfer");
    const adopt = async (role, record) => {
      const data = new DataTransfer();
      data.items.add(toFile(record));
      transfer.files = data.files;
      await automation.dispatch("adopt", { role });
    };
    for (const [role, record] of Object.entries(files)) await adopt(role, record);
    await automation.dispatch("start", { parameters });
    for (let i = 0; i < 600; i++) {
      const snapshot = await automation.dispatch("snapshot");
      if (snapshot.state === "succeeded" || snapshot.state === "failed") return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  }, {
    files: Object.fromEntries(Object.entries({ mri, section, brainMask, tissueMask }).map(([role, file]) => [role, { name: file.name, bytes: [...file.buffer] }])),
    parameters: { orientation: "axial", rotation: -90, flip: "xy", pixelSizeUm: [0.5] },
  });
  expect(report?.state).toBe("succeeded");
  expect(Object.keys(report.report.artifacts).sort()).toEqual(["command"]);
  expect(report.report.provenance.argv).toContain("--orientation");
  expect(report.report.provenance.argv.slice(report.report.provenance.argv.indexOf("--flip"), report.report.provenance.argv.indexOf("--flip") + 2)).toEqual(["--flip", "xy"]);
  expect(Object.hasOwn(report.report.provenance, "sidecar")).toBe(false);
  expect(await selectedText()).toBe("Choose an example…");
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "idle");
});

test("an example chosen while export-command reads its tissue mask waits for automation and does not mix cases", async ({ page }) => {
  await holdMri(page, "tissue");
  await serveExampleFixtures(page, examples.slice(0, 1));
  await open(page);
  const example = examples[0];
  const exampleName = (role) => example.files.find((file) => file.role === role).name;
  const picker = page.locator("select[data-neurodesk-example]");
  const selectedText = () => picker.evaluate((select) => select.selectedOptions[0]?.textContent ?? "");

  // Start export-command without awaiting completion; it pauses while histology-worker reads tissueMask.
  await page.evaluate(({ files, parameters }) => {
    const toFile = ({ name, bytes }) => new File([new Uint8Array(bytes)], name);
    const automation = globalThis.neurodeskAutomation;
    const transfer = document.querySelector("#neurodesk-input-transfer");
    window.__automationDone = (async () => {
      for (const [role, record] of Object.entries(files)) {
        const data = new DataTransfer();
        data.items.add(toFile(record));
        transfer.files = data.files;
        await automation.dispatch("adopt", { role });
      }
      await automation.dispatch("start", { parameters });
      for (let i = 0; i < 600; i++) {
        const snapshot = await automation.dispatch("snapshot");
        if (snapshot.state === "succeeded" || snapshot.state === "failed") return snapshot;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return null;
    })();
  }, {
    files: Object.fromEntries(Object.entries({ mri, section, brainMask, tissueMask }).map(([role, file]) => [role, { name: file.name, bytes: [...file.buffer] }])),
    parameters: { orientation: "axial", rotation: -90, flip: "xy", pixelSizeUm: [0.5], cleanslide: false },
  });

  await page.waitForFunction(() => window.mriHeld === true);

  // Pick an example while automation's tissue mask is still held. On an unqueued export-command,
  // the example finishes loading here before the mask is released and gets overwritten afterwards.
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "loading");
  await page.waitForFunction(
    () => document.querySelector("[data-neurodesk-examples]")?.dataset.exampleState === "ready",
    null,
    { timeout: 2500 },
  ).catch(() => {});
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "loading");
  await page.evaluate(() => window.releaseMri());

  const report = await page.evaluate(() => window.__automationDone);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-id", example.id, { timeout: 30000 });

  // Automation returned the command for its own files and settings.
  expect(report?.state).toBe("succeeded");
  const argv = report.report.provenance.argv;
  expect(argv).toContain(mri.name);
  expect(argv).toContain(section.name);
  expect(argv).toContain(brainMask.name);
  expect(argv).toContain(tissueMask.name);
  expect(argv.slice(argv.indexOf("--rotation"), argv.indexOf("--rotation") + 2)).toEqual(["--rotation", "-90"]);
  expect(argv).not.toContain("--cleanslide");

  // The example loaded completely afterwards, with its own menu label, files, rotation and cleanslide.
  expect(await selectedText()).toBe(example.label);
  await expect(picker).toHaveValue("");
  await expect(page.locator("#mriInfo")).toContainText(exampleName("mri"));
  await expect(page.locator("#brainMaskInfo")).toContainText(exampleName("brain-mask"));
  await expect(page.locator("#histologyInfo")).toContainText(exampleName("section"));
  await expect(page.locator("#tissueMaskInfo")).toBeHidden();
  await expect(page.locator("#orientation")).toHaveValue("coronal");
  await expect(page.locator("#rotation")).toHaveValue("0");
  await expect(page.locator("#flip")).toHaveValue("x");
  await expect(page.locator("#cleanslide")).toBeChecked();
});

// Small stand-ins for one example's files, at its URLs: an MRI and a brain mask on one grid, and
// a slide. The page verifies every download against the SHA-256 and
// size examples.json pins, which the built bundle carries, so the bundle is served with the
// stand-ins' checksums in their place. Nothing else in the page changes. Each example's stand-ins
// differ, since the page's verified-download cache is keyed by checksum.
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const FIXTURE_DIMS = [12, 14, 10];
function exampleFixtures(example) {
  const threshold = Number(example.automation.parameters.backgroundThreshold);
  const bytesFor = {
    mri: () => syntheticNifti({ dims: FIXTURE_DIMS, spacing: [1, 1, 1], value: (i) => (i * 13 + threshold) % 101 }),
    "brain-mask": () => syntheticNifti({ dims: FIXTURE_DIMS, spacing: [1, 1, 1], value: (i) => ((i + threshold) % 3 ? 1 : 0) }),
    section: () => slide("section.tif", 40, 30, threshold).buffer,
  };
  return example.files.map((file) => ({ ...file, buffer: bytesFor[file.role]() }));
}

async function serveExampleFixtures(page, list = examples) {
  const files = list.flatMap(exampleFixtures);
  let patched = 0;
  await page.route(/\/assets\/index-[^/]+\.js$/, async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    for (const file of files) {
      const shaPat = `sha256:"${file.sha256}",bytes:${file.bytes}`;
      const bytesPat = `bytes:${file.bytes},sha256:"${file.sha256}"`;
      if (body.includes(shaPat)) {
        body = body.replace(shaPat, `sha256:"${sha256(file.buffer)}",bytes:${file.buffer.length}`);
        patched++;
      } else if (body.includes(bytesPat)) {
        body = body.replace(bytesPat, `bytes:${file.buffer.length},sha256:"${sha256(file.buffer)}"`);
        patched++;
      }
    }
    await route.fulfill({ response, body });
  });
  for (const file of files) {
    await page.route(file.url, (route) => route.fulfill({ status: 200, body: file.buffer, headers: { "content-type": "application/octet-stream", "access-control-allow-origin": "*" } }));
  }
  return { files, patched: () => patched };
}

async function pickExample(page, id) {
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await selectExample(page, id);
}

test.describe("examples", () => {
  // The example service worker answers repeat downloads itself, past page.route.
  test.use({ serviceWorkers: "block" });

  for (const example of examples) {
    test(`example ${example.id} loads the whole case and its settings, ready for --cleanslide`, async ({ page }) => {
      const served = await serveExampleFixtures(page);
      await open(page);
      expect(served.patched()).toBe(examples.flatMap((item) => item.files).length);
      const examplePicker = page.locator("select[data-neurodesk-example]");
      await expect(examplePicker.locator("option:checked")).toHaveText("Choose an example…");
      await pickExample(page, example.id);
      await expect(examplePicker.locator("option:checked")).toHaveText(example.label);
      await expect(examplePicker).toHaveValue("");
      const name = (role) => example.files.find((file) => file.role === role).name;
      const threshold = example.automation.parameters.backgroundThreshold;
      await expect(page.locator("#mriInfo")).toContainText(`${name("mri")} · ${FIXTURE_DIMS.join("×")}`);
      await expect(page.locator("#brainMaskInfo")).toContainText(name("brain-mask"));
      await expect(page.locator("#clearBrainMask")).toBeVisible();
      await expect(page.locator("#histologyInfo")).toContainText(`${name("section")} · 40×30 · TIFF`);
      // The example fills the mounting, the pixel size (used as it is) and the threshold; nothing
      // about a BIDS sidecar is shown.
      await expect(page.locator("#sidecarInfo, #sidecarInput, #optionalInputs")).toHaveCount(0);
      await expect(page.locator("#orientation")).toHaveValue("coronal");
      await expect(page.locator("#rotation")).toHaveValue("0");
      await expect(page.locator("#flip")).toHaveValue("x");
      await expect(page.locator("#mirroredValue")).toHaveText("Yes");
      await expect(page.locator("#pixelSize")).toHaveValue(String(example.automation.parameters.pixelSizeUm[0]));
      await expect(page.locator("#pixelSource")).toHaveText("From the example.");
      await expect(page.locator("#pixelConfirm")).toHaveCount(0);
      // A raw slide without a tissue mask: cleanslide is on and the example's RANSAC size is 3.
      await expect(page.locator("#cleanslide")).toBeChecked();
      await expect(page.locator("#threshold")).toHaveValue(threshold);
      await expect(page.locator("#ransacSampleSize")).toHaveValue("3");
      await expect(page.locator("#tissueMaskDrop")).toBeVisible();
      await expect(page.locator("#clearTissueMask")).toBeHidden();
      await expect(page.locator("#cleanslideHint")).toHaveText("cleanslide will make the tissue mask if none is loaded.");
      // The raw slide is shown first; the cleaned views stay one choice away.
      await expect(page.locator("#cleanViewField")).toBeVisible();
      await expect(page.locator("#cleanView")).toHaveValue("raw");
      await expect(page.locator("#histologyPanelTitle")).toHaveText("Histology as mounted");
      // Ready with no further click: Run in browser and the export are both enabled.
      await expect(page.locator("#exportMessage")).toBeHidden();
      await expect(page.locator("#browserRunMessage")).toBeHidden();
      await expect(page.locator("#browserRunButton")).toBeEnabled();
      await expect(page.locator("#runButton")).toBeEnabled();
      await page.locator("#runButton").click();
      const command = await downloadText(page, "command");
      expect(command.text).toContain([
        "histo2mri register \\",
        `  --histo ${name("section")} \\`,
        `  --mri ${name("mri")} \\`,
        `  --mri-mask ${name("brain-mask")} \\`,
        `  -o out/${name("section").replace(/\.tif$/, "")} \\`,
        "  --orientation coronal \\",
        `  --histo-pixel-size ${example.automation.parameters.pixelSizeUm[0]} \\`,
        "  --rotation 0 \\",
        "  --flip x \\",
        "  --cleanslide \\",
        `  --cleanslide-background-threshold ${threshold} \\`,
        "  --profile default \\",
        "  --ransac-sample-size 3",
      ].join("\n"));
      await expect(page.locator('#resultList .nd-volume-toggle[data-stage="sidecar"]')).toHaveCount(0);
    });
  }

  test("switching examples, or loading one over a case of your own, carries nothing over", async ({ page }) => {
    test.setTimeout(120000);
    expect(examples.length).toBeGreaterThanOrEqual(2);
    const [first, second] = examples;
    await serveExampleFixtures(page);
    await open(page);
    // A case of your own with everything an example does not have: a tissue mask, a result grid,
    // a profile and a typed threshold.
    await loadInputs(page);
    await mount(page);
    await page.locator("#resultInput").setInputFiles(grid);
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    await page.locator("#cleanslide").check();
    await page.locator("#cleanView").selectOption("grey");
    await page.locator("#threshold").fill("201");
    await page.locator("#advancedSettings > summary").click();
    await page.locator("#profile").selectOption("he-cblock");
    await page.locator("#ransacSampleSize").fill("4");
    await page.locator("#cleanslide").uncheck();
    await page.locator("#runButton").click();
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="command"]')).toHaveCount(1);

    await pickExample(page, first.id);
    const check = async (example) => {
      const name = (role) => example.files.find((file) => file.role === role).name;
      await expect(page.locator("#mriInfo")).toContainText(name("mri"));
      await expect(page.locator("#brainMaskInfo")).toContainText(name("brain-mask"));
      await expect(page.locator("#histologyInfo")).toContainText(name("section"));
      await expect(page.locator("#threshold")).toHaveValue(example.automation.parameters.backgroundThreshold);
      await expect(page.locator("#profile")).toHaveValue("default");
      await expect(page.locator("#ransacSampleSize")).toHaveValue("3");
      await expect(page.locator("#rotation")).toHaveValue("0");
      await expect(page.locator("#flip")).toHaveValue("x");
      await expect(page.locator("#pixelSize")).toHaveValue(String(example.automation.parameters.pixelSizeUm[0]));
      await expect(page.locator("#cleanslide")).toBeChecked();
      await expect(page.locator("#cleanView")).toHaveValue("raw");
      await expect(page.locator("#browserRunButton")).toBeEnabled();
      // No result, no export and no tissue mask from before.
      await expect(page.locator("#resultInfo")).toBeHidden();
      await expect(page.locator("#resultControls")).toBeHidden();
      await expect(page.locator("#mriPanelTitle")).toHaveText("MRI coronal slice");
      await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
      await expect(page.locator("#clearTissueMask")).toBeHidden();
      await page.locator("#cleanslide").uncheck();
      await expect(page.locator("#tissueMaskInfo")).toBeHidden();
      await expect(page.locator("#exportMessage")).toContainText("Load the tissue mask");
      await page.locator("#cleanslide").check();
    };
    await check(first);
    // A changed mounting and threshold do not survive the next example either.
    await page.locator("#rotation").fill("45");
    await page.locator("#flip").selectOption("y");
    await page.locator("#threshold").fill("199");
    await pickExample(page, second.id);
    await check(second);
    await pickExample(page, first.id);
    await check(first);
    const examplePicker = page.locator("select[data-neurodesk-example]");
    await expect(examplePicker.locator("option:checked")).toHaveText(first.label);
    // Choosing the same example again still reloads it, and replacing files restores the prompt.
    await page.locator("#rotation").fill("15");
    await pickExample(page, first.id);
    await expect(page.locator("#rotation")).toHaveValue("0");
    await expect(examplePicker.locator("option:checked")).toHaveText(first.label);
    await page.locator("#clearMri").click();
    await expect(examplePicker.locator("option:checked")).toHaveText("Choose an example…");
  });

  test("a failed example download can be retried", async ({ page }) => {
    const example = examples[0];
    await serveExampleFixtures(page);
    // A 404 is permanent, so the shared downloader does not retry it on its own.
    let failing = true;
    let failures = 0;
    await page.route(example.files[0].url, (route) => {
      if (!failing) return route.fallback();
      failures++;
      return route.fulfill({ status: 404, body: "", headers: { "access-control-allow-origin": "*" } });
    });
    await open(page);
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 60000 });
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    expect(failures).toBeGreaterThan(0);
    failing = false;
    await pickExample(page, example.id);
    await expect(page.locator("#mriInfo")).toContainText(FIXTURE_DIMS.join("×"));
  });

  test("a failed download keeps the case already loaded", async ({ page }) => {
    const [first, second] = examples;
    await serveExampleFixtures(page);
    await page.route(second.files[2].url, (route) => route.fulfill({ status: 404, body: "", headers: { "access-control-allow-origin": "*" } }));
    await open(page);
    await pickExample(page, first.id);
    await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(second.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 60000 });
    await expect(page.locator("#mriInfo")).toContainText(first.files[0].name);
    await expect(page.locator("#histologyInfo")).toContainText(first.files[2].name);
  });

  for (const stage of ["read", "drawn"]) test(`a slide chosen while an example's MRI is ${stage} is loaded without the rest of the example`, async ({ page }) => {
    await serveExampleFixtures(page);
    await holdMri(page, stage);
    await open(page);
    await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(examples[0].id);
    await page.waitForFunction(() => window.mriHeld);
    await page.locator("#histologyInput").setInputFiles(section);
    await page.evaluate(() => window.releaseMri());
    await expect(page.locator("#histologyInfo")).toContainText(section.name, { timeout: 30000 });
    await expect(page.locator("#mriInfo")).toBeHidden();
    await expect(page.locator("#brainMaskInfo")).toBeHidden();
    await expect(page.locator("#orientation")).toHaveValue("");
    // There is no MRI to cut either.
    await page.locator("#orientation").selectOption("coronal");
    await expect(page.locator("#sliceIndex")).toBeDisabled();
  });

  test("cancelling an example download permits a retry", async ({ page }) => {
    const example = examples[0];
    await serveExampleFixtures(page);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(example.files[0].url, async (route) => {
      await held;
      await route.fallback().catch(() => {});
    });
    await open(page);
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
    release();
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
    await expect(page.locator("#mriInfo")).toBeHidden();
    await expect(picker).toBeEnabled();
    await page.unroute(example.files[0].url);
    await serveExampleFixtures(page);
    await pickExample(page, example.id);
  });
});

test.describe("registration result", () => {
  async function downloadBytes(page, stage) {
    const download = page.waitForEvent("download");
    await page.locator(`#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-download-btn`).click();
    const file = await download;
    return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
  }

  test("a version-5 grid shows the registered sheet, the 3D overlay and its download, then goes", async ({ page }) => {
    test.setTimeout(120000);
    await open(page);
    await expect(page.locator("#resultSection")).not.toHaveAttribute("open", "");
    await expect(page.locator("#resultControls")).toBeHidden();
    const input = page.locator("#resultDrop input#resultInput");
    await expect(input).toHaveAttribute("data-neurodesk-input", "metadata");
    expect(await input.getAttribute("accept")).toBeNull();
    // The sheet alone: the 2D view works, and the 3D overlay waits for the run's MRI.
    await input.setInputFiles(grid);
    await expect(page.locator("#resultInfo")).toContainText(`${grid.name} · v5 · coronal`, { timeout: 60000 });
    await expect(page.locator("#resultSection")).toHaveAttribute("open", "");
    await expect(page.locator("#resultMessage")).toHaveText("Load the run's MRI (sub-01_T1w.nii.gz) to see it in 3D.");
    await expect(page.locator("#emptyState")).toBeHidden();
    // The sheet at MRI resolution downloads from the grid alone.
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="mri-on-sheet"]')).toContainText("MRI on registered sheet (MRI resolution) · sub-01_sample-A_stain-HE_mri_on_sheet.tif");
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="histo-on-sheet"]')).toContainText("Histology on registered sheet (MRI resolution) · sub-01_sample-A_stain-HE_histo_on_sheet.tif");
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="mri-on-sheet-nifti"]')).toHaveCount(0);
    const loadedGrid = readTransformGrid(await readNpz(grid.buffer));
    const mriTiff = await downloadBytes(page, "mri-on-sheet");
    expect(mriTiff.name).toBe("sub-01_sample-A_stain-HE_mri_on_sheet.tif");
    const mriRead = await readTiffStack(new Uint8Array(mriTiff.bytes).buffer);
    expect([mriRead.width, mriRead.height, mriRead.dtype]).toEqual([loadedGrid.width, loadedGrid.height, "uint8"]);
    expect(mriRead.data).toBeInstanceOf(Uint8Array);
    expect(mriRead.data).toEqual(mriGrey(loadedGrid).map((value, i) => loadedGrid.valid[i] ? value : 0));
    expect(mriRead.metadata.pixelSize.x).toBeCloseTo(1000 * loadedGrid.mriSpacing[0], 3);
    expect(mriRead.metadata.pixelSize.y).toBeCloseTo(1000 * loadedGrid.mriSpacing[1], 3);
    const histoTiff = await downloadBytes(page, "histo-on-sheet");
    expect(histoTiff.name).toBe("sub-01_sample-A_stain-HE_histo_on_sheet.tif");
    const histoRead = await readTiffStack(new Uint8Array(histoTiff.bytes).buffer);
    expect(histoRead.dtype).toBe("uint8");
    expect(histoRead.data).toBeInstanceOf(Uint8Array);
    expect(histoRead.data).toEqual(greyColours(loadedGrid).filter((_, i) => i % 3 === 0));
    // The sheet view opens on the checkerboard; the histology weight only belongs to blend.
    await expect(page.locator("#sheetMode")).toHaveValue("checkerboard");
    await expect(page.locator("#mriPanelTitle")).toHaveText("Registered sheet · Checkerboard");
    await expect(page.locator("#histologyPanelTitle")).toHaveText("Histology on the sheet");
    await expect(page.locator("#sheetWeight")).toBeHidden();
    // The right panel already shows the histology on the sheet, so the left one offers the rest.
    await expect(page.locator("#sheetMode option")).toHaveText(["Checkerboard", "Blend", "MRI"]);
    await expect(page.locator("#overlayMode")).toHaveCount(0);
    // There is no 3D overlay style: the overlay is always solid. The tile size sits right under
    // Sheet view and is enabled with the checkerboard view only.
    await expect(page.locator("#overlayStyle")).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelector("#sheetMode").closest(".nd-field").nextElementSibling?.id)).toBe("checkerTileField");
    for (const [mode, label] of [["blend", "Blend"], ["mri", "MRI"], ["checkerboard", "Checkerboard"]]) {
      await page.locator("#sheetMode").selectOption(mode);
      await expect(page.locator("#mriPanelTitle")).toHaveText(`Registered sheet · ${label}`);
      await expect(page.locator("#sheetWeight")).toBeVisible({ visible: mode === "blend" });
      await expect(page.locator("#checkerTile")).toBeVisible();
      if (mode === "checkerboard") await expect(page.locator("#checkerTile")).toBeEnabled();
      else await expect(page.locator("#checkerTile")).toBeDisabled();
    }
    // The 2D checkerboard uses the tile size (24 px by default, one tile over the whole 24 × 20
    // synthetic sheet) and follows the slider down to 4 px tiles, which split it.
    await expect(page.locator("#sheetMode")).toHaveValue("checkerboard");
    await expect(page.locator("#checkerTileValue")).toHaveText("24 px");
    await page.waitForTimeout(200);
    const coarseBoard = await page.locator("#mriSlice").screenshot();
    await page.locator("#checkerTile").fill("4");
    await expect(page.locator("#checkerTileValue")).toHaveText("4 px");
    await page.waitForTimeout(200);
    expect((await page.locator("#mriSlice").screenshot()).equals(coarseBoard)).toBe(false);
    await page.locator("#checkerTile").fill("24");
    // Every sheet view is masked to valid_surf: the MRI view is black off the tissue, and blend at
    // weight 0 is that same masked MRI, pixel for pixel.
    await page.locator("#sheetMode").selectOption("mri");
    await page.waitForTimeout(200);
    const mriOnly = await canvasPixels(page, "mriSlice");
    await page.locator("#sheetMode").selectOption("blend");
    await page.locator("#sheetWeight").fill("0");
    await page.waitForTimeout(200);
    const blendZero = await canvasPixels(page, "mriSlice");
    expect(blendZero).toEqual(mriOnly);
    let black = 0;
    let lit = 0;
    for (let i = 0; i < mriOnly.length; i += 4) {
      if (mriOnly[i + 3] !== 255) continue;
      if ([0, 1, 2].every((k) => mriOnly[i + k] === 0)) black++;
      else lit++;
    }
    expect(black).toBeGreaterThan(0);
    expect(lit).toBeGreaterThan(0);
    await page.locator("#sheetWeight").fill("0.8");
    await expect(page.locator("#sheetWeightValue")).toHaveText("80%");
    await expect(page.locator('#overlayColour option[value="stain"]')).toBeDisabled();
    // Inverted greyscale is a Colour option, not a separate checkbox; it redraws the sheet.
    await expect(page.locator("#invertHistology")).toHaveCount(0);
    await expect(page.locator("#overlayColour option")).toHaveText(["Greyscale", "Inverted greyscale", "Stain colour"]);
    expect(await page.locator("#overlayColour option").evaluateAll((options) => options.map((o) => o.value))).toEqual(["grey", "grey-inverted", "stain"]);
    await expect(page.locator("#overlayColour")).toHaveValue("grey");
    const greySheet = await canvasPixels(page, "histologyPreview");
    await page.locator("#overlayColour").selectOption("grey-inverted");
    await page.waitForTimeout(200);
    const invertedSheet = await canvasPixels(page, "histologyPreview");
    expect(invertedSheet).not.toEqual(greySheet);
    await page.locator("#overlayColour").selectOption("grey");
    await page.waitForTimeout(200);
    expect(await canvasPixels(page, "histologyPreview")).toEqual(greySheet);
    await page.locator("#panelView").selectOption("mounting");
    await expect(page.locator("#mriPanelTitle")).toHaveText("MRI slice");
    await page.locator("#panelView").selectOption("sheet");
    await expect(page.locator("#mriPanelTitle")).toHaveText("Registered sheet · Blend");
    // The run's MRI: the overlay is written on its grid and listed under Output.
    await page.locator("#mriInput").setInputFiles(runMri);
    await expect(page.locator("#mriInfo")).toContainText(runMri.name, { timeout: 60000 });
    const row = page.locator('#resultList .nd-volume-toggle[data-stage="overlay"]');
    await expect(row).toContainText("Histology in MRI space", { timeout: 60000 });
    await expect(page.locator("#resultMessage")).toBeHidden();
    await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
    // The toolbar's opacity now drives the histology overlay, shown at full opacity.
    await expect(page.locator('[data-nd-control="overlayOpacityValue"]')).toHaveText("100%");
    const sheet = await downloadBytes(page, "overlay");
    expect(sheet.name).toBe("sub-01_sample-A_stain-HE_histology_in_MRI_volume_grey.nii.gz");
    const sheetNii = gunzipSync(sheet.bytes);
    // RGBA32 on the MRI's whole grid, with the MRI's own geometry header.
    const mriHeader = gunzipSync(runMri.buffer).subarray(0, 352);
    expect(sheetNii.readInt16LE(70)).toBe(2304);
    expect([0, 1, 2].map((i) => sheetNii.readInt16LE(42 + 2 * i))).toEqual([24, 28, 20]);
    expect(sheetNii.subarray(252, 344).equals(mriHeader.subarray(252, 344))).toBe(true);
    expect(sheetNii.length).toBe(352 + 4 * 24 * 28 * 20);
    // No MRI-space copy of the MRI on the sheet, with the MRI loaded either.
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="mri-on-sheet-nifti"]')).toHaveCount(0);
    // The overlay is always shown: its row has no show/hide checkbox and no View button, only
    // Download, and NiiVue keeps it at the toolbar's opacity.
    await expect(row.locator(".nd-result-visibility")).toHaveCount(0);
    await expect(row.locator('input[type="checkbox"]')).toHaveCount(0);
    await expect(row.locator(".nd-view-btn")).toBeHidden();
    await expect(page.locator("#resultList .nd-view-btn:visible")).toHaveCount(0);
    await expect(row.locator(".nd-download-btn")).toHaveCount(1);
    await page.waitForTimeout(500);
    const shown = await page.locator("#gl1").screenshot();
    // The opacity slider is the only way to fade it: at 0% the 3D panel changes, back at 100% the
    // overlay is drawn again.
    const opacity = page.locator('[data-nd-control="overlayOpacity"]');
    await opacity.fill("0");
    await expect(page.locator('[data-nd-control="overlayOpacityValue"]')).toHaveText("0%");
    await page.waitForTimeout(500);
    const faded = await page.locator("#gl1").screenshot();
    expect(shown.equals(faded)).toBe(false);
    await opacity.fill("1");
    await expect(page.locator('[data-nd-control="overlayOpacityValue"]')).toHaveText("100%");
    await page.waitForTimeout(500);
    expect((await page.locator("#gl1").screenshot()).equals(shown)).toBe(true);
    // The Slice slider stays live on the registered sheet: it steps the 3D panel through the run's
    // coronal cutting axis, opened on the sheet's centre slice, and names the slices it spans.
    const span = await gridSpan();
    const depth = runLayout.size[2];
    const slider = page.locator("#sliceIndex");
    await expect(page.locator("#panelView")).toHaveValue("sheet");
    await expect(slider).toBeEnabled();
    await expect(slider).toHaveAttribute("max", String(depth - 1));
    await expect(slider).toHaveValue(String(Math.round(span.centre)));
    await expect(page.locator("#sliceLabel")).toHaveText(`${Math.round(span.centre) + 1} of ${depth} · sheet ${span.min + 1}–${span.max + 1} · toward ${runLayout.viewAxes[2]}`);
    await page.waitForTimeout(500);
    const sheetBeforeSlice = await canvasPixels(page, "mriSlice");
    const histologyBeforeSlice = await canvasPixels(page, "histologyPreview");
    const volumeBeforeSlice = await page.locator("#gl1").screenshot();
    const locationBeforeSlice = await page.locator("#location").textContent();
    const nextSlice = Math.round(span.centre) > 3 ? 2 : depth - 3;
    await slider.fill(String(nextSlice));
    await expect(page.locator("#sliceLabel")).toHaveText(`${nextSlice + 1} of ${depth} · sheet ${span.min + 1}–${span.max + 1} · toward ${runLayout.viewAxes[2]}`);
    await expect(page.locator("#location")).not.toHaveText(locationBeforeSlice ?? "");
    await page.waitForTimeout(500);
    expect((await page.locator("#gl1").screenshot()).equals(volumeBeforeSlice)).toBe(false);
    // The 2D registered sheet does not move with the slider.
    expect(await canvasPixels(page, "mriSlice")).toEqual(sheetBeforeSlice);
    expect(await canvasPixels(page, "histologyPreview")).toEqual(histologyBeforeSlice);
    // Back to the sheet's centre slice with the slider.
    await slider.fill(String(Math.round(span.centre)));
    await expect(slider).toHaveValue(String(Math.round(span.centre)));
    // A crosshair moved in the 3D panel moves the slider: on the axial tile the cutting (A-P)
    // axis runs up the screen, so clicks above and below the centre land on different slices.
    await page.locator("#viewer .nd-view-tab", { hasText: "Axial" }).click();
    await page.waitForTimeout(500);
    const box = await page.locator("#gl1").boundingBox();
    const clickedSlices = [];
    for (const fraction of [0.35, 0.65]) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height * fraction);
      await page.waitForTimeout(300);
      const value = Number(await slider.inputValue());
      clickedSlices.push(value);
      await expect(page.locator("#sliceLabel")).toHaveText(new RegExp(`^${value + 1} of ${depth} · sheet `));
    }
    expect(clickedSlices[0]).not.toBe(clickedSlices[1]);
    expect(await canvasPixels(page, "mriSlice")).toEqual(sheetBeforeSlice);
    await page.locator("#viewer .nd-view-tab", { hasText: "Multiplanar" }).click();
    await page.waitForTimeout(300);
    // The view tabs: Multiplanar is a 2 × 2 grid whose fourth tile is the 3D render; 3D fills the panel.
    const tabs = page.locator("#viewer .nd-view-tab");
    await expect(tabs).toHaveText(["Multiplanar", "Axial", "Coronal", "Sagittal", "3D"]);
    await expect(tabs.filter({ hasText: "Multiplanar" })).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(500);
    const multiplanar = await screenshotPixels(page, await page.locator("#gl1").screenshot());
    expect(drawnShare(multiplanar, [0.5, 0.5, 1, 1])).toBeGreaterThan(0.05);
    await page.locator("#viewer .nd-view-tab", { hasText: "Axial" }).click();
    await page.waitForTimeout(500);
    const axialPng = await page.locator("#gl1").screenshot();
    const axial = await screenshotPixels(page, axialPng);
    await page.locator("#viewer .nd-view-tab", { hasText: "3D" }).click();
    await expect(tabs.filter({ hasText: "3D" })).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(500);
    const render = await page.locator("#gl1").screenshot();
    expect(drawnShare(await screenshotPixels(page, render), [0, 0, 1, 1])).toBeGreaterThan(0.05);
    expect(drawnShare(axial, [0, 0, 1, 1])).toBeGreaterThan(0.05);
    expect(render.equals(axialPng)).toBe(false);
    await page.locator("#viewer .nd-view-tab", { hasText: "Multiplanar" }).click();
    await page.waitForTimeout(500);
    expect(drawnShare(await screenshotPixels(page, await page.locator("#gl1").screenshot()), [0.5, 0.5, 1, 1])).toBeGreaterThan(0.05);
    // The 3D overlay is always solid: the checkerboard sheet view and its tile size only change
    // the 2D sheet, never the overlay file.
    await page.locator("#sheetMode").selectOption("checkerboard");
    await expect(page.locator("#checkerTile")).toBeEnabled();
    const sheetBefore = await canvasPixels(page, "mriSlice");
    await page.locator("#checkerTile").fill("4");
    await expect(page.locator("#checkerTileValue")).toHaveText("4 px");
    await page.waitForTimeout(500);
    expect(await canvasPixels(page, "mriSlice")).not.toEqual(sheetBefore);
    await expect(row).toContainText("histology_in_MRI_volume_grey.nii.gz");
    await expect(row).not.toContainText("Checker");
    const still = await downloadBytes(page, "overlay");
    expect(still.name).toBe("sub-01_sample-A_stain-HE_histology_in_MRI_volume_grey.nii.gz");
    expect(still.bytes.equals(sheet.bytes)).toBe(true);
    await page.locator("#checkerTile").fill("24");
    await page.locator("#sheetMode").selectOption("blend");
    await expect(page.locator("#checkerTile")).toBeDisabled();
    // MRI opacity fades the MRI in the 3D panel and leaves the overlay file and the 2D panels alone.
    await expect(page.locator("#mriOpacityValue")).toHaveText("100%");
    await page.waitForTimeout(500);
    const solidMri = await page.locator("#gl1").screenshot();
    const sheetPanel = await canvasPixels(page, "mriSlice");
    await page.locator("#mriOpacity").fill("0.25");
    await expect(page.locator("#mriOpacityValue")).toHaveText("25%");
    await page.waitForTimeout(500);
    expect((await page.locator("#gl1").screenshot()).equals(solidMri)).toBe(false);
    expect(await canvasPixels(page, "mriSlice")).toEqual(sheetPanel);
    expect(await page.evaluate(() => document.querySelector("#resultList").textContent)).toContain("histology_in_MRI_volume_grey.nii.gz");
    await page.locator("#overlayColour").selectOption("grey-inverted");
    await expect(row).toContainText("histology_in_MRI_volume_grey_inverted.nii.gz", { timeout: 60000 });
    const inverted = await downloadBytes(page, "overlay");
    expect(inverted.name).toBe("sub-01_sample-A_stain-HE_histology_in_MRI_volume_grey_inverted.nii.gz");
    const invertedNii = gunzipSync(inverted.bytes);
    expect(invertedNii.length).toBe(sheetNii.length);
    expect(invertedNii.subarray(352).equals(sheetNii.subarray(352))).toBe(false);
    await page.locator("#overlayColour").selectOption("grey");
    await expect(row).not.toContainText("_grey_inverted", { timeout: 60000 });
    await expect(row).toContainText("histology_in_MRI_volume_grey.nii.gz", { timeout: 60000 });
    await page.locator("#overlayColour").selectOption("grey-inverted");
    await expect(row).toContainText("histology_in_MRI_volume_grey_inverted.nii.gz", { timeout: 60000 });
    // Remove: the grid, its controls, the overlay row and the sheet view all go.
    await page.locator("#clearResult").click();
    await expect(page.locator("#resultInfo")).toBeHidden();
    await expect(page.locator("#resultControls")).toBeHidden();
    await expect(row).toHaveCount(0);
    await expect(page.locator("#mriOpacity")).toHaveValue("1");
    await expect(page.locator("#mriOpacityValue")).toHaveText("100%");
    await expect(page.locator("#mriPanelTitle")).toHaveText("MRI slice");
    await expect(page.locator("#statusText")).toHaveText("Result removed");
    await expect(page.locator("#mriInfo")).toContainText(runMri.name);
    await expect(page.locator("#overlayColour")).toHaveValue("grey");
    // The sheet view was left on blend; removing the result puts it back on the checkerboard.
    await expect(page.locator("#sheetMode")).toHaveValue("checkerboard");
    await expect(page.locator("#sheetWeight")).toBeHidden();
  });

  test("a grid defaults to stain colour when its colour histology slide is loaded, and to greyscale without one", async ({ page }) => {
    test.setTimeout(120000);
    await open(page);
    // Without a colour slide: greyscale, and stain colour is unavailable.
    await page.locator("#resultInput").setInputFiles(grid);
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    await expect(page.locator("#overlayColour")).toHaveValue("grey");
    await expect(page.locator('#overlayColour option[value="stain"]')).toBeDisabled();
    // The run's colour slide loaded afterwards as the histology section switches it to stain colour.
    await page.locator("#histologyInput").setInputFiles(colourSlide);
    await expect(page.locator("#colourHint")).toContainText(`Stain from ${colourSlide.name}`, { timeout: 60000 });
    await expect(page.locator("#overlayColour")).toHaveValue("stain");
    // A greyscale chosen by hand is kept while the result stays.
    await page.locator("#overlayColour").selectOption("grey-inverted");
    await page.locator("#histologyInput").setInputFiles(colourSlide);
    await expect(page.locator("#colourHint")).toContainText(`Stain from ${colourSlide.name}`, { timeout: 60000 });
    await page.waitForTimeout(300);
    await expect(page.locator("#overlayColour")).toHaveValue("grey-inverted");
    // A grid loaded with the colour slide already there starts in stain colour.
    await page.locator("#clearResult").click();
    await expect(page.locator("#overlayColour")).toHaveValue("grey");
    await page.locator("#resultInput").setInputFiles(grid);
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    await expect(page.locator("#overlayColour")).toHaveValue("stain", { timeout: 60000 });
    await expect(page.locator('#overlayColour option[value="stain"]')).toBeEnabled();
  });

  test("a version-4 grid and a different MRI are refused with a reason", async ({ page }) => {
    await open(page);
    await page.locator("#resultInput").setInputFiles(oldGrid);
    await expect(page.locator("#statusText")).toContainText("version 4; the viewer reads version 5", { timeout: 60000 });
    await expect(page.locator("#resultInfo")).toBeHidden();
    await page.locator("#mriInput").setInputFiles(mri);
    await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
    await page.locator("#resultInput").setInputFiles(grid);
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    await expect(page.locator("#resultMessage")).toHaveText("This is not the run's MRI, so the 3D overlay is off. See the log.");
    await expect(page.locator("#statusText")).toContainText("This MRI is not the run's MRI");
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="overlay"]')).toHaveCount(0);
    // The 2D sheet still works without a matching MRI.
    await expect(page.locator("#mriPanelTitle")).toHaveText("Registered sheet · Checkerboard");
  });

  test("a grid chosen with the MRI on the MRI field goes to the result", async ({ page }) => {
    test.setTimeout(120000);
    await open(page);
    await page.locator("#mriInput").setInputFiles([grid, runMri]);
    await expect(page.locator("#mriInfo")).toContainText(runMri.name, { timeout: 60000 });
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    const row = page.locator('#resultList .nd-volume-toggle[data-stage="overlay"]');
    // A result opens on the checkerboard sheet view at the default 24 px tile, slider enabled.
    await expect(page.locator("#sheetMode")).toHaveValue("checkerboard");
    await expect(page.locator("#checkerTile")).toBeEnabled();
    await expect(page.locator("#checkerTileValue")).toHaveText("24 px");
    // The 3D overlay is solid even though one 24 px tile of the checkerboard view covers the whole
    // 20 × 24 synthetic sheet as an MRI tile: the histology is still written in full.
    await expect(row).toContainText("Histology in MRI space", { timeout: 60000 });
    await expect(row).toContainText("histology_in_MRI_volume_grey.nii.gz", { timeout: 60000 });
    await expect(row).not.toContainText("Checker");
    await expect(page.locator("#technicalLog")).not.toContainText("No histology tile");
    // Moving the tile size leaves the solid overlay alone.
    await page.locator("#checkerTile").fill("4");
    await expect(page.locator("#checkerTileValue")).toHaveText("4 px");
    await page.waitForTimeout(500);
    await expect(row).not.toContainText("Checker");
    await page.locator("#sheetMode").selectOption("mri");
    await expect(page.locator("#checkerTile")).toBeDisabled();
  });

  test("an MRI cancelled while the result is laid over it leaves the one before; Undo removes a dropped grid", async ({ page }) => {
    test.setTimeout(120000);
    await holdMri(page, "overlaid");
    await open(page);
    const before = { ...runMri, name: "sub-02_MPRAGE.nii.gz" };
    await page.locator("#mriInput").setInputFiles(before);
    await expect(page.locator("#mriInfo")).toContainText(before.name, { timeout: 60000 });
    const dropGrid = () => page.locator("#viewer").evaluate((node, { name, base64 }) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name));
      node.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, composed: true, dataTransfer }));
    }, { name: grid.name, base64: grid.buffer.toString("base64") });
    await dropGrid();
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    await page.locator(".nd-status-undo").click();
    await expect(page.locator("#resultInfo")).toBeHidden();
    await expect(page.locator("#mriInfo")).toContainText(before.name);

    await dropGrid();
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="overlay"]')).toContainText("Histology in MRI space", { timeout: 60000 });
    await expect(page.locator("#inputMode")).toBeEnabled({ timeout: 30000 });
    await page.locator("#mriInput").setInputFiles(runMri);
    await page.waitForFunction(() => window.mriHeld);
    await page.locator("#cancelButton").click();
    await page.evaluate(() => window.releaseMri());
    await expect(page.locator("#statusText")).toHaveText("Loading cancelled", { timeout: 30000 });
    await expect(page.locator("#mriInfo")).toContainText(before.name);
  });

  test("a non-npz chosen on the result field does not overwrite the loaded MRI", async ({ page }) => {
    await open(page);
    await page.locator("#mriInput").setInputFiles(runMri);
    await expect(page.locator("#mriInfo")).toContainText(runMri.name, { timeout: 60000 });
    await page.locator("#resultInput").setInputFiles(mri);
    await expect(page.locator("#statusText")).toContainText(`${mri.name}: choose a histo2mri transform grid (.npz).`);
    await expect(page.locator("#mriInfo")).toContainText(runMri.name);
    await expect(page.locator("#resultInfo")).toBeHidden();
  });

  test("MRI on histology: the slide with the run's MRI pulled back onto it, zoomed, windowed and linked", async ({ page }) => {
    test.setTimeout(180000);
    await open(page);
    await page.locator("#resultInput").setInputFiles(grid);
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    // The two result views first, the mounting set-up last; the sheet view is the default.
    await expect(page.locator("#panelView option")).toHaveText(["Histology on MRI", "MRI on histology", "Mounting set-up"]);
    expect(await page.locator("#panelView option").evaluateAll((options) => options.map((o) => o.value))).toEqual(["sheet", "mri-on-histo", "mounting"]);
    await expect(page.locator("#panelView")).toHaveValue("sheet");
    await page.locator("#panelView").selectOption("mri-on-histo");
    // One large panel beside the 3D MRI panel; the sheet's own controls step aside.
    const panel = page.locator("#mohPanel");
    await expect(panel).toBeVisible();
    await expect(page.locator("#mriPanel")).toBeHidden();
    await expect(page.locator("#histologyPanel")).toBeHidden();
    await expect(page.locator("#panelGrid")).toHaveAttribute("data-layout", "mri-on-histo");
    await expect(page.locator("#sheetMode")).toBeHidden();
    await expect(page.locator("#checkerTile")).toBeHidden();
    await expect(page.locator("#mohControls")).toBeVisible();
    // The overlay opens on the checkerboard, as the sheet view does: its tile size shown, no weight.
    await expect(page.locator("#mohMode option")).toHaveText(["Checkerboard", "Blend", "MRI only", "Histology only"]);
    await expect(page.locator("#mohMode")).toHaveValue("checkerboard");
    await expect(page.locator("#mohCheckerField")).toBeVisible();
    await expect(page.locator("#mohOpacityField")).toBeHidden();
    const [panelBox, volumeBox] = [await panel.boundingBox(), await page.locator("#gl1").boundingBox()];
    expect(panelBox.width).toBeGreaterThan(1.5 * volumeBox.width);
    await expect(page.locator("#mohHint")).toHaveText("load the run's MRI");
    await page.locator("#mriInput").setInputFiles(runMri);
    await expect(page.locator("#mohHint")).toHaveText("load the run's slide (raw or cleaned)", { timeout: 60000 });
    await page.locator("#histologyInput").setInputFiles(colourSlide);
    await page.locator("#pixelSize").fill("4");
    await expect(page.locator("#mohHint")).toBeHidden({ timeout: 60000 });
    const settled = () => page.waitForFunction(() => {
      const data = document.getElementById("mohPanel").dataset;
      return data.pending === "0" && data.missing === "0" && Number(data.drawn) > 0;
    }, null, { timeout: 60000 });
    await settled();
    await expect(page.locator("#mohPanelTitle")).toHaveText("MRI on histology · Checkerboard");
    await expect(panel).toHaveAttribute("data-scale-bar", /µm|mm/);
    await expect(page.locator("#technicalLog")).toContainText("MRI on histology: slide as loaded");
    // Four overlays, all drawn from the same tiles: none is fetched again.
    const tiles = await panel.getAttribute("data-tiles");
    const shots = {};
    for (const [mode, label] of Object.entries({ blend: "Blend", checkerboard: "Checkerboard", mri: "MRI only", histology: "Histology only" })) {
      await page.locator("#mohMode").selectOption(mode);
      await expect(page.locator("#mohPanelTitle")).toHaveText(`MRI on histology · ${label}`);
      await expect(page.locator("#mohOpacityField")).toBeVisible({ visible: mode === "blend" });
      await expect(page.locator("#mohCheckerField")).toBeVisible({ visible: mode === "checkerboard" });
      await page.waitForTimeout(200);
      shots[mode] = await page.locator("#mohCanvas").screenshot();
    }
    const modes = Object.keys(shots);
    for (const a of modes) for (const b of modes) if (a < b) expect(shots[a].equals(shots[b]), `${a} vs ${b}`).toBe(false);
    // The MRI window is applied on the GPU: the picture changes, the tiles stay.
    await page.locator("#mohMode").selectOption("mri");
    const windowed = await page.locator("#mohCanvas").screenshot();
    const [lo, hi] = await page.evaluate(() => [Number(document.getElementById("mohWindowMin").value), Number(document.getElementById("mohWindowMax").value)]);
    await page.locator("#mohWindowMax").evaluate((input, value) => {
      input.value = String(value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, lo + 0.3 * (hi - lo));
    await page.waitForTimeout(200);
    expect((await page.locator("#mohCanvas").screenshot()).equals(windowed)).toBe(false);
    await expect(panel).toHaveAttribute("data-tiles", tiles);
    // The checkerboard tile size redraws the checkerboard only.
    await page.locator("#mohMode").selectOption("checkerboard");
    const board = await page.locator("#mohCanvas").screenshot();
    await page.locator("#mohChecker").fill("2");
    await expect(page.locator("#mohCheckerValue")).toHaveText("4 px · 16 µm");
    await page.waitForTimeout(200);
    expect((await page.locator("#mohCanvas").screenshot()).equals(board)).toBe(false);
    await page.locator("#mohMode").selectOption("blend");
    // Zoom about the pointer, pan by dragging, fit again with a double-click.
    const canvas = await page.locator("#mohCanvas").boundingBox();
    const fitScale = Number(await panel.getAttribute("data-scale"));
    await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    await page.mouse.wheel(0, -400);
    await expect.poll(async () => Number(await panel.getAttribute("data-scale"))).toBeGreaterThan(1.5 * fitScale);
    await settled();
    const centre = await panel.getAttribute("data-center");
    await page.mouse.down();
    await page.mouse.move(canvas.x + canvas.width / 2 + 60, canvas.y + canvas.height / 2 + 40, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => panel.getAttribute("data-center")).not.toBe(centre);
    await page.locator("#mohCanvas").dblclick({ position: { x: 10, y: 10 } });
    await expect.poll(async () => Number(await panel.getAttribute("data-scale"))).toBeCloseTo(fitScale, 4);
    // A click on the sheet moves the 3D crosshair to the MRI point under it.
    await page.locator("#mohCanvas").click({ position: { x: canvas.width / 2, y: canvas.height / 2 } });
    await expect(page.locator("#location")).toContainText(/Slide \d+, \d+ px/);
    await expect(panel).toHaveAttribute("data-crosshair", /^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/);
    const picked = await panel.getAttribute("data-crosshair");
    // The 3D crosshair moved elsewhere (the Slice slider) moves the slide's crosshair after it.
    const slider = page.locator("#sliceIndex");
    const value = Number(await slider.inputValue());
    await slider.fill(String(value + 2));
    await expect.poll(() => panel.getAttribute("data-crosshair")).not.toBe(picked);
    // Back to the sheet view: the panel and its workers go, the 2D panels return.
    const slideWorkers = () => page.workers().filter((worker) => /mri-on-histo-worker/.test(worker.url())).length;
    expect(slideWorkers()).toBeGreaterThan(0);
    await page.locator("#panelView").selectOption("sheet");
    await expect(panel).toBeHidden();
    await expect(page.locator("#mriPanel")).toBeVisible();
    await expect(page.locator("#histologyPanel")).toBeVisible();
    await expect(page.locator("#panelGrid")).not.toHaveAttribute("data-layout", "mri-on-histo");
    await expect(page.locator("#mriPanelTitle")).toHaveText(/^Registered sheet · /);
    await expect(page.locator("#mohControls")).toBeHidden();
    await expect.poll(slideWorkers).toBe(0);
    // And back again: it reopens; removing the result closes it.
    await page.locator("#panelView").selectOption("mri-on-histo");
    await settled();
    await page.locator("#clearResult").click();
    await expect(panel).toBeHidden();
    await expect(page.locator("#mriPanel")).toBeVisible();
    await expect.poll(slideWorkers).toBe(0);
  });

  test("MRI on histology: the full-res MRI (.tif) is an Output row, written on Download with or without the panel, kept until Clear all", async ({ page }) => {
    test.setTimeout(180000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await open(page);
    // No download button among the view's controls: the file is listed in Output instead.
    await expect(page.locator("#mohDownload")).toHaveCount(0);
    await expect(page.locator("#mohReset")).toHaveText("Reset zoom");
    const row = page.locator('#resultList .nd-volume-toggle[data-stage="mri-on-histo"]');
    await page.locator("#resultInput").setInputFiles(grid);
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    // Listed once the grid, its MRI and the run's slide are loaded, while the sheet view is shown.
    await page.locator("#mriInput").setInputFiles(runMri);
    await expect(page.locator("#mriInfo")).toContainText(runMri.name, { timeout: 60000 });
    await expect(row).toHaveCount(0);
    await page.locator("#histologyInput").setInputFiles(colourSlide);
    await page.locator("#pixelSize").fill("4");
    await expect(row).toHaveCount(1, { timeout: 60000 });
    await expect(row).toContainText("MRI on histology, full resolution · sub-01_sample-A_stain-HE_mri_on_raw_histo.tif");
    await expect(row.locator(".nd-view-btn")).toBeHidden();
    await expect(page.locator("#panelView")).toHaveValue("sheet");
    await expect(page.locator("#mohPanel")).toBeHidden();
    const slideWorkers = () => page.workers().filter((worker) => /mri-on-histo-worker/.test(worker.url())).length;
    const exportWorkers = () => page.workers().filter((worker) => /mri-on-histo-export-worker/.test(worker.url())).length;
    const readTiff = (bytes) => {
      expect([...bytes.subarray(0, 4)]).toEqual([0x49, 0x49, 42, 0]);
      const ifd = bytes.readUInt32LE(4);
      const tags = new Map();
      for (let k = 0; k < bytes.readUInt16LE(ifd); k++) {
        const at = ifd + 2 + 12 * k;
        const type = bytes.readUInt16LE(at + 2);
        tags.set(bytes.readUInt16LE(at), type === 3 ? bytes.readUInt16LE(at + 8) : type === 5 ? bytes.readUInt32LE(bytes.readUInt32LE(at + 8)) / bytes.readUInt32LE(bytes.readUInt32LE(at + 8) + 4) : bytes.readUInt32LE(at + 8));
      }
      return tags;
    };
    const downloadRow = async () => {
      const download = page.waitForEvent("download");
      await row.locator(".nd-download-btn").click();
      const file = await download;
      expect(file.suggestedFilename()).toBe("sub-01_sample-A_stain-HE_mri_on_raw_histo.tif");
      return readFileSync(await file.path());
    };
    // Download builds it without the panel: the MRI sampled here, under the automatic window.
    const bytes = await downloadRow();
    // A little-endian classic TIFF on the colour slide's own 84 × 100 grid, 8-bit greyscale,
    // Deflate, 4 µm as 2500 pixels per cm.
    const tags = readTiff(bytes);
    expect([tags.get(256), tags.get(257), tags.get(258), tags.get(259), tags.get(262), tags.get(277)]).toEqual([84, 100, 8, 8, 1, 1]);
    expect([tags.get(282), tags.get(283), tags.get(296)]).toEqual([2500, 2500, 3]);
    await expect(page.locator("#statusText")).toContainText("sub-01_sample-A_stain-HE_mri_on_raw_histo.tif exported");
    await expect(page.locator("#technicalLog")).toContainText("MRI on histology export sub-01_sample-A_stain-HE_mri_on_raw_histo.tif: 84×100 px");
    await expect(page.locator("#mohPanel")).toBeHidden();
    // Its workers are gone once the file is written, and the panel's were never started.
    await expect.poll(exportWorkers).toBe(0);
    expect(slideWorkers()).toBe(0);
    // Pressed again, the same file is handed over without writing it again.
    await expect(row).toHaveCount(1);
    expect((await downloadRow()).equals(bytes)).toBe(true);
    await expect(page.locator("#statusText")).toContainText("sub-01_sample-A_stain-HE_mri_on_raw_histo.tif downloaded");
    // With the panel open on the same inputs and its automatic window, it is still the same file.
    await page.locator("#panelView").selectOption("mri-on-histo");
    await expect(page.locator("#mohHint")).toBeHidden({ timeout: 60000 });
    await page.waitForFunction(() => {
      const data = document.getElementById("mohPanel").dataset;
      return data.pending === "0" && data.missing === "0" && Number(data.drawn) > 0;
    }, null, { timeout: 60000 });
    await expect(row).toHaveCount(1);
    expect((await downloadRow()).equals(bytes)).toBe(true);
    // A new MRI contrast in the panel writes a new file under it.
    const [lo, hi] = await page.evaluate(() => [Number(document.getElementById("mohWindowMin").value), Number(document.getElementById("mohWindowMax").value)]);
    await page.locator("#mohWindowMax").evaluate((input, value) => {
      input.value = String(value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, lo + 0.3 * (hi - lo));
    const windowed = await downloadRow();
    expect(windowed.equals(bytes)).toBe(false);
    expect([...readTiff(windowed).entries()].filter(([tag]) => [256, 257, 258, 259, 262, 277].includes(tag)).map(([, value]) => value)).toEqual([84, 100, 8, 8, 1, 1]);
    await expect(page.locator("#statusText")).toContainText("sub-01_sample-A_stain-HE_mri_on_raw_histo.tif exported");
    await expect.poll(exportWorkers).toBe(0);
    expect(slideWorkers()).toBeGreaterThan(0);
    // Clear all removes it with the rest of the case.
    await page.locator("#clearAll").click();
    await expect(page.locator("#statusText")).toHaveText("Cleared");
    await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
    await expect(page.locator("#mohControls")).toBeHidden();
    await expect(page.locator("#mohMode")).toHaveValue("checkerboard");
    expect(errors).toEqual([]);
  });

  test("Download all outputs packs every Output row, in order, into <stem>_outputs.zip with the overlay gzipped", async ({ page }) => {
    test.setTimeout(180000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await open(page);
    const button = page.locator("#downloadAllButton");
    await expect(button).toHaveText("Download all outputs (.zip)");
    await expect(button).toHaveClass(/nd-btn-secondary/);
    // Hidden while Output is empty.
    await expect(button).toBeHidden();
    await page.locator("#resultInput").setInputFiles(grid);
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
    await page.locator("#mriInput").setInputFiles(runMri);
    await expect(page.locator("#mriInfo")).toContainText(runMri.name, { timeout: 60000 });
    await page.locator("#histologyInput").setInputFiles(colourSlide);
    await page.locator("#pixelSize").fill("4");
    const rows = page.locator("#resultList .nd-volume-toggle");
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="overlay"]')).toContainText("Histology in MRI space · sub-01_sample-A_stain-HE_histology_in_MRI_volume.nii.gz", { timeout: 60000 });
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="mri-on-histo"]')).toHaveCount(1, { timeout: 60000 });
    const stages = await rows.evaluateAll((list) => list.map((row) => row.dataset.stage));
    expect(stages).toEqual(["overlay", "mri-on-sheet", "histo-on-sheet", "mri-on-histo"]);
    const individual = await downloadBytes(page, "overlay");
    expect(individual.name).toBe("sub-01_sample-A_stain-HE_histology_in_MRI_volume.nii.gz");

    const download = page.waitForEvent("download");
    await button.click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("sub-01_sample-A_stain-HE_outputs.zip");
    const path = await file.path();
    const zip = readFileSync(path);
    await expect(page.locator("#statusText")).toHaveText(/^sub-01_sample-A_stain-HE_outputs\.zip downloaded · 4 files · [\d.]+ MiB$/);
    await expect(page.locator("#technicalLog")).toContainText("Download all sub-01_sample-A_stain-HE_outputs.zip: 4 file(s)");
    // Written on the way, the full-res MRI on histology is kept for its own row.
    await expect(page.locator("#technicalLog")).toContainText("MRI on histology export sub-01_sample-A_stain-HE_mri_on_raw_histo.tif: 84×100 px");
    await expect(button).toBeEnabled();
    await expect(page.locator("#cancelButton")).toBeHidden();
    await expect(page.locator("#orientation")).toBeEnabled();

    const entries = zipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual([
      "sub-01_sample-A_stain-HE_histology_in_MRI_volume.nii.gz",
      "sub-01_sample-A_stain-HE_mri_on_sheet.tif",
      "sub-01_sample-A_stain-HE_histo_on_sheet.tif",
      "sub-01_sample-A_stain-HE_mri_on_raw_histo.tif",
    ]);
    for (const entry of entries) {
      expect([entry.name, entry.method, entry.flags, entry.crcOk]).toEqual([entry.name, 0, 0x0800, true]);
    }
    const [overlay, mriSheet, histoSheet, mohTiff] = entries.map((entry) => entry.data);
    expect(overlay.equals(individual.bytes)).toBe(true);
    expect([...overlay.subarray(0, 2)]).toEqual([0x1f, 0x8b]);
    const nii = gunzipSync(overlay);
    expect(nii.readInt32LE(0)).toBe(348);
    expect(nii.subarray(344, 348).toString("latin1")).toBe("n+1\0");
    expect(overlay.length).toBeLessThan(nii.length);
    const loadedGrid = readTransformGrid(await readNpz(grid.buffer));
    const mriRead = await readTiffStack(new Uint8Array(mriSheet).buffer);
    expect([mriRead.width, mriRead.height, mriRead.dtype]).toEqual([loadedGrid.width, loadedGrid.height, "uint8"]);
    // The histology sheet is in stain colour here (8-bit RGB), a single-page TIFF of the same grid.
    expect([...histoSheet.subarray(0, 4)]).toEqual([0x49, 0x49, 42, 0]);
    expect([...mohTiff.subarray(0, 4)]).toEqual([0x49, 0x49, 42, 0]);
    expect(mohTiff.readUInt32LE(4)).toBeGreaterThan(8);
    // The archive passes Python's zipfile check where Python is installed.
    let python = true;
    try {
      execFileSync("python3", ["--version"], { stdio: "ignore" });
    } catch {
      python = false;
    }
    if (python) {
      const script = "import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(len(z.infolist()))";
      expect(execFileSync("python3", ["-I", "-c", script, path], { encoding: "utf8" }).trim()).toBe("4");
    }

    // Pressed again, the kept MRI on histology is reused: nothing is written a second time.
    const again = page.waitForEvent("download");
    await button.click();
    const second = zipEntries(readFileSync(await (await again).path()));
    expect(second.at(-1).data.equals(mohTiff)).toBe(true);
    expect((await page.locator("#technicalLog").textContent()).split("MRI on histology export").length - 1).toBe(1);

    // Cancelled with the footer × once packaging has started: no download, and the form unlocks.
    let downloaded = false;
    page.on("download", () => { downloaded = true; });
    const locked = await page.evaluate(async () => {
      document.getElementById("downloadAllButton").click();
      // The task starts after this turn's microtasks; this timer fires while it waits to paint.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const state = { button: document.getElementById("downloadAllButton").disabled, cancel: !document.getElementById("cancelButton").hidden };
      document.getElementById("cancelButton").click();
      return state;
    });
    expect(locked).toEqual({ button: true, cancel: true });
    await expect(page.locator("#statusText")).toHaveText("Packaging cancelled");
    await expect(button).toBeEnabled();
    await expect(page.locator("#orientation")).toBeEnabled();
    await expect(page.locator("#cancelButton")).toBeHidden();
    expect(downloaded).toBe(false);

    // Clear all empties Output, and the button goes with it.
    await page.locator("#clearAll").click();
    await expect(page.locator("#statusText")).toHaveText("Cleared");
    await expect(button).toBeHidden();
    expect(errors).toEqual([]);
  });

  test("Clear all empties files, settings, result, viewers and Output in one click, from MRI on histology", async ({ page }) => {
    test.setTimeout(180000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    await open(page);
    const clearAll = page.locator("#clearAll");
    await expect(clearAll).toHaveText("Clear all");
    await expect(clearAll).toHaveClass(/nd-btn nd-btn-secondary nd-btn-sm/);
    await expect(clearAll).toBeDisabled();
    // A setting alone is something to clear.
    await page.locator("#orientation").selectOption("coronal");
    await expect(clearAll).toBeEnabled();
    await page.locator("#orientation").selectOption("");
    await expect(clearAll).toBeDisabled();
    // A whole case: the run's MRI, slide and grid, both masks, mounting and run settings, then the
    // MRI on histology view with its tile workers.
    await page.locator("#resultInput").setInputFiles(grid);
    await expect(page.locator("#resultInfo")).toContainText(grid.name, { timeout: 60000 });
    await page.locator("#mriInput").setInputFiles(runMri);
    await expect(page.locator("#mriInfo")).toContainText(runMri.name, { timeout: 60000 });
    await page.locator("#histologyInput").setInputFiles(colourSlide);
    await expect(page.locator("#histologyInfo")).toContainText(colourSlide.name, { timeout: 60000 });
    await page.locator("#brainMaskInput").setInputFiles(brainMask);
    await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name);
    await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
    await expect(page.locator("#tissueMaskInfo")).toContainText(tissueMask.name);
    await mount(page);
    await page.locator("#cleanslide").check();
    await page.locator("#threshold").fill("auto");
    await page.locator("#advancedSettings summary").click();
    await page.locator("#profile").selectOption("he-cblock");
    await page.locator("#ransacSampleSize").fill("3");
    await expect(page.locator("#resultList .nd-volume-toggle[data-stage=\"overlay\"]")).toHaveCount(1, { timeout: 60000 });
    await page.locator("#panelView").selectOption("mri-on-histo");
    await page.waitForFunction(() => {
      const data = document.getElementById("mohPanel").dataset;
      return data.pending === "0" && data.missing === "0" && Number(data.drawn) > 0;
    }, null, { timeout: 60000 });
    const slideWorkers = () => page.workers().filter((worker) => /mri-on-histo-worker/.test(worker.url())).length;
    expect(slideWorkers()).toBeGreaterThan(0);
    await expect(clearAll).toBeEnabled();

    await clearAll.click();
    await expect(page.locator("#statusText")).toHaveText("Cleared");
    // Every input field and summary is empty again.
    for (const id of ["mriInfo", "histologyInfo", "brainMaskInfo", "tissueMaskInfo", "resultInfo"]) await expect(page.locator(`#${id}`)).toBeHidden();
    for (const id of ["clearMri", "clearHistology", "clearBrainMask", "clearTissueMask", "clearResult"]) await expect(page.locator(`#${id}`)).toBeHidden();
    await expect(page.locator("#mriDrop")).toContainText("Drop the MRI (NIfTI)");
    await expect(page.locator("#histologyDrop")).toContainText("Drop the histology section");
    await expect(page.locator("#resultDrop")).toContainText("Drop the _transform_grid.npz");
    // Mounting and run settings are back to their unset defaults.
    await expect(page.locator("#orientation")).toHaveValue("");
    await expect(page.locator("#rotation")).toHaveValue("");
    await expect(page.locator("#flip")).toHaveValue("unset");
    await expect(page.locator("#mirroredValue")).toHaveText("Not set");
    await expect(page.locator("#pixelSize")).toHaveValue("");
    await expect(page.locator("#cleanslide")).not.toBeChecked();
    await expect(page.locator("#thresholdField")).toBeHidden();
    await expect(page.locator("#threshold")).toHaveValue("240");
    await expect(page.locator("#profile")).toHaveValue("default");
    await expect(page.locator("#ransacSampleSize")).toHaveValue("5");
    // The result, its views and workers, and the Output rows are gone; the empty state is back.
    await expect(page.locator("#resultControls")).toBeHidden();
    await expect(page.locator("#panelView")).toHaveValue("sheet");
    await expect(page.locator("#mohPanel")).toBeHidden();
    await expect(page.locator("#mriPanel")).toBeVisible();
    await expect(page.locator("#histologyPanel")).toBeVisible();
    await expect.poll(slideWorkers).toBe(0);
    await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
    await expect(page.locator("#emptyState")).toBeVisible();
    await expect(page.locator("#sliceIndex")).toBeDisabled();
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(page.locator("#browserRunButton")).toBeDisabled();
    await expect(page.locator("#exportMessage")).toBeHidden();
    await expect(clearAll).toBeDisabled();
    expect(errors).toEqual([]);
    // The page still works: a new case loads without a reload.
    await page.locator("#mriInput").setInputFiles(mri);
    await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 60000 });
    await expect(clearAll).toBeEnabled();
  });
});

// Run in browser: the engine (@neurodesk/histo2mri, WebAssembly) in its own worker with
// shortlist workers. The synthetic case is far too small to register, so the engine stops in
// Step 1B with its own message: that proves the built module and both workers load from dist/.
// Registering the NextBrain sections is a lab benchmark, not part of this suite.
test.describe("run in browser", () => {
  test("is enabled only for a case the engine takes, and says why otherwise", async ({ page }) => {
    await open(page);
    await expect(page.locator("#browserRunButton")).toBeDisabled();
    await expect(page.locator("#browserRunButton")).toHaveClass(/nd-btn-primary/);
    await expect(page.locator("#runButton")).toHaveClass(/nd-btn-secondary/);
    await loadInputs(page);
    await expect(page.locator("#browserRunButton")).toBeDisabled();
    await expect(page.locator("#browserRunMessage")).toBeHidden();
    await mount(page, { rotation: "0" });
    await expect(page.locator("#browserRunButton")).toBeEnabled();
    await expect(page.locator("#browserRunMessage")).toBeHidden();
    // Pixel size and mounting stay required.
    await page.locator("#pixelSize").fill("");
    await expect(page.locator("#browserRunButton")).toBeDisabled();
    await expect(page.locator("#exportMessage")).toContainText("Enter the pixel size (µm)");
    await expect(page.locator("#browserRunMessage")).toBeHidden();
    await page.locator("#pixelSize").fill("4");
    await page.locator("#flip").selectOption("unset");
    await expect(page.locator("#browserRunButton")).toBeDisabled();
    await page.locator("#flip").selectOption("x");
    await expect(page.locator("#browserRunButton")).toBeEnabled();
    // Any rotation, and a raw TIFF slide cleaned with cleanslide first, run here too.
    await page.locator("#rotation").fill("90");
    await expect(page.locator("#browserRunButton")).toBeEnabled();
    await expect(page.locator("#browserRunMessage")).toBeHidden();
    await expect(page.locator("#runButton")).toBeEnabled();
    await page.locator("#rotation").fill("0");
    await page.locator("#cleanslide").check();
    await expect(page.locator("#browserRunButton")).toBeEnabled();
    await expect(page.locator("#browserRunMessage")).toBeHidden();
    await expect(page.locator("#runButton")).toBeEnabled();
    await page.locator("#cleanslide").uncheck();
    await expect(page.locator("#browserRunButton")).toBeEnabled();
    await expect(page.locator("#browserRunMessage")).toBeHidden();
  });

  test("loads the engine from the build, reports its outcome, and the footer × cancels and allows a re-run", async ({ page }) => {
    // Records each registration worker the page starts and whether the page terminated it:
    // Chromium does not always report the close of a terminated worker whose own shortlist
    // workers are shutting down at the same moment.
    await page.addInitScript(() => {
      const Native = window.Worker;
      const started = (window.__registrationWorkers = []);
      window.Worker = class extends Native {
        constructor(url, options) {
          super(url, options);
          if (!/registration-worker/.test(String(url))) return;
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
    const registrations = () => page.evaluate(() => window.__registrationWorkers.map((entry) => entry.terminated));
    await open(page);
    await loadInputs(page);
    await mount(page, { rotation: "0" });
    // Hold the WebAssembly module so the run is still starting when it is cancelled.
    // Route on the context: the page's COI service worker forwards worker fetches past page.route.
    const context = page.context();
    const wasmRoute = /histo2mri-[\w-]+\.wasm$/;
    let release;
    const held = new Promise((resolve) => (release = resolve));
    let markIntercepted;
    const intercepted = new Promise((resolve) => (markIntercepted = resolve));
    const holdWasm = async (route) => {
      markIntercepted();
      await held;
      await route.continue().catch(() => {});
    };
    // Only the engine's own workers are counted: the slide preview's workers may still be
    // finishing when the run starts.
    const engineWorkers = () => page.workers().filter((worker) => /(registration|shortlist)-worker/.test(worker.url())).length;
    const shortlistWorkers = () => page.workers().filter((worker) => /shortlist-worker/.test(worker.url())).length;
    await context.route(wasmRoute, holdWasm);
    try {
      const before = engineWorkers();
      expect(before).toBe(0);
      await page.locator("#browserRunButton").click();
      await expect(page.locator("#cancelButton")).toBeVisible();
      await expect(page.locator("#browserRunButton")).toBeDisabled();
      await expect(page.locator("#orientation")).toBeDisabled();
      await expect.poll(engineWorkers).toBeGreaterThan(before);
      await intercepted;
      await page.locator("#cancelButton").click();
      await expect(page.locator("#statusText")).toHaveText("Registration cancelled");
      await expect(page.locator("#cancelButton")).toBeHidden();
      await expect(page.locator("#browserRunButton")).toBeEnabled();
      await expect(page.locator("#orientation")).toBeEnabled();
      expect(await registrations()).toEqual([true]);
      await expect.poll(shortlistWorkers).toBe(0);
    } finally {
      release();
      await context.unroute(wasmRoute, holdWasm);
    }
    // A re-run: the engine and its shortlist workers start, Step 1A runs, Step 1B stops on the
    // synthetic section with the engine's own message, and the form is usable again.
    await page.locator("#browserRunButton").click();
    await expect(page.locator("#statusText")).toHaveText("Registration failed: No histology patches survived mask filtering.", { timeout: 60000 });
    await expect(page.locator("#technicalLog")).toContainText("Step 1A done in");
    await expect(page.locator("#browserRunButton")).toBeEnabled();
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(await registrations()).toEqual([true, true]);
    await expect.poll(shortlistWorkers, { timeout: 30000 }).toBe(0);
    await expect(page.locator('#resultList .nd-volume-toggle[data-stage="grid"]')).toHaveCount(0);
  });
});

test("BIDS folder selects one section, switches sources and runs with editable metadata", async ({ page }, testInfo) => {
  const root = testInfo.outputPath("Example study");
  async function add(path, content) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const meta = { PixelSize: [4, 4], PixelSizeUnits: "um", SectionOrientation: "coronal", SectionRotation: 0, SectionFlip: "" };
  for (const [subject, samples] of [["sub-01", ["A", "B"]], ["sub-02", ["C"]]]) {
    await add(`${subject}/anat/${subject}_T1w.nii.gz`, mri.buffer);
    for (const sample of samples) {
      const base = `${subject}_sample-${sample}_stain-HE`;
      const stem = `${subject}/micr/${base}`;
      await add(stem + "_BF.tif", section.buffer);
      await add(stem + "_BF.json", JSON.stringify({ ...meta, SectionFlip: sample === "C" ? null : "", BackgroundThreshold: "auto" }));
      if (sample === "A") {
        const derivative = `derivatives/cleanslide/${subject}/micr/${base}`;
        await add(derivative + "_desc-clean_BF.tif", section.buffer);
        await add(derivative + "_desc-cleanrgb_BF.tif", colourSlide.buffer);
        await add(derivative + "_desc-tissue_mask.tif", tissueMask.buffer);
        await add(derivative + "_desc-clean_BF.json", JSON.stringify({ PixelSize: [5, 6], PixelSizeUnits: "um",
          Measurements: { crop_origin_xy: [13, 17], source_shape_hw: [1000, 900] } }));
      }
    }
  }
  await add("derivatives/brainmask/sub-01/anat/sub-01_desc-brain_mask.nii.gz", brainMask.buffer);
  await open(page);
  await expect(page.locator("#inputMode")).toHaveValue("files");
  await page.locator("#inputMode").selectOption("bids");
  await page.locator("#bidsFolderInput").setInputFiles(root);
  await expect(page.locator("#bidsSummary")).toHaveText("2 subjects · 3 sections");
  await page.locator("#bidsSection").selectOption("sub-01_sample-A_stain-HE");
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  await expect(page.locator("#cleanslide")).not.toBeChecked();
  await expect(page.locator("#flip")).toHaveValue("none");
  await expect(page.locator("#pixelSize")).toHaveValue("5 6");
  await expect(page.locator("#pixelSource")).toHaveText("From BIDS sidecar");
  await page.locator("#runButton").click();
  expect((await downloadText(page, "command")).text).toContain("histo2mri bids 'Example study' out participant");
  await page.locator("#rotation").fill("20");
  await page.locator("#pixelSize").fill("4");
  await page.locator("#runButton").click();
  const command = await downloadText(page, "command");
  expect(command.name).toBe("histo2mri_bids.sh");
  expect(command.text).toContain("--participant-label 01");
  expect(command.text).toContain("--sample-label A");
  expect(command.text).toContain("--stain-label HE");
  expect(command.text).toContain('histo2mri bids "$stage" out participant');
  expect(command.text).toContain('"SectionRotation":20,"SectionFlip":""');
  expect(command.text).toContain('"PixelSize":[4,4]');
  expect(command.text).toContain('"crop_origin_xy":[13,17],"source_shape_hw":[1000,900]');
  expect(command.text).not.toContain("--cleanslide");
  await page.locator("#rotation").fill("0");
  await page.locator("#browserRunButton").click();
  await expect(page.locator("#statusText")).toHaveText("Registration failed: No histology patches survived mask filtering.", { timeout: 60000 });
  await page.locator("#resultSection summary").first().click();
  await page.locator("#resultInput").setInputFiles(grid);
  await expect(page.locator("#resultInfo")).toContainText(grid.name);
  await expect(page.locator("#colourHint")).toContainText("Stain from sub-01_sample-A_stain-HE_desc-cleanrgb_BF.tif");
  await page.locator("#cleanslide").check();
  await expect(page.locator("#threshold")).toHaveValue("auto");
  await expect(page.locator("#pixelSize")).toHaveValue("4");
  await expect(page.locator("#resultInfo")).toBeHidden();
  await expect(page.locator("#tissueMaskInfo")).toHaveText("");
  await expect(page.locator("#histologyInfo")).toContainText("stain-HE_BF.tif");
  await page.locator("#bidsSection").selectOption("sub-01_sample-B_stain-HE");
  await expect(page.locator("#histologyInfo")).toContainText("sample-B");
  await page.locator("#bidsSubject").selectOption("sub-02");
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  await page.locator("#bidsSection").selectOption("sub-02_sample-C_stain-HE");
  await expect(page.locator("#histologyInfo")).toContainText("sample-C");
  // No brain mask for sub-02: MRI preprocessing is turned on; unchecked, a mask is asked for.
  await expect(page.locator("#preprocessMri")).toBeChecked();
  await expect(page.locator("#preprocessMriNote")).toHaveText("No brain mask in BIDS; MRI preprocessing enabled (uncheck to load a mask manually).");
  await expect(page.locator("#brainMaskGroup")).toBeHidden();
  await expect(page.locator("#bidsIssue")).toHaveText("Missing or invalid section flip.");
  await page.locator("#preprocessMri").uncheck();
  await expect(page.locator("#preprocessMriNote")).toBeHidden();
  await expect(page.locator("#brainMaskGroup")).toBeVisible();
  await expect(page.locator("#bidsIssue")).toContainText("Load a brain mask");
  await expect(page.locator("#flip")).toHaveValue("unset");
  await page.locator("#flip").selectOption("y");
  await page.locator("#brainMaskInput").setInputFiles(brainMask);
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  await page.locator("#runButton").click();
  const manual = (await downloadText(page, "command")).text;
  expect(manual).toContain('histo2mri bids "$stage" out participant');
  expect(manual).toContain(`ln -s -- "$PWD"/${brainMask.name} "$stage"/derivatives/brainmask/sub-02/anat/sub-02_desc-brain_mask.nii.gz`);
  expect(manual).toContain('"SectionFlip":"y"');
  expect(manual).toContain("--cleanslide-background-threshold auto");
  expect(manual).toContain("--sample-label C");
  await page.locator("#inputMode").selectOption("files");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#mriGroup")).toBeVisible();
  await expect(page.locator("#emptyState")).toBeVisible();
  await expect(page.locator("#browserRunButton")).toBeDisabled();
});

test("MRI preprocessing hides the brain mask, exports --preprocess-mri, and waits for a prepared MRI in the browser", async ({ page }) => {
  await fakeGpu(page, null);
  await open(page);
  await loadInputs(page);
  await mount(page, { rotation: "0" });
  await expect(page.locator("#brainMaskGroup")).toBeVisible();
  await expect(page.locator("#preprocessMriButton")).toBeHidden();
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  await page.locator("#preprocessMri").check();
  // histo2mri makes the brain mask: the field goes, the loaded mask stays for when it is unchecked.
  await expect(page.locator("#brainMaskGroup")).toBeHidden();
  expect(await page.locator("#brainMaskGroup").evaluate((node) => node.inert)).toBe(true);
  // Preprocess MRI is a secondary action; without a compute server, and in a browser without
  // WebGPU (e2e/mri-preprocess.spec.js covers the browser route), it says what it needs.
  const noWebGpu = "This browser has no WebGPU for preprocessing. Use Run on compute server or Export CLI.";
  await expect(page.locator("#preprocessMriButton")).toBeVisible();
  await expect(page.locator("#preprocessMriButton")).toBeDisabled();
  await expect(page.locator("#preprocessMriButton")).toHaveClass(/nd-btn-secondary/);
  await expect(page.locator("#preprocessMriHint")).toContainText(noWebGpu);
  await expect(page.locator("#controls .nd-btn-primary")).toHaveCount(1);
  await expect(page.locator("#browserRunButton")).toHaveClass(/nd-btn-primary/);
  // Run in browser needs the prepared MRI (the reason is already shown in #preprocessMriHint).
  await expect(page.locator("#browserRunButton")).toBeDisabled();
  await expect(page.locator("#browserRunMessage")).toBeHidden();
  // The CLI prepares the raw MRI itself: no --mri-mask, --preprocess-mri after the mounting.
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  const command = await downloadText(page, "command");
  expect(command.text).toContain(`  --mri ${mri.name} \\\n  -o out/`);
  expect(command.text).not.toContain("--mri-mask");
  expect(command.text).toContain("  --preprocess-mri \\\n  --profile default");
  // Unchecked, the loaded brain mask is back in use.
  await page.locator("#preprocessMri").uncheck();
  await expect(page.locator("#brainMaskGroup")).toBeVisible();
  await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name);
  await expect(page.locator("#preprocessMriButton")).toBeHidden();
  await expect(page.locator("#browserRunButton")).toBeEnabled();
  await expect(page.locator("#browserRunMessage")).toBeHidden();
  await page.locator("#runButton").click();
  const plain = await downloadText(page, "command");
  expect(plain.text).toContain(`  --mri-mask ${brainMask.name} \\`);
  expect(plain.text).not.toContain("--preprocess-mri");
});

test("the desktop offline verifier exports the command on the standalone fixture", async ({ page }) => {
  const { verifyOffline } = await import("../test/offline.mjs");
  const fixture = fileURLToPath(new URL("../../../exes/synthseg/test/fixtures/small.nii.gz", import.meta.url));
  await open(page);
  const download = async (selector) => {
    const pending = page.waitForEvent("download");
    await page.locator(selector).click();
    const file = await pending;
    return { filename: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
  };
  const result = await verifyOffline(page, { fixture, download });
  expect(result.filename).toBe("histo2mri_register.sh");
  expect(result.bytes).toBeGreaterThan(0);
});
