// Files that arrive while others load: dropped on their field, on a mask field or anywhere on the
// page, they are loaded after them instead of being ignored. Reading the MRI waits until the test
// lets it go, so that every drop falls within its load.
import { test, expect } from "@playwright/test";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";
import { holdMri } from "./hold-mri.mjs";

const NIFTI = "application/octet-stream";
const volume = (value) => syntheticNifti({ dims: [24, 28, 20], spacing: [1, 1, 1], value });
const mri = { name: "sub-01_T1w.nii.gz", mimeType: NIFTI, buffer: volume((i) => (i * 7) % 97) };
const brainMask = { name: "sub-01_desc-brain_mask.nii.gz", mimeType: NIFTI, buffer: volume(() => 1) };
const pixels = Uint8Array.from({ length: 48 * 32 }, (_, i) => ((i % 48) * 5) & 255);
const slide = { name: "sub-01_sample-A_stain-HE_BF.tif", mimeType: "image/tiff", buffer: Buffer.from(writeTiffStack({ width: 48, height: 32, data: pixels })) };
const tissueMask = { ...slide, name: "sub-01_sample-A_stain-HE_desc-tissue_mask.tif" };
test.use({ serviceWorkers: "block" });

async function open(page, stage) {
  await holdMri(page, stage);
  await page.goto("/");
  await expect(page.locator("#mriInput")).toBeEnabled({ timeout: 30000 });
}

async function startMri(page) {
  await page.locator("#mriInput").setInputFiles(mri);
  await expect(page.locator("#statusText")).toHaveText(`Loading ${mri.name}…`);
  await page.waitForFunction(() => window.mriHeld);
}

/**
 * Files dragged from the desktop onto `target`; the page must accept the drag for a drop to follow.
 * Says whether the drop closed the input mode at once.
 */
async function drop(page, target, ...files) {
  const { accepted, closed } = await page.locator(target).evaluate((node, files) => {
    const dataTransfer = new DataTransfer();
    for (const { name, base64 } of files) dataTransfer.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name));
    const fire = (type) => !node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer }));
    return { accepted: fire("dragover") && fire("drop"), closed: document.getElementById("inputMode").disabled };
  }, files.map((file) => ({ name: file.name, base64: file.buffer.toString("base64") })));
  expect(accepted).toBe(true);
  return closed;
}

for (const [where, target] of [["its field", "#histologyDrop .nd-file"], ["the viewer", "#viewer"]]) {
  test(`a slide dropped on ${where} while the MRI loads is loaded after it`, async ({ page }) => {
    await open(page);
    await startMri(page);
    await drop(page, target, slide);
    await expect(page.locator("#statusText")).toHaveText(`Queued: ${slide.name}`);
    await expect(page.locator("#histologyInfo")).toBeHidden();
    await page.evaluate(() => window.releaseMri());
    await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });
    await expect(page.locator("#mriInfo")).toContainText(mri.name);
    await expect(page.locator("#statusText")).toHaveText(`${slide.name} loaded`);
  });
}

test("masks and a slide dropped while the MRI loads are loaded after it, before anything else opens", async ({ page }) => {
  await open(page);
  await startMri(page);
  await drop(page, "#brainMaskDrop", brainMask);
  await drop(page, "#tissueMaskDrop", tissueMask);
  await drop(page, "#histologyDrop .nd-file", slide);
  // What the page shows when the input mode, closed during a load, opens again.
  await page.evaluate(() => {
    const mode = document.getElementById("inputMode");
    window.opened = [];
    new MutationObserver(() => {
      if (!mode.disabled) window.opened.push(document.getElementById("histologyInfo").textContent);
    }).observe(mode, { attributeFilter: ["disabled"] });
  });
  await expect(page.locator("#inputMode")).toBeDisabled();
  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#inputMode")).toBeEnabled({ timeout: 30000 });
  const opened = await page.evaluate(() => window.opened);
  expect(opened).toHaveLength(1);
  expect(opened[0]).toContain(slide.name);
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

test("only the file that failed is named after the ones that waited", async ({ page }) => {
  await open(page);
  const broken = { ...slide, name: "sub-01_sample-B_stain-HE_BF.tif", buffer: Buffer.from("not a TIFF") };
  await page.locator("#mriInput").setInputFiles([mri, broken]);
  await page.waitForFunction(() => window.mriHeld);
  await drop(page, "#brainMaskDrop", brainMask);
  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name, { timeout: 30000 });
  const status = page.locator("#statusText");
  await expect(status).toHaveClass(/error/);
  await expect(status).toContainText(`${brainMask.name} loaded · `);
  await expect(status).toContainText(broken.name);
  await expect(status).not.toContainText(mri.name);
  await expect(page.locator("#mriInfo")).toContainText(mri.name);
});

test("an MRI cancelled while it is drawn is not kept for the slide that waited", async ({ page }) => {
  await open(page, "drawn");
  await startMri(page);
  await drop(page, "#histologyDrop .nd-file", slide);
  await page.locator("#cancelButton").click();
  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });
  await expect(page.locator("#mriInfo")).toBeHidden();
  // There is no MRI to cut either.
  await page.locator("#orientation").selectOption("coronal");
  await expect(page.locator("#sliceIndex")).toBeDisabled();
});

