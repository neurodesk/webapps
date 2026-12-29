// Files that arrive while others load: dropped on their field, on a mask field or anywhere on the
// page, they are loaded after them instead of being ignored. Reading the MRI waits until the test
// lets it go, so that every drop falls within its load.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { startReferenceServer } from "../../../test-utils/compute-reference-server.mjs";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";
import { holdMri } from "./hold-mri.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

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

async function serveFirstExample(page) {
  const example = examples[0];
  const threshold = Number(example.automation.parameters.backgroundThreshold);
  const bytesFor = {
    mri: () => syntheticNifti({ dims: [12, 14, 10], spacing: [1, 1, 1], value: (i) => (i * 13 + threshold) % 101 }),
    "brain-mask": () => syntheticNifti({ dims: [12, 14, 10], spacing: [1, 1, 1], value: (i) => ((i + threshold) % 3 ? 1 : 0) }),
    section: () => slide.buffer,
  };
  const files = example.files.map((file) => ({ ...file, buffer: bytesFor[file.role]() }));
  await page.route(/\/assets\/index-[^/]+\.js$/, async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    for (const file of files) {
      const shaPat = `sha256:"${file.sha256}",bytes:${file.bytes}`;
      const bytesPat = `bytes:${file.bytes},sha256:"${file.sha256}"`;
      if (body.includes(shaPat)) body = body.replace(shaPat, `sha256:"${sha256(file.buffer)}",bytes:${file.buffer.length}`);
      else if (body.includes(bytesPat)) body = body.replace(bytesPat, `bytes:${file.buffer.length},sha256:"${sha256(file.buffer)}"`);
    }
    await route.fulfill({ response, body });
  });
  for (const file of files) {
    await page.route(file.url, (route) => route.fulfill({ status: 200, body: file.buffer, headers: { "content-type": "application/octet-stream", "access-control-allow-origin": "*" } }));
  }
  return example;
}

test("files dropped on the viewer or a disabled field during a run are reported without breaking the run", async ({ page }) => {
  test.setTimeout(120000);
  const server = await startReferenceServer({ token: "drop-token", stageDelayMs: 400 });
  try {
    await page.goto("/");
    await expect(page.locator("#mriInput")).toBeEnabled({ timeout: 30000 });
    await page.locator("#mriInput").setInputFiles(mri);
    await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 30000 });
    await page.locator("#histologyInput").setInputFiles(slide);
    await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });
    await page.locator("#brainMaskInput").setInputFiles(brainMask);
    await expect(page.locator("#brainMaskInfo")).toContainText(brainMask.name);
    await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
    await expect(page.locator("#tissueMaskInfo")).toContainText(tissueMask.name);
    await page.locator("#orientation").selectOption("coronal");
    await page.locator("#rotation").fill("0");
    await page.locator("#flip").selectOption("x");
    await page.locator("#pixelSize").fill("4");

    await expect(page.locator("#computeSection")).toHaveAttribute("open", "");
    const panel = page.locator("#computeConnection");
    await panel.locator('input[type="text"]').fill(server.origin);
    await panel.locator('input[type="password"]').fill("drop-token");
    await panel.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(panel).toHaveAttribute("data-state", "simulated", { timeout: 30000 });

    // Drop a replacement before starting so Undo is visible, then confirm starting the run withdraws Undo.
    await drop(page, "#viewer", otherSlide);
    await expect(page.locator("#histologyInfo")).toContainText(otherSlide.name, { timeout: 30000 });
    await expect(page.locator(".nd-status-undo")).toBeVisible();

    await page.locator("#remoteRunButton").click();
    await expect(page.locator("#cancelButton")).toBeVisible({ timeout: 30000 });
    await expect(page.locator(".nd-status-undo")).toHaveCount(0);
    await expect(page.locator("#statusText")).toContainText("(compute server)", { timeout: 30000 });

    // Drop on the viewer while the run is active.
    await drop(page, "#viewer", slide);
    const expectedViewer = `${slide.name} was not loaded: another task is in progress`;
    await expect(page.locator("#statusText")).toHaveText(expectedViewer);
    await expect(page.locator("#statusText")).toHaveClass(/error/);
    await expect(page.locator("#technicalLog")).toContainText(expectedViewer);
    await expect(page.locator("#cancelButton")).toBeVisible();
    await expect(page.locator("#elapsed")).toHaveText(/^\d+:\d{2}$/);

    // Progress keeps advancing while the status message stays pinned instead of vanishing on the next tick.
    const progressBefore = await page.locator("#progress").evaluate((el) => el.value);
    await page.waitForFunction((prev) => document.getElementById("progress").value > prev, progressBefore, { timeout: 30000 });
    await expect(page.locator("#statusText")).toHaveText(expectedViewer);

    // Drop directly on a disabled field as well.
    await drop(page, "#histologyDrop .nd-file", otherMri);
    const expectedField = `${otherMri.name} was not loaded: another task is in progress`;
    await expect(page.locator("#statusText")).toHaveText(expectedField);
    await expect(page.locator("#technicalLog")).toContainText(expectedField);

    // Cancel and verify the run's original inputs were never replaced.
    await page.locator("#cancelButton").click();
    await expect(page.locator("#statusText")).toHaveText("Compute server run cancelled", { timeout: 30000 });
    await expect(page.locator("#histologyInfo")).toContainText(otherSlide.name);
    await expect(page.locator("#mriInfo")).toContainText(mri.name);
  } finally {
    await server.close();
  }
});

