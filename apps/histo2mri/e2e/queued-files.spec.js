// Files that arrive while others load: dropped on their field, on a mask field or anywhere on the
// page, they are loaded next instead of being ignored. Reading the first file waits until the test
// lets it go, so that every drop falls within its load.
import { test, expect } from "@playwright/test";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";

const NIFTI = "application/octet-stream";
const volume = (value) => syntheticNifti({ dims: [24, 28, 20], spacing: [1, 1, 1], value });
const mri = { name: "sub-01_T1w.nii.gz", mimeType: NIFTI, buffer: volume((i) => (i * 7) % 97) };
const brainMask = { name: "sub-01_desc-brain_mask.nii.gz", mimeType: NIFTI, buffer: volume(() => 1) };
const pixels = Uint8Array.from({ length: 48 * 32 }, (_, i) => ((i % 48) * 5) & 255);
const slide = { name: "sub-01_sample-A_stain-HE_BF.tif", mimeType: "image/tiff", buffer: Buffer.from(writeTiffStack({ width: 48, height: 32, data: pixels })) };
const tissueMask = { ...slide, name: "sub-01_sample-A_stain-HE_desc-tissue_mask.tif" };
test.use({ serviceWorkers: "block" });

async function open(page) {
  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer;
    const released = new Promise((resolve, reject) => {
      window.releaseMri = resolve;
      window.failMri = () => reject(new Error("The file could not be found."));
    });
    File.prototype.arrayBuffer = async function arrayBuffer() {
      if (/T1w/.test(this.name)) await released;
      return read.call(this);
    };
  });
  await page.goto("/");
  await expect(page.locator("#mriInput")).toBeEnabled({ timeout: 30000 });
}

async function startMri(page) {
  await page.locator("#mriInput").setInputFiles(mri);
  await expect(page.locator("#statusText")).toHaveText(`Loading ${mri.name}…`);
}

/** A file dragged from the desktop onto `target`; the page must accept the drag for a drop to follow. */
async function drop(page, target, file) {
  const accepted = await page.locator(target).evaluate((node, { name, base64 }) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name));
    const fire = (type) => !node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer }));
    return fire("dragover") && fire("drop");
  }, { name: file.name, base64: file.buffer.toString("base64") });
  expect(accepted).toBe(true);
}

for (const [where, target] of [["its field", "#histologyDrop .nd-file"], ["the viewer", "#viewer"]]) {
  test(`a slide dropped on ${where} while the MRI loads is loaded next`, async ({ page }) => {
    await open(page);
    await startMri(page);
    await drop(page, target, slide);
    await expect(page.locator("#statusText")).toHaveText(`${slide.name} will load next`);
    await expect(page.locator("#histologyInfo")).toBeHidden();
    await page.evaluate(() => window.releaseMri());
    await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });
    await expect(page.locator("#mriInfo")).toContainText(mri.name);
    await expect(page.locator("#statusText")).toHaveText(`${slide.name} loaded`);
  });
}

test("masks dropped while the MRI loads are loaded next", async ({ page }) => {
  await open(page);
  await startMri(page);
  await drop(page, "#brainMaskDrop", brainMask);
  await drop(page, "#tissueMaskDrop", tissueMask);
  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name, { timeout: 30000 });
  await expect(page.locator("#tissueMaskInfo")).toContainText(tissueMask.name);
  await expect(page.locator("#mriInfo")).toContainText(mri.name);
});

test("an MRI that fails to load is still reported after the slide that waited for it", async ({ page }) => {
  await open(page);
  await startMri(page);
  await drop(page, "#histologyDrop .nd-file", slide);
  await page.evaluate(() => window.failMri());
  await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });
  await expect(page.locator("#mriInfo")).toBeHidden();
  const status = page.locator("#statusText");
  await expect(status).toHaveClass(/error/);
  await expect(status).toHaveText(`${slide.name} loaded · ${mri.name}: The file could not be found.`);
  // It belongs to that load only.
  await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
  await expect(status).toHaveText(`${tissueMask.name} loaded`);
  await expect(status).not.toHaveClass(/error/);
});

test("a slide dropped while an example downloads replaces the example", async ({ page }) => {
  await page.route(/huggingface\.co/, () => {});
  await open(page);
  const example = page.locator("select[data-neurodesk-example]");
  const value = await example.locator("option").evaluateAll((options) => options.map((option) => option.value).find(Boolean));
  await example.selectOption(value);
  await expect(page.locator("#statusText")).toHaveText(/^Loading |^Downloading /);
  await drop(page, "#histologyDrop .nd-file", slide);
  await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });
  await expect(page.locator("#mriInfo")).toBeHidden();
  await expect(page.locator("#statusText")).toHaveText(`${slide.name} loaded`);
});
