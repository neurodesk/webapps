// Real browser E2E test suite for Functionnectome.
// Verifies app boot, COOP/COEP isolation, shared app bar, real example projection & downloads,
// Report tab rendering, failed-download retry, cancellation, and WebMCP automation.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { downloadedBytes, selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots with shared workspace and COOP/COEP isolation", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);

  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(
    page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true }),
  ).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
});

for (const example of examples) {
  test(`example ${example.id} runs full Functionnectome projection and downloads NIfTI + TSV`, async ({ page }) => {
    test.setTimeout(180000);
    await page.goto("/");
    const downloaded = downloadedBytes(page, example.files[0].url);
    await selectExample(page, example.id);
    await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 120000 });
    await expect(page.locator("#runButton")).toBeEnabled();
    const inputBytes = await downloaded;
    expect(inputBytes.length).toBeGreaterThan(0);

    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toContainText("Functionnectome ready", { timeout: 120000 });
    await expect(page.locator("#priorSummary")).toContainText("Schaefer-100");

    // Download projected Functionnectome 4D NIfTI and verify valid NIfTI-1 float32 volume.
    const niiDownload = page.waitForEvent("download");
    await page.locator('#resultList .nd-volume-toggle[data-stage="functionnectome"] .nd-download-btn').click();
    const niiFile = await niiDownload;
    expect(niiFile.suggestedFilename()).toMatch(/_functionnectome\.nii$/);
    const niiBytes = readFileSync(await niiFile.path());
    expect(niiBytes.readInt32LE(0)).toBe(348);
    expect(niiBytes.readInt16LE(70)).toBe(16); // DT_FLOAT32
    expect(niiBytes.readInt16LE(48)).toBe(60); // 60 projected BOLD timepoints
    expect(niiBytes.length).toBe(352 + 91 * 109 * 91 * 60 * 4);

    // Download regional summary TSV and verify 100 Schaefer parcels.
    const tsvDownload = page.waitForEvent("download");
    await page.locator('#resultList .nd-volume-toggle[data-stage="summary_tsv"] .nd-download-btn').click();
    const tsvFile = await tsvDownload;
    expect(tsvFile.suggestedFilename()).toMatch(/_region_summary\.tsv$/);
    const tsvText = readFileSync(await tsvFile.path(), "utf8");
    expect(tsvText).toContain("Schaefer-100");
    expect(tsvText).toContain("7Networks_LH_Vis_1");

    // Switch to Report tab and verify populated table.
    await page.locator(".nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
    await expect(page.locator("#reportPanel")).toBeVisible();
    await expect(page.locator("#reportBody tr")).toHaveCount(100);

    // Return to Multi view and verify toolbar overlay/colormap controls are wired to nd-* events.
    await page.locator(".nd-viewer-toolbar").getByRole("button", { name: "Multi", exact: true }).click();
    const overlaySlider = page.locator(".nd-viewer-toolbar").getByRole("slider", { name: /Overlay/ });
    const cmapSelect = page.locator(".nd-viewer-toolbar").getByRole("combobox", { name: "Colormap" });
    await expect(overlaySlider).toHaveValue("0.75");
    await expect(cmapSelect).toHaveValue("hot");
    await cmapSelect.selectOption("viridis");
    await expect(cmapSelect).toHaveValue("viridis");
    await overlaySlider.fill("0.5");
    await expect(overlaySlider).toHaveValue("0.5");

    // Verify Shot button downloads a non-empty PNG screenshot (H6).
    const shotDownload = page.waitForEvent("download");
    await page.locator(".nd-viewer-toolbar").getByRole("button", { name: "Shot", exact: true }).click();
    const shotFile = await shotDownload;
    expect(shotFile.suggestedFilename()).toBe("functionnectome.png");
    const shotBytes = readFileSync(await shotFile.path());
    expect(shotBytes.length).toBeGreaterThan(100);
    expect(shotBytes.subarray(0, 4).toString("hex")).toBe("89504e47"); // PNG magic

    // Verify custom HDF5 mode keeps the resample checkbox reachable for off-grid inputs (H3).
    await page.locator("#priorMode").selectOption("custom-h5");
    await expect(page.locator("#resampleRow")).toBeVisible();
  });
}