test("a mask from an idle page closes the other controls while it loads", async ({ page }) => {
  await open(page);
  expect(await drop(page, "#brainMaskDrop", brainMask)).toBe(true);
  await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name, { timeout: 30000 });
  await expect(page.locator("#inputMode")).toBeEnabled();
});

const otherMri = { ...mri, name: "sub-01_MPRAGE.nii.gz" };
const otherSlide = { ...slide, name: "sub-01_sample-B_stain-HE_BF.tif" };

test("Undo gives back what a drop on the page replaced, whichever field it went through", async ({ page }) => {
  await open(page, "drawn");
  const undo = page.locator(".nd-status-undo");
  const histology = page.locator("#histologyInfo");
  const mriInfo = page.locator("#mriInfo");
  // The empty page offers its first field, the MRI's, to any image.
  await drop(page, "#viewer", slide);
  await expect(histology).toContainText(slide.name, { timeout: 30000 });
  await undo.click();
  await expect(histology).toBeHidden();

  await page.locator("#histologyInput").setInputFiles(slide);
  await expect(histology).toContainText(slide.name, { timeout: 30000 });
  await drop(page, "#viewer", otherSlide);
  await expect(histology).toContainText(otherSlide.name, { timeout: 30000 });
  await undo.click();
  await expect(histology).toContainText(slide.name, { timeout: 30000 });

  await drop(page, "#viewer", otherMri);
  await expect(mriInfo).toContainText(otherMri.name, { timeout: 30000 });
  await undo.click();
  await expect(mriInfo).toBeHidden();
  await expect(histology).toContainText(slide.name);

  // An MRI that was cancelled does not come back with the slide.
  await page.locator("#mriInput").setInputFiles(otherMri);
  await expect(mriInfo).toContainText(otherMri.name, { timeout: 30000 });
  await startMri(page);
  await drop(page, "#viewer", otherSlide);
  await expect(page.locator("#statusText")).toHaveText(`Queued: ${otherSlide.name}`);
  await page.locator("#cancelButton").click();
  await page.evaluate(() => window.releaseMri());
  await expect(histology).toContainText(otherSlide.name, { timeout: 30000 });
  await expect(mriInfo).toContainText(otherMri.name);
  await undo.click();
  await expect(histology).toContainText(slide.name, { timeout: 30000 });
  await expect(page.locator("#statusText")).toHaveText(`${slide.name} loaded`);
  await expect(mriInfo).toContainText(otherMri.name);
});

test("Undo while the dropped MRI is drawn stops it and keeps the one before", async ({ page }) => {
  await open(page, "drawn");
  await page.locator("#mriInput").setInputFiles(otherMri);
  await expect(page.locator("#mriInfo")).toContainText(otherMri.name, { timeout: 30000 });
  await drop(page, "#viewer", mri);
  await page.waitForFunction(() => window.mriHeld);
  await page.locator(".nd-status-undo").click();
  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#inputMode")).toBeEnabled({ timeout: 30000 });
  await expect(page.locator("#mriInfo")).toContainText(otherMri.name);
  await expect(page.locator("#technicalLog")).toContainText("Loading cancelled");
  await expect(page.locator("#technicalLog")).not.toContainText(`${mri.name} loaded`);
});

test("a cancelled Undo leaves no file of the drop beside those it replaced", async ({ page }) => {
  await open(page, "drawn");
  await page.locator("#mriInput").setInputFiles([mri, slide]);
  await page.waitForFunction(() => window.mriHeld);
  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });
  await expect(page.locator("#inputMode")).toBeEnabled();
  await drop(page, "#viewer", otherMri, otherSlide);
  await expect(page.locator("#histologyInfo")).toContainText(otherSlide.name, { timeout: 30000 });
  await expect(page.locator("#mriInfo")).toContainText(otherMri.name);
  await expect(page.locator("#inputMode")).toBeEnabled();
  await page.evaluate(() => window.holdMriAgain());
  await page.locator(".nd-status-undo").click();
  await page.waitForFunction(() => window.mriHeld);
  await page.locator("#cancelButton").click();
  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#statusText")).toHaveText("Loading cancelled", { timeout: 30000 });
  await expect(page.locator("#mriInfo")).toBeHidden();
  await expect(page.locator("#histologyInfo")).toBeHidden();
});

test("Undo of a queued slide never loads it and keeps the error of the MRI before it", async ({ page }) => {
  await open(page);
  await startMri(page);
  await drop(page, "#viewer", slide);
  await expect(page.locator("#statusText")).toHaveText(`Queued: ${slide.name}`);
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#statusText")).toHaveText("Queued files removed");
  await page.evaluate(() => window.failMri());
  await expect(page.locator("#statusText")).toHaveText("The file could not be found.");
  await expect(page.locator("#inputMode")).toBeEnabled();
  await expect(page.locator("#statusText")).toHaveText("The file could not be found.");
  await expect(page.locator("#histologyInfo")).toBeHidden();
  await expect(page.locator("#technicalLog")).not.toContainText(`Loading ${slide.name}`);
});

test("Clear all withdraws the Undo of a drop", async ({ page }) => {
  await open(page);
  await drop(page, "#viewer", slide);
  await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });
  await expect(page.locator(".nd-status-undo")).toBeVisible();
  await page.locator("#clearAll").click();
  await expect(page.locator("#statusText")).toHaveText("Cleared");
  await expect(page.locator(".nd-status-undo")).toHaveCount(0);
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
