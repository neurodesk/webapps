// Real browser e2e test for RadTract: verifies cross-origin isolation, shared app bar,
// pinned real-data example loading with default parameters, along-tract parcellation +
// IBSI radiomics extraction, viewer toolbar controls, Profiles view, downloads,
// optional mask clearing, failure/retry, and cancellation.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { downloadedBytes, selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots with cross-origin isolation and shared app bar", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);

  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("real-data example runs default hyperplane workflow, extracts 105 IBSI features, updates toolbar, renders Profiles, and clears masks", async ({ page }) => {
  test.setTimeout(180000);
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  const example = examples[0];
  await page.goto("/");
  const faDownload = downloadedBytes(page, example.files[0].url);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 120000 });
  await expect(page.locator("#tractInfo")).toContainText(example.files[1].name, { timeout: 120000 });
  await expect(page.locator("#numParcels")).toHaveValue("17");
  await expect(page.locator("#clearStartBtn")).toBeVisible();
  await expect(page.locator("#clearEnvelopeBtn")).toBeVisible();
  await expect(page.locator("#runButton")).toBeEnabled();
  const faBytes = await faDownload;
  expect(faBytes.length).toBeGreaterThan(0);

  // Run with default settings (hyperplane SVM-RBF + 17 parcels applied from example)
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Done: 17 parcels (hyperplane)", { timeout: 120000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  // Verify NiiVue 1.0 toolbar opacity slider (0..1 range) and screenshot button
  const opacity = page.locator('[data-nd-control="overlayOpacity"]');
  await expect(opacity).toHaveValue("0.75");
  await opacity.fill("0.4");
  await opacity.dispatchEvent("input");
  await expect(page.locator('[data-nd-control="overlayOpacityValue"]')).toHaveText("40%");

  const shotPromise = page.waitForEvent("download");
  await page.locator('[data-nd-control="screenshotViewer"]').click();
  const shot = await shotPromise;
  expect(shot.suggestedFilename()).toContain("radtract-view.png");

  // Download parcellated NIfTI and verify valid NIfTI-1 header
  const parcPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="parcellation"] .nd-download-btn').click();
  const parcDl = await parcPromise;
  expect(parcDl.suggestedFilename()).toContain("_parcellation.nii.gz");
  const parcRaw = gunzipSync(readFileSync(await parcDl.path()));
  expect(parcRaw.readInt32LE(0)).toBe(348);

  // Download RadTract long CSV and verify 18 ROIs x 105 features = 1,890 rows
  const csvPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="longCsv"] .nd-download-btn').click();
  const csvDl = await csvPromise;
  expect(csvDl.suggestedFilename()).toContain("_radtract_features.csv");
  const csvLines = readFileSync(await csvDl.path(), "utf8").trim().split("\n");
  expect(csvLines.length).toBe(1891);

  // Switch to interactive Profiles view and verify chart + parcel table
  const profilesTab = page.locator('.nd-view-tab[data-view="profiles"]');
  await expect(profilesTab).toBeEnabled();
  await profilesTab.click();
  await expect(page.locator("#profileReport")).toBeVisible();
  await expect(page.locator("#profileChartHost svg.nd-chart")).toBeVisible();
  await expect(page.locator("#profileTableBody tr")).toHaveCount(18);
  await page.locator("#profileClassSelect").selectOption("glcm");
  await expect(page.locator("#profileSummary")).toContainText("GLCM");

  // Clearing optional masks resets their UI state and clears stale results
  await page.locator("#clearStartBtn").click();
  await expect(page.locator("#startInfo")).toBeHidden();
  await expect(page.locator("#clearStartBtn")).toBeHidden();
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await page.locator("#clearEnvelopeBtn").click();
  await expect(page.locator("#envelopeInfo")).toBeHidden();
  await expect(page.locator("#clearEnvelopeBtn")).toBeHidden();

  expect(pageErrors).toEqual([]);
});

test("cancelling an active extraction terminates the worker and permits completing a subsequent run", async ({ page }) => {
  test.setTimeout(180000);
  const example = examples[0];
  await page.goto("/");
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 120000 });

  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible({ timeout: 15000 });
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toContainText("Processing cancelled", { timeout: 15000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Confirm a subsequent extraction actually completes cleanly after cancellation
  await page.locator("#parcellationType").selectOption("centerline");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Done: 17 parcels (centerline)", { timeout: 120000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
});