test("cancelling a dropped folder with Remove histology reports the folder name in status and log", async ({ page }) => {
  await open(page);
  await page.locator("#histologyInput").setInputFiles(slide);
  await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });

  // Start a folder drop on the viewer whose directory listing stays pending until released.
  await page.locator("#viewer").evaluate((node) => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    let done = false;
    const entry = {
      isFile: false,
      isDirectory: true,
      name: "dropped-case",
      createReader: () => ({
        readEntries(resolve) {
          if (done) return resolve([]);
          done = true;
          window.finishFolderDrop = () => resolve([
            { isFile: true, name: "late.tif", file: (cb) => cb(new File([new Uint8Array(16)], "late.tif")) },
          ]);
        },
      }),
    };
    Object.defineProperty(event, "dataTransfer", {
      value: { types: ["Files"], items: [{ webkitGetAsEntry: () => entry }] },
    });
    node.dispatchEvent(event);
  });

  await page.locator("#clearHistology").click();
  await expect(page.locator("#histologyInfo")).toBeHidden();
  await page.evaluate(() => window.finishFolderDrop());

  const notice = "dropped-case was not loaded: cancelled before reading finished";
  await expect(page.locator("#statusText")).toContainText(notice);
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#technicalLog")).toContainText(notice);
  await expect(page.locator("#histologyInfo")).toBeHidden();
});

test("Undo of a drop that replaced an example slide restores the example pixel size", async ({ page }) => {
  const example = await serveFirstExample(page);
  await page.goto("/");
  await expect(page.locator("#mriInput")).toBeEnabled({ timeout: 30000 });
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#histologyInfo")).toContainText(example.files[2].name, { timeout: 30000 });
  await expect(page.locator("#pixelSize")).toHaveValue("20");
  await expect(page.locator("#runButton")).toBeEnabled();

  await drop(page, "#viewer", otherSlide);
  await expect(page.locator("#histologyInfo")).toContainText(otherSlide.name, { timeout: 30000 });
  await expect(page.locator("#pixelSize")).toHaveValue("");
  await expect(page.locator("#runButton")).toBeDisabled();

  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#histologyInfo")).toContainText(example.files[2].name, { timeout: 30000 });
  await expect(page.locator("#pixelSize")).toHaveValue("20");
  await expect(page.locator("#pixelSource")).toHaveText("From the example.");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("Undo stays visible past 8 seconds while a slow tissue mask is loading", async ({ page }) => {
  await open(page, "tissue");
  await page.locator("#tissueMaskInput").setInputFiles(tissueMask);
  await page.waitForFunction(() => window.mriHeld);

  await drop(page, "#viewer", slide);
  await expect(page.locator(".nd-status-undo")).toBeVisible();
  await page.waitForTimeout(8500);
  await expect(page.locator(".nd-status-undo")).toBeVisible();

  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#tissueMaskInfo")).toContainText(tissueMask.name, { timeout: 30000 });
  await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });
});

test("Undo of a two-file queued drop logs Queued files removed once and keeps the loading MRI", async ({ page }) => {
  await open(page);
  await startMri(page);
  await drop(page, "#viewer", otherMri, slide);
  await expect(page.locator("#statusText")).toHaveText(`Queued: ${otherMri.name} and 1 more`);
  await page.evaluate(() => {
    window.removedCalls = 0;
    const logEl = document.getElementById("technicalLog");
    const orig = logEl.log.bind(logEl);
    logEl.log = (msg, level, channel) => {
      if (msg === "Queued files removed") window.removedCalls += 1;
      return orig(msg, level, channel);
    };
  });
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#statusText")).toHaveText("Queued files removed");
  expect(await page.evaluate(() => window.removedCalls)).toBe(1);

  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 30000 });
  await expect(page.locator("#histologyInfo")).toBeHidden();
});

