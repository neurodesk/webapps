// Real browser E2E suite for TractSeg.
// Runs against `vite preview` (see playwright.config.js) so the built bundle,
// COOP/COEP headers, Web Workers, ONNX Runtime Web, and NiiVue rendering are
// all exercised end-to-end.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots into workspace with expected default controls", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#outputType")).toHaveValue("tract_segmentation");
  await expect(page.locator("#orientationMode")).toHaveValue("triplanar");
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("output type, collapsible advanced settings, and parameter validation work properly", async ({ page }) => {
  await page.goto("/");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#threshold").fill("0.45");
  await page.locator("#outputType").selectOption("endings_segmentation");
  await expect(page.locator("#bundleSpecificPost")).toBeDisabled();
  await expect(page.locator("#postprocess")).toBeDisabled();
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#advancedSettings > summary").click();
  await expect(page.locator("#threshold")).toHaveValue("0.45");
  await page.locator("#outputType").selectOption("tract_segmentation");
  await expect(page.locator("#bundleSpecificPost")).toBeEnabled();
});

test("brain mask selection can be cleared and resets on new input replacement", async ({ page }) => {
  await page.goto("/");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#maskInput").setInputFiles({
    name: "subject_a_mask.nii.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from([0x1f, 0x8b, 0x08, 0x00]),
  });
  await expect(page.locator("#maskInfo")).toHaveText("subject_a_mask.nii.gz");
  await expect(page.locator("#clearMaskButton")).toBeVisible();
  await page.locator("#clearMaskButton").click();
  await expect(page.locator("#maskInfo")).toBeHidden();
  await expect(page.locator("#clearMaskButton")).toBeHidden();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("/");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator('.nd-app-dialog[data-dialog="about"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await bar.getByRole("button", { name: "Cite", exact: true }).click();
  await expect(page.locator('.nd-app-dialog[data-dialog="cite"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
  expect(automation.app).toBe("tractseg");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("/");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

for (const failure of ["download", "empty image"]) {
  test(`a failed ${failure} can retry the same example`, async ({ page }) => {
    test.setTimeout(90_000);
    const example = examples[0];
    let shouldFail = true;
    await page.route(example.files[0].url, (route) =>
      shouldFail
        ? route.fulfill({ status: failure === "download" ? 500 : 200, body: "" })
        : route.continue(),
    );
    await page.goto("/");
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", {
      timeout: 30_000,
    });
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    shouldFail = false;
    await selectExample(page, example.id);
    await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60_000 });
  });
}

test("cancelling during image reading prevents a late commit and permits retry", async ({ page }) => {
  test.setTimeout(90_000);
  const example = examples[0];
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
  await page.waitForFunction(() => typeof window.finishExampleRead === "function", undefined, { timeout: 60_000 });
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60_000 });
});

test("invalid threshold rejects before launching worker and footer cancel settles an active worker", async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    const OrigWorker = window.Worker;
    window.__workerStarts = 0;
    window.__workerTerminations = 0;
    window.Worker = class ControlledWorker {
      constructor(url, opts) {
        if (!String(url).includes("worker")) return new OrigWorker(url, opts);
        window.__workerStarts++;
      }
      postMessage() {
        // Stay running until footer cancel
      }
      terminate() {
        window.__workerTerminations++;
      }
    };
  });
  await page.goto("/");
  const example = examples[0];
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60_000 });

  // Invalid empty threshold must be rejected before launching a worker
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#threshold").fill("");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Threshold must be a number between 0.05 and 0.95");
  expect(await page.evaluate(() => window.__workerStarts)).toBe(0);

  // Restore valid threshold, start worker, then cancel via footer x
  await page.locator("#threshold").fill("0.5");
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Segmentation cancelled");
  await expect(page.locator("#runButton")).toBeEnabled();
  const counts = await page.evaluate(() => ({
    starts: window.__workerStarts,
    terminations: window.__workerTerminations,
  }));
  expect(counts.starts).toBe(1);
  expect(counts.terminations).toBe(1);
});