test("page-drop replacement and Undo restore the complete four-file session", async ({ page }) => {
  test.setTimeout(180000);
  const example = examples[0];
  await page.goto("/");
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("fa.nii.gz", { timeout: 120000 });
  await expect(page.locator("#tractInfo")).toContainText("tract.trk");
  await expect(page.locator("#startInfo")).toContainText("start_region.nii.gz");
  await expect(page.locator("#envelopeInfo")).toContainText("tract_envelope.nii.gz");

  // Drop a valid synthetic replacement scalar map + tractogram onto the page
  await page.evaluate(() => {
    const nifti = new Uint8Array(352 + 64);
    const nv = new DataView(nifti.buffer);
    nv.setInt32(0, 348, true);
    nv.setInt16(40, 3, true);
    nv.setInt16(42, 4, true);
    nv.setInt16(44, 4, true);
    nv.setInt16(46, 4, true);
    nv.setInt16(70, 2, true);
    nv.setInt16(72, 8, true);
    nv.setFloat32(76, 1, true);
    nv.setFloat32(80, 1, true);
    nv.setFloat32(84, 1, true);
    nv.setFloat32(88, 1, true);
    nv.setFloat32(108, 352, true);
    nv.setFloat32(112, 1, true);
    nifti[344] = 0x6e; nifti[345] = 0x2b; nifti[346] = 0x31;

    const trk = new Uint8Array(1000 + 28);
    const tv = new DataView(trk.buffer);
    for (let i = 0; i < 5; i += 1) trk[i] = "TRACK".charCodeAt(i);
    tv.setInt16(6, 4, true); tv.setInt16(8, 4, true); tv.setInt16(10, 4, true);
    tv.setFloat32(12, 1, true); tv.setFloat32(16, 1, true); tv.setFloat32(20, 1, true);
    tv.setFloat32(440, 1, true); tv.setFloat32(460, 1, true); tv.setFloat32(480, 1, true); tv.setFloat32(500, 1, true);
    trk[948] = 82; trk[949] = 65; trk[950] = 83;
    tv.setInt32(988, 1, true);
    tv.setInt32(996, 1000, true);
    tv.setInt32(1000, 2, true);
    tv.setFloat32(1004, 1, true); tv.setFloat32(1008, 1, true); tv.setFloat32(1012, 1, true);
    tv.setFloat32(1016, 3, true); tv.setFloat32(1020, 1, true); tv.setFloat32(1024, 1, true);

    const dt = new DataTransfer();
    dt.items.add(new File([nifti], "replacement_fa.nii", { type: "application/octet-stream" }));
    dt.items.add(new File([trk], "replacement_tract.trk", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });

  await expect(page.locator("#fileInfo")).toContainText("replacement_fa.nii", { timeout: 15000 });
  await expect(page.locator("#tractInfo")).toContainText("replacement_tract.trk");
  await expect(page.locator("#startInfo")).toBeHidden();
  await expect(page.locator("#envelopeInfo")).toBeHidden();

  // Click pageDrop's Undo button and confirm all 4 original files are restored
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("#fileInfo")).toContainText("fa.nii.gz", { timeout: 15000 });
  await expect(page.locator("#tractInfo")).toContainText("tract.trk");
  await expect(page.locator("#startInfo")).toContainText("start_region.nii.gz");
  await expect(page.locator("#envelopeInfo")).toContainText("tract_envelope.nii.gz");
});

test("sequential tract-only then scalar page-drop Undo, pending-drop Clear, and pending-validation Run lock behave safely", async ({ page }) => {
  test.setTimeout(180000);
  const example = examples[0];
  await page.goto("/");
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("fa.nii.gz", { timeout: 120000 });
  await expect(page.locator("#tractInfo")).toContainText("tract.trk");
  await expect(page.locator("#startInfo")).toContainText("start_region.nii.gz");

  // 1. Sequential page drop: drop replacement.trk alone, then second.nii, then Undo
  await page.evaluate(() => {
    const trk = new Uint8Array(1000 + 28);
    const tv = new DataView(trk.buffer);
    for (let i = 0; i < 5; i += 1) trk[i] = "TRACK".charCodeAt(i);
    tv.setInt16(6, 4, true); tv.setInt16(8, 4, true); tv.setInt16(10, 4, true);
    tv.setFloat32(12, 1, true); tv.setFloat32(16, 1, true); tv.setFloat32(20, 1, true);
    tv.setFloat32(440, 1, true); tv.setFloat32(460, 1, true); tv.setFloat32(480, 1, true); tv.setFloat32(500, 1, true);
    trk[948] = 82; trk[949] = 65; trk[950] = 83;
    tv.setInt32(988, 1, true); tv.setInt32(996, 1000, true); tv.setInt32(1000, 2, true);
    tv.setFloat32(1004, 1, true); tv.setFloat32(1008, 1, true); tv.setFloat32(1012, 1, true);
    tv.setFloat32(1016, 3, true); tv.setFloat32(1020, 1, true); tv.setFloat32(1024, 1, true);
    const dt = new DataTransfer();
    dt.items.add(new File([trk], "replacement_only.trk", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#tractInfo")).toContainText("replacement_only.trk", { timeout: 15000 });
  await expect(page.locator("#fileInfo")).toContainText("fa.nii.gz");

  await page.evaluate(() => {
    const nifti = new Uint8Array(352 + 64);
    const nv = new DataView(nifti.buffer);
    nv.setInt32(0, 348, true); nv.setInt16(40, 3, true);
    nv.setInt16(42, 4, true); nv.setInt16(44, 4, true); nv.setInt16(46, 4, true);
    nv.setInt16(70, 2, true); nv.setInt16(72, 8, true);
    nv.setFloat32(76, 1, true); nv.setFloat32(80, 1, true); nv.setFloat32(84, 1, true); nv.setFloat32(88, 1, true);
    nv.setFloat32(108, 352, true); nv.setFloat32(112, 1, true);
    nifti[344] = 0x6e; nifti[345] = 0x2b; nifti[346] = 0x31;
    const dt = new DataTransfer();
    dt.items.add(new File([nifti], "second_scalar.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#fileInfo")).toContainText("second_scalar.nii", { timeout: 15000 });
  await expect(page.locator("#startInfo")).toBeHidden();

  await page.getByRole("button", { name: "Undo" }).click();
  // Undo must restore fa.nii.gz (not keep second_scalar.nii mixed with start_region.nii.gz!)
  await expect(page.locator("#fileInfo")).toContainText("fa.nii.gz", { timeout: 15000 });
  await expect(page.locator("#tractInfo")).toContainText("replacement_only.trk");
  await expect(page.locator("#startInfo")).toContainText("start_region.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 15000 });
  await expect(page.locator("#clearStartBtn")).toBeEnabled();

  // 2. Delayed drop on #startDrop invalidated by explicit Clear must NEVER resurrect the mask
  const resurrected = await page.evaluate(async () => {
    const nifti = new Uint8Array(352 + 64);
    const nv = new DataView(nifti.buffer);
    nv.setInt32(0, 348, true); nv.setInt16(40, 3, true);
    nv.setInt16(42, 4, true); nv.setInt16(44, 4, true); nv.setInt16(46, 4, true);
    nv.setInt16(70, 2, true); nv.setInt16(72, 8, true);
    nv.setFloat32(76, 1, true); nv.setFloat32(80, 1, true); nv.setFloat32(84, 1, true); nv.setFloat32(88, 1, true);
    nv.setFloat32(108, 352, true); nv.setFloat32(112, 1, true);
    nifti[344] = 0x6e; nifti[345] = 0x2b; nifti[346] = 0x31;
    const delayedFile = new File([nifti], "delayed_start.nii", { type: "application/octet-stream" });

    let releaseDrop;
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: {
        items: [{
          kind: "file",
          webkitGetAsEntry: () => ({
            isFile: true,
            isDirectory: false,
            file: (cb) => { releaseDrop = () => cb(delayedFile); },
          }),
          getAsFile: () => delayedFile,
        }],
        files: [delayedFile],
      },
    });
    document.getElementById("startDrop").dispatchEvent(dropEvent);
    document.getElementById("clearStartBtn").click();
    releaseDrop?.();
    await new Promise((r) => setTimeout(r, 250));
    return !document.getElementById("startInfo").hidden;
  });
  expect(resurrected).toBe(false);

  // 3. Run button must stay disabled while replacement tract validation is still pending
  const runDisabledWhilePending = await page.evaluate(async () => {
    const nifti = new Uint8Array(352 + 64);
    const nv = new DataView(nifti.buffer);
    nv.setInt32(0, 348, true); nv.setInt16(40, 3, true);
    nv.setInt16(42, 4, true); nv.setInt16(44, 4, true); nv.setInt16(46, 4, true);
    nv.setInt16(70, 2, true); nv.setInt16(72, 8, true);
    nv.setFloat32(76, 1, true); nv.setFloat32(80, 1, true); nv.setFloat32(84, 1, true); nv.setFloat32(88, 1, true);
    nv.setFloat32(108, 352, true); nv.setFloat32(112, 1, true);
    nifti[344] = 0x6e; nifti[345] = 0x2b; nifti[346] = 0x31;
    const slowMask = new File([nifti], "slow_tract_mask.nii", { type: "application/octet-stream" });

    let releaseEntry;
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: {
        items: [{
          kind: "file",
          webkitGetAsEntry: () => ({
            isFile: true,
            isDirectory: false,
            file: (cb) => { releaseEntry = () => cb(slowMask); },
          }),
          getAsFile: () => slowMask,
        }],
        files: [slowMask],
      },
    });
    document.getElementById("tractDrop").dispatchEvent(dropEvent);
    const disabledDuringDrop = document.getElementById("runButton").disabled;
    releaseEntry?.();
    return disabledDuringDrop;
  });
  expect(runDisabledWhilePending).toBe(true);
  await expect(page.locator("#tractInfo")).toContainText("slow_tract_mask.nii", { timeout: 15000 });
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("page-wide drop locks Run while resolving, cancelled scalar load preserves Undo history, and oversized map count rejects before reading bytes", async ({ page }) => {
  test.setTimeout(180000);
  const example = examples[0];
  await page.goto("/");
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("fa.nii.gz", { timeout: 120000 });
  await expect(page.locator("#startInfo")).toContainText("start_region.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled();

  // 1. Delayed page-wide drop on document.body must disable Run BEFORE change fires
  const disabledDuringPageDrop = await page.evaluate(async () => {
    const nifti = new Uint8Array(352 + 64);
    const nv = new DataView(nifti.buffer);
    nv.setInt32(0, 348, true); nv.setInt16(40, 3, true);
    nv.setInt16(42, 4, true); nv.setInt16(44, 4, true); nv.setInt16(46, 4, true);
    nv.setInt16(70, 2, true); nv.setInt16(72, 8, true);
    nv.setFloat32(76, 1, true); nv.setFloat32(80, 1, true); nv.setFloat32(84, 1, true); nv.setFloat32(88, 1, true);
    nv.setFloat32(108, 352, true); nv.setFloat32(112, 1, true);
    nifti[344] = 0x6e; nifti[345] = 0x2b; nifti[346] = 0x31;
    const delayedScalar = new File([nifti], "delayed_page_scalar.nii", { type: "application/octet-stream" });

    let releasePageEntry;
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: {
        types: ["Files"],
        items: [{
          kind: "file",
          webkitGetAsEntry: () => ({
            isFile: true,
            isDirectory: false,
            file: (cb) => { releasePageEntry = () => cb(delayedScalar); },
          }),
          getAsFile: () => delayedScalar,
        }],
        files: [delayedScalar],
      },
    });
    document.body.dispatchEvent(dropEvent);
    const disabled = document.getElementById("runButton").disabled;
    const attrSet = document.documentElement.hasAttribute("data-nd-page-drop-pending");
    releasePageEntry?.();
    return { disabled, attrSet };
  });
  expect(disabledDuringPageDrop).toEqual({ disabled: true, attrSet: true });
  await expect(page.locator("#fileInfo")).toContainText("delayed_page_scalar.nii", { timeout: 15000 });
  // Restore original 4-file example state via Undo before next check
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("#fileInfo")).toContainText("fa.nii.gz", { timeout: 15000 });
  await expect(page.locator("#startInfo")).toContainText("start_region.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 15000 });

  // 2. Cancelled scalar replacement with OVERLAPPING held read (released AFTER replacement commits)
  // must synchronously resync Undo history before inputs re-enable, so Undo restores fa.nii.gz (never cancelled_scalar.nii)
  await page.evaluate(async () => {
    const nifti = new Uint8Array(352 + 64);
    const nv = new DataView(nifti.buffer);
    nv.setInt32(0, 348, true); nv.setInt16(40, 3, true);
    nv.setInt16(42, 4, true); nv.setInt16(44, 4, true); nv.setInt16(46, 4, true);
    nv.setInt16(70, 2, true); nv.setInt16(72, 8, true);
    nv.setFloat32(76, 1, true); nv.setFloat32(80, 1, true); nv.setFloat32(84, 1, true); nv.setFloat32(88, 1, true);
    nv.setFloat32(108, 352, true); nv.setFloat32(112, 1, true);
    nifti[344] = 0x6e; nifti[345] = 0x2b; nifti[346] = 0x31;
    const cancelledFile = new File([nifti], "cancelled_scalar.nii", { type: "application/octet-stream" });

    // Hold slice().arrayBuffer() open UNTIL AFTER the replacement file commits
    const origSlice = cancelledFile.slice.bind(cancelledFile);
    cancelledFile.slice = (...args) => {
      const blob = origSlice(...args);
      const origAb = blob.arrayBuffer.bind(blob);
      blob.arrayBuffer = () => new Promise((resolve) => { window.__releaseCancelledRead = () => resolve(origAb()); });
      return blob;
    };
    const dt = new DataTransfer();
    dt.items.add(cancelledFile);
    const input = document.getElementById("imageInput");
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    document.getElementById("cancelButton").click();
  });
  await expect(page.locator("#statusText")).toContainText("Loading cancelled", { timeout: 15000 });
  await expect(page.locator("#fileInfo")).toContainText("fa.nii.gz");
  await expect(page.locator("#startInfo")).toContainText("start_region.nii.gz");

  // Drop replacement new_after_cancel.nii BEFORE releasing the cancelled read
  await page.evaluate(() => {
    const nifti = new Uint8Array(352 + 64);
    const nv = new DataView(nifti.buffer);
    nv.setInt32(0, 348, true); nv.setInt16(40, 3, true);
    nv.setInt16(42, 4, true); nv.setInt16(44, 4, true); nv.setInt16(46, 4, true);
    nv.setInt16(70, 2, true); nv.setInt16(72, 8, true);
    nv.setFloat32(76, 1, true); nv.setFloat32(80, 1, true); nv.setFloat32(84, 1, true); nv.setFloat32(88, 1, true);
    nv.setFloat32(108, 352, true); nv.setFloat32(112, 1, true);
    nifti[344] = 0x6e; nifti[345] = 0x2b; nifti[346] = 0x31;
    const dt = new DataTransfer();
    dt.items.add(new File([nifti], "new_after_cancel.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#fileInfo")).toContainText("new_after_cancel.nii", { timeout: 15000 });
  // Now release the old cancelled read AFTER replacement committed, then click Undo
  await page.evaluate(async () => {
    window.__releaseCancelledRead?.();
    delete window.__releaseCancelledRead;
    await new Promise((r) => setTimeout(r, 50));
  });
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("#fileInfo")).toContainText("fa.nii.gz", { timeout: 15000 });
  await expect(page.locator("#startInfo")).toContainText("start_region.nii.gz");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 15000 });

  // 3. Selecting 33 scalar maps must reject BEFORE reading bytes from any of the 33 files
  const readCount = await page.evaluate(async () => {
    let reads = 0;
    const origAb = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function (...args) {
      reads += 1;
      return origAb.apply(this, args);
    };
    try {
      const dt = new DataTransfer();
      for (let i = 0; i < 33; i += 1) {
        dt.items.add(new File([new Uint8Array(416)], `map_${i}.nii`, { type: "application/octet-stream" }));
      }
      const input = document.getElementById("imageInput");
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
      return reads;
    } finally {
      Blob.prototype.arrayBuffer = origAb;
    }
  });
  expect(readCount).toBe(0);
  await expect(page.locator("#statusText")).toContainText("Too many scalar maps (33)");
});

test("a failed example download reports an error and allows retry", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  let attempts = 0;
  await page.route(example.files[0].url, (route) => {
    attempts += 1;
    if (attempts === 1) return route.fulfill({ status: 503, body: "" });
    return route.continue();
  });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 120000 });
  expect(attempts).toBe(2);
});

test("cancelling an example download prevents a late commit and permits retry", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  let releaseFirst;
  let attempts = 0;
  await page.route(example.files[0].url, async (route) => {
    attempts += 1;
    if (attempts === 1) {
      await new Promise((resolve) => { releaseFirst = resolve; });
      return route.abort();
    }
    return route.continue();
  });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "loading");
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  releaseFirst?.();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#runButton")).toBeDisabled();
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 120000 });
  expect(attempts).toBe(2);
});