test("the example menu stays disabled while a cancelled example cleans up", async ({ page }) => {
  const example = await serveFirstExample(page);
  await open(page, "read");
  const select = page.locator("select[data-neurodesk-example]");
  await select.selectOption(example.id);
  await page.waitForFunction(() => window.mriHeld);
  await page.evaluate(() => {
    const picker = document.querySelector("select[data-neurodesk-example]");
    window.enabledWhileBusy = false;
    new MutationObserver(() => {
      if (!picker.disabled && document.getElementById("inputMode").disabled) window.enabledWhileBusy = true;
    }).observe(picker, { attributes: true, attributeFilter: ["disabled"] });
  });
  await page.locator("#cancelButton").click();
  await expect(select).toBeDisabled();
  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#inputMode")).toBeEnabled({ timeout: 30000 });
  await expect(select).toBeEnabled();
  expect(await page.evaluate(() => window.enabledWhileBusy)).toBe(false);
});

test("an unreadable file dropped on the viewer during a load stays reported after the load finishes", async ({ page }) => {
  await open(page);
  await startMri(page);
  await page.locator("#viewer").evaluate((node) => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    const entry = { isFile: true, name: "unreadable.tif", file: (_ok, fail) => fail(new Error("Access denied")) };
    Object.defineProperty(event, "dataTransfer", {
      value: { types: ["Files"], items: [{ webkitGetAsEntry: () => entry }] },
    });
    node.dispatchEvent(event);
  });
  await expect(page.locator("#statusText")).toContainText("Could not read the dropped files: Access denied");
  await expect(page.locator("#technicalLog")).toContainText("Could not read the dropped files: Access denied");

  // Even after the MRI finishes loading, the unreadable-drop error is still reported.
  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#mriInfo")).toContainText(mri.name, { timeout: 30000 });
  await expect(page.locator("#statusText")).toContainText("Could not read the dropped files: Access denied");
  await expect(page.locator("#statusText")).toHaveClass(/error/);
});

test("an unreadable file dropped on the viewer canvas during an example load stays reported after completion", async ({ page }) => {
  const example = await serveFirstExample(page);
  await open(page, "read");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await page.waitForFunction(() => window.mriHeld);

  await page.locator("#gl1").evaluate((canvas) => {
    const event = new Event("drop", { bubbles: true, cancelable: true, composed: true });
    const entry = { isFile: true, name: "bad-example-drop.tif", file: (_ok, fail) => fail(new Error("Access denied")) };
    Object.defineProperty(event, "dataTransfer", {
      value: { types: ["Files"], items: [{ webkitGetAsEntry: () => entry }] },
    });
    canvas.dispatchEvent(event);
  });
  await expect(page.locator("#statusText")).toContainText("Could not read the dropped files: Access denied");

  await page.evaluate(() => window.releaseMri());
  await expect(page.locator("#histologyInfo")).toContainText(example.files[2].name, { timeout: 30000 });
  await expect(page.locator("#statusText")).toContainText("Could not read the dropped files: Access denied");
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#technicalLog")).toContainText("Could not read the dropped files: Access denied");
});

test("cancelling a dropped folder before Clear all finishes still keeps the cancelled notice", async ({ page }) => {
  await open(page);
  await page.locator("#histologyInput").setInputFiles(slide);
  await expect(page.locator("#histologyInfo")).toContainText(slide.name, { timeout: 30000 });

  await page.locator("#viewer").evaluate((node) => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    let done = false;
    const entry = {
      isFile: false,
      isDirectory: true,
      name: "raced-folder",
      createReader: () => ({
        readEntries(resolve) {
          if (done) return resolve([]);
          done = true;
          window.finishRacedFolder = () => resolve([
            { isFile: true, name: "late.tif", file: (cb) => cb(new File([new Uint8Array(16)], "late.tif")) },
          ]);
        },
      }),
    };
    Object.defineProperty(event, "dataTransfer", {
      value: { types: ["Files"], items: [{ webkitGetAsEntry: () => entry }] },
    });
    node.dispatchEvent(event);
  });

  // Trigger Clear all and immediately resolve the folder listing in the same turn so it lands while activeClear > 0.
  await page.evaluate(() => {
    document.getElementById("clearAll").click();
    window.finishRacedFolder();
  });

  const notice = "raced-folder was not loaded: cancelled before reading finished";
  await expect(page.locator("#histologyInfo")).toBeHidden();
  await expect(page.locator("#statusText")).toContainText(notice);
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#technicalLog")).toContainText(notice);
});