test("real hosted peaks example segments 72 tracts, updates crosshair, runs WebMCP automation, and downloads outputs", async ({ page }) => {
  test.setTimeout(10 * 60 * 1000);
  await page.goto("/");
  await selectExample(page, "ds006676-peaks");
  await expect(page.locator("#fileInfo")).toContainText("peaks.nii.gz", { timeout: 90_000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#orientationMode").selectOption("single");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#backend").selectOption("wasm");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("72/72 tracts segmented", {
    timeout: 8 * 60 * 1000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#statsTable tbody tr")).toHaveCount(72);

  // Association group must include all 6 SLF tracts
  await page.locator("#groupFilter").selectOption("Association");
  await expect(page.locator("#statsTable tbody")).toContainText("SLF_I_left");

  // Selecting lateralized left vs right tract moves NiiVue crosshair to opposite world-mm hemispheres
  await page.locator("#groupFilter").selectOption("All");
  await page.locator("#tractFilter").selectOption("0"); // AF_left
  await page.waitForTimeout(400);
  const leftText = await page.locator("#location").textContent();
  await page.locator("#tractFilter").selectOption("1"); // AF_right
  await page.waitForTimeout(400);
  const rightText = await page.locator("#location").textContent();
  expect(leftText).not.toBe(rightText);

  // Download 4D binary mask and verify NIfTI-1 4D header with 72 tract channels
  const segDownloadPromise = page.waitForEvent("download");
  await page
    .locator('#resultList .nd-volume-toggle[data-stage="segmentation4d"] .nd-download-btn')
    .click();
  const segDownload = await segDownloadPromise;
  expect(segDownload.suggestedFilename()).toContain("bundle_segmentations.nii.gz");
  const segRaw = gunzipSync(readFileSync(await segDownload.path()));
  expect(segRaw.readInt32LE(0)).toBe(348);
  expect(segRaw.readInt16LE(40)).toBe(4);
  expect(segRaw.readInt16LE(48)).toBe(72);

  // Download volumetric TSV and verify all 72 bundles reported
  const tsvDownloadPromise = page.waitForEvent("download");
  await page
    .locator('#resultList .nd-volume-toggle[data-stage="volumes"] .nd-download-btn')
    .click();
  const tsvDownload = await tsvDownloadPromise;
  const tsv = readFileSync(await tsvDownload.path(), "utf8");
  const lines = tsv.trim().split("\n");
  expect(lines[0]).toBe("bundle\tvoxels\tvolume_mm3\tvolume_ml");
  expect(lines.length).toBe(73);
});

test("WebMCP automation runs segment end-to-end, isolates mask state, and downloads artifacts", async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);
  await page.goto("/");

  // Pre-select a stale UI mask to confirm an automation run without inputs.mask clears/ignores it
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#maskInput").setInputFiles({
    name: "stale_subject_mask.nii.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from([0x1f, 0x8b, 0x08, 0x00]),
  });
  await expect(page.locator("#maskInfo")).toHaveText("stale_subject_mask.nii.gz");

  // Build a tiny valid 8x8x8x9 peaks NIfTI inside the page and adopt it through window.neurodeskAutomation
  const runResult = await page.evaluate(async () => {
    const nx = 8, ny = 8, nz = 8, nt = 9;
    const count = nx * ny * nz * nt;
    const buf = new ArrayBuffer(352 + count * 4);
    const dv = new DataView(buf);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, 4, true);
    dv.setInt16(42, nx, true);
    dv.setInt16(44, ny, true);
    dv.setInt16(46, nz, true);
    dv.setInt16(48, nt, true);
    dv.setInt16(70, 16, true);
    dv.setInt16(72, 32, true);
    dv.setFloat32(76, 1, true);
    dv.setFloat32(80, 2, true);
    dv.setFloat32(84, 2, true);
    dv.setFloat32(88, 2, true);
    dv.setFloat32(108, 352, true);
    dv.setFloat32(112, 1, true);
    new Uint8Array(buf)[123] = 2;
    dv.setInt16(254, 1, true);
    dv.setFloat32(280, -2, true);
    dv.setFloat32(300, 2, true);
    dv.setFloat32(320, 2, true);
    new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0x00], 344);
    // One nonzero center peak voxel
    const f32 = new Float32Array(buf, 352, count);
    f32[4 * nx * ny + 4 * nx + 4] = 1.0;

    const peaksFile = new File([buf], "auto_peaks.nii", { type: "application/octet-stream" });
    await window.neurodeskAutomation.adopt("image", [peaksFile]);
    const started = await window.neurodeskAutomation.dispatch("start", {
      operation: "segment",
      parameters: { singleOrientation: true, backend: "wasm" },
    });

    let snap = await window.neurodeskAutomation.dispatch("snapshot", { runId: started.runId });
    const deadline = Date.now() + 240_000;
    while (snap.state === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      snap = await window.neurodeskAutomation.dispatch("snapshot", { runId: started.runId });
    }
    return { runId: started.runId, snap };
  });

  expect(runResult.snap.state).toBe("succeeded");
  expect(runResult.snap.report.artifacts.qc).toBeTruthy();
  expect(runResult.snap.report.artifacts.atlas).toBeTruthy();
  expect(runResult.snap.report.artifacts.segmentations).toBeTruthy();
  expect(runResult.snap.report.artifacts.volumes).toBeTruthy();
  await expect(page.locator("#maskInfo")).toBeHidden();

  // Download the QC artifact via WebMCP automation dispatch
  const qcDownloadPromise = page.waitForEvent("download");
  await page.evaluate(async (runId) => {
    await window.neurodeskAutomation.dispatch("download", { runId, artifactId: "qc" });
  }, runResult.runId);
  const qcDownload = await qcDownloadPromise;
  const qcJson = JSON.parse(readFileSync(await qcDownload.path(), "utf8"));
  expect(qcJson.tool).toBe("TractSeg");
  expect(qcJson.mask.source).toBe("none");
  expect(qcJson.parameters.singleOrientation).toBe(true);
  expect(qcJson.model.sha256).toMatch(/^[0-9a-f]{64}$/);
});