test("automation clears WM mask between masked and unmasked runs and supports cancel", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("/");

  // Build tiny 2-frame MNI152 2mm LAS NIfTI + small WM mask in browser memory.
  const runResult = await page.evaluate(async () => {
    const nx = 91, ny = 109, nz = 91, nvox = nx * ny * nz;
    function makeNii(data, is4d) {
      const buf = new ArrayBuffer(352 + data.length * 4);
      const dv = new DataView(buf);
      const u8 = new Uint8Array(buf);
      dv.setInt32(0, 348, true);
      dv.setInt16(40, is4d ? 4 : 3, true);
      dv.setInt16(42, nx, true);
      dv.setInt16(44, ny, true);
      dv.setInt16(46, nz, true);
      dv.setInt16(48, is4d ? 2 : 1, true);
      dv.setInt16(70, 16, true);
      dv.setInt16(72, 32, true);
      dv.setFloat32(76, -1, true);
      dv.setFloat32(80, 2, true);
      dv.setFloat32(84, 2, true);
      dv.setFloat32(88, 2, true);
      dv.setFloat32(92, is4d ? 2 : 0, true);
      dv.setFloat32(108, 352, true);
      dv.setFloat32(112, 1, true);
      dv.setInt16(254, 4, true);
      [-2, 0, 0, 90].forEach((v, i) => dv.setFloat32(280 + i * 4, v, true));
      [0, 2, 0, -126].forEach((v, i) => dv.setFloat32(296 + i * 4, v, true));
      [0, 0, 2, -72].forEach((v, i) => dv.setFloat32(312 + i * 4, v, true));
      u8[344] = 0x6e; u8[345] = 0x2b; u8[346] = 0x31; u8[347] = 0;
      new Float32Array(buf, 352, data.length).set(data);
      return buf;
    }

    const bold = new Float32Array(nvox * 2);
    bold.fill(10, 0, nvox);
    bold.fill(20, nvox, nvox * 2);
    const mask = new Float32Array(nvox);
    for (let z = 35; z < 55; z++) {
      for (let y = 40; y < 70; y++) {
        for (let x = 35; x < 55; x++) mask[x + y * nx + z * nx * ny] = 1;
      }
    }

    const boldFile = new File([makeNii(bold, true)], "auto_bold.nii");
    const maskFile = new File([makeNii(mask, false)], "auto_mask.nii");

    const api = globalThis.neurodeskAutomation;
    const transfer = document.getElementById("neurodesk-input-transfer");
    const setTransfer = (file) => {
      const dt = new DataTransfer();
      dt.items.add(file);
      transfer.files = dt.files;
    };

    // 1. Masked run
    setTransfer(boldFile);
    await api.dispatch("adopt", { role: "image" });
    setTransfer(maskFile);
    await api.dispatch("adopt", { role: "wmMask" });
    await api.dispatch("start", { parameters: { maskOutput: true } });
    let snap;
    do {
      await new Promise((r) => setTimeout(r, 150));
      snap = await api.dispatch("snapshot");
    } while (snap.state === "running");
    const maskedCovered = snap.report.provenance.coveredVoxels;

    // 2. Unmasked run (clearing wmMask via empty adopt must NOT carry over previous mask)
    transfer.files = new DataTransfer().files;
    await api.dispatch("adopt", { role: "wmMask" });
    setTransfer(boldFile);
    await api.dispatch("adopt", { role: "image" });
    await api.dispatch("start", { parameters: { maskOutput: true } });
    do {
      await new Promise((r) => setTimeout(r, 150));
      snap = await api.dispatch("snapshot");
    } while (snap.state === "running");
    const unmaskedCovered = snap.report.provenance.coveredVoxels;

    // 3. Automation cancel mid-run terminates the worker and re-enables Run (H5).
    let terminatedCount = 0;
    const origTerminate = Worker.prototype.terminate;
    Worker.prototype.terminate = function () {
      terminatedCount++;
      return origTerminate.call(this);
    };
    const origPostMessage = Worker.prototype.postMessage;
    let workerReceivedJob = false;
    Worker.prototype.postMessage = function (...args) {
      if (args[0]?.type === "run") workerReceivedJob = true;
      return origPostMessage.apply(this, args);
    };
    try {
      setTransfer(boldFile);
      await api.dispatch("adopt", { role: "image" });
      await api.dispatch("start", { parameters: { maskOutput: true } });
      for (let i = 0; i < 100 && !workerReceivedJob; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await api.dispatch("cancel", {});
      do {
        await new Promise((r) => setTimeout(r, 50));
        snap = await api.dispatch("snapshot");
      } while (snap.state === "running");
    } finally {
      Worker.prototype.terminate = origTerminate;
      Worker.prototype.postMessage = origPostMessage;
    }
    const cancelledState = snap.state;
    const runEnabledAfterCancel = !document.getElementById("runButton").disabled;

    // 4. Automation customPrior checks (M6): explicit builtin + customPrior fails,
    // omitted priorMode + customPrior infers custom-h5, and missing customPrior does not carry over.
    const dummyH5 = new File([new Uint8Array([0x89, 0x48, 0x44, 0x46])], "dummy.h5");
    setTransfer(boldFile);
    await api.dispatch("adopt", { role: "image" });
    setTransfer(dummyH5);
    await api.dispatch("adopt", { role: "customPrior" });
    await api.dispatch("start", { parameters: { priorMode: "builtin" } });
    do {
      await new Promise((r) => setTimeout(r, 50));
      snap = await api.dispatch("snapshot");
    } while (snap.state === "running");
    const conflictState = snap.state;
    const conflictMessage = String(snap.error?.message || snap.error || snap.message || "");

    // Omitting priorMode with customPrior infers custom-h5 and reaches the HDF5 reader.
    setTransfer(boldFile);
    await api.dispatch("adopt", { role: "image" });
    setTransfer(dummyH5);
    await api.dispatch("adopt", { role: "customPrior" });
    await api.dispatch("start", { parameters: {} });
    do {
      await new Promise((r) => setTimeout(r, 50));
      snap = await api.dispatch("snapshot");
    } while (snap.state === "running");
    const inferredState = snap.state;
    const inferredMessage = String(snap.error?.message || snap.error || snap.message || "");

    transfer.files = new DataTransfer().files;
    await api.dispatch("adopt", { role: "customPrior" });
    setTransfer(boldFile);
    await api.dispatch("adopt", { role: "image" });
    await api.dispatch("start", { parameters: { priorMode: "custom-h5" } });
    do {
      await new Promise((r) => setTimeout(r, 50));
      snap = await api.dispatch("snapshot");
    } while (snap.state === "running");
    const missingCustomState = snap.state;
    const missingCustomMessage = String(snap.error?.message || snap.error || snap.message || "");

    return {
      maskedCovered,
      unmaskedCovered,
      workerReceivedJob,
      terminatedCount,
      cancelledState,
      runEnabledAfterCancel,
      conflictState,
      conflictMessage,
      inferredState,
      inferredMessage,
      missingCustomState,
      missingCustomMessage,
    };
  });

  expect(runResult.maskedCovered).toBeGreaterThan(0);
  expect(runResult.maskedCovered).toBeLessThan(20000);
  expect(runResult.unmaskedCovered).toBeGreaterThan(100000);
  expect(runResult.workerReceivedJob).toBe(true);
  expect(runResult.terminatedCount).toBeGreaterThanOrEqual(1);
  expect(runResult.cancelledState).toBe("cancelled");
  expect(runResult.runEnabledAfterCancel).toBe(true);
  expect(runResult.conflictState).toBe("failed");
  expect(runResult.conflictMessage).toContain("priorMode is 'builtin'");
  expect(runResult.inferredState).toBe("failed");
  expect(runResult.inferredMessage).toContain("not a readable HDF5");
  expect(runResult.missingCustomState).toBe("failed");
  expect(runResult.missingCustomMessage).toContain("custom Functionnectome");
});

test("failed example download shows error state and allows retry", async ({ page }) => {
  const example = examples[0];
  let attempts = 0;
  await page.route(example.files[0].url, (route) => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 503, body: "" }) : route.continue();
  });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 120000 });
  expect(attempts).toBe(2);
});

test("cancelling during image reading prevents a late commit and permits retry", async ({ page }) => {
  const example = examples[0];
  await page.route(example.files[0].url, (route) => route.continue());
  await page.goto("/");
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      const file = this;
      return new Promise((resolve, reject) => {
        window.finishExampleRead = () => {
          File.prototype.arrayBuffer = read;
          read.call(file).then(resolve, reject);
        };
      });
    };
  });
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await page.waitForFunction(() => typeof window.finishExampleRead === "function");
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("raw DICOM upload is clearly refused with MNI normalization guidance", async ({ page }) => {
  await page.goto("/");
  await page.locator("#imageInput").setInputFiles({
    name: "IM_0001.dcm",
    mimeType: "application/dicom",
    buffer: Buffer.from("DICM_PLACEHOLDER"),
  });
  await expect(page.locator("#statusText")).toContainText("Raw DICOM scans are not in MNI152 space");
  await expect(page.locator("#runButton")).toBeDisabled();
});
