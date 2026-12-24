import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { writeHarmonizedNifti } from "@neurodesk/lst-ai/nifti";
import { selectExample } from "../../../test-utils/load-example.mjs";

const exampleManifest = JSON.parse(await readFile(new URL("../examples.json", import.meta.url), "utf8"));

test("loads the hosted paired T1 and FLAIR example and preserves settings across disclosure", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();

  const selector = page.locator("select[data-neurodesk-example]");
  await expect(selector).toBeVisible();
  await selectExample(page, "ms-t1-flair");

  await expect(page.locator("#fileInfo")).toContainText("MSLesSeg_P57_T1_FLAIR.nii.gz", { timeout: 60000 });
  await expect(page.locator("#t1Info")).toContainText("MSLesSeg_P57_T1_T1.nii.gz", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Open Advanced settings, modify values, collapse, reopen, and verify persistence.
  const adv = page.locator("#advancedSettings");
  await adv.locator("summary").click();
  await page.locator("#modelMode").selectOption("fast");
  await page.locator("#annotateMode").selectOption("synthseg");
  await page.locator("#skullStripped").check();
  await page.locator("#thresholdInput").fill("0.6");
  await adv.locator("summary").click();
  await adv.locator("summary").click();
  await expect(page.locator("#modelMode")).toHaveValue("fast");
  await expect(page.locator("#annotateMode")).toHaveValue("synthseg");
  await expect(page.locator("#skullStripped")).toBeChecked();
  await expect(page.locator("#thresholdInput")).toHaveValue("0.6");
});

test("reports download failure and succeeds on retry", async ({ page }) => {
  let shouldFail = true;
  await page.context().route(exampleManifest[0].files[0].url, (route) => {
    if (shouldFail) {
      return route.fulfill({ status: 404, body: "Not found" });
    }
    return route.continue();
  });

  await page.goto("/");
  const selector = page.locator("select[data-neurodesk-example]");
  await selector.selectOption("ms-t1-flair");
  await expect(page.locator("#statusText")).toHaveClass(/error/, { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeDisabled();

  // Retry succeeds once the host responds
  shouldFail = false;
  await selectExample(page, "ms-t1-flair");
  await expect(page.locator("#fileInfo")).toContainText("MSLesSeg_P57_T1_FLAIR.nii.gz", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("displays McDonald regions, lesion stats, navigator, overlay toggle, cancel, and downloads", async ({ page }) => {
  const dims = [8, 8, 8];
  const affine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  const maskData = new Uint8Array(512);
  const annData = new Uint8Array(512);
  const probData = new Float32Array(512).fill(0.001); // sub-threshold sigmoid background
  maskData[2 + 8 * (2 + 8 * 2)] = 1;
  annData[2 + 8 * (2 + 8 * 2)] = 1; // Periventricular
  probData[2 + 8 * (2 + 8 * 2)] = 0.92;
  maskData[5 + 8 * (5 + 8 * 5)] = 1;
  annData[5 + 8 * (5 + 8 * 5)] = 4; // Infratentorial
  probData[5 + 8 * (5 + 8 * 5)] = 0.88;

  const maskBytes = Array.from(new Uint8Array(writeHarmonizedNifti({ data: maskData, dims, affine }, "mock mask")));
  const annBytes = Array.from(new Uint8Array(writeHarmonizedNifti({ data: annData, dims, affine }, "mock ann")));
  const probBytes = Array.from(new Uint8Array(writeHarmonizedNifti({ data: probData, dims, affine }, "mock prob")));

  await page.addInitScript(({ maskBytes: mb, annBytes: ab, probBytes: pb }) => {
    const NativeWorker = window.Worker;
    let mode = "complete";
    window.__setMockWorkerMode = (m) => { mode = m; };
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        if (String(url).includes("worker")) {
          super("data:text/javascript,", options);
          this._mocked = true;
        } else {
          super(url, options);
        }
      }
      postMessage() {
        if (!this._mocked) return super.postMessage(...arguments);
        if (mode === "hang") {
          setTimeout(() => this.onmessage?.({ data: { type: "progress", value: 0.3, message: "Extracting brain mask…" } }), 20);
          return;
        }
        setTimeout(() => {
          this.onmessage?.({ data: { type: "progress", value: 0.5, message: "Segmenting lesions…" } });
          setTimeout(() => {
            this.onmessage?.({
              data: {
                type: "result",
                mask: new Uint8Array(mb).buffer,
                annotated: new Uint8Array(ab).buffer,
                probability: new Uint8Array(pb).buffer,
                modelProbabilities: [],
                statsCsv: "Num_Lesions,Num_Vox,Lesion_Volume\n2,2,2.0000\n",
                annotatedStatsCsv: "Region,Num_Lesions,Num_Vox,Lesion_Volume\nPeriventricular,1,1,1.0000\nJuxtacortical,0,0,0.0000\nSubcortical,0,0,0.0000\nInfratentorial,1,1,1.0000\n",
                tsv: "lesion\tregion\tvoxels\tvolume_ml\tx_mm\ty_mm\tz_mm\n1\tPeriventricular\t1\t0.0010\t2.00\t2.00\t2.00\n2\tInfratentorial\t1\t0.0010\t5.00\t5.00\t5.00\n",
                summary: {
                  count: 2,
                  totalMl: 0.002,
                  maskVoxels: 2,
                  regions: [
                    { id: 1, key: "periventricular", region: "Periventricular", short: "PV", numLesions: 1, numVox: 1, volumeMm3: 1, volumeMl: 0.001 },
                    { id: 2, key: "juxtacortical", region: "Juxtacortical", short: "JC", numLesions: 0, numVox: 0, volumeMm3: 0, volumeMl: 0 },
                    { id: 3, key: "subcortical", region: "Subcortical", short: "SC", numLesions: 0, numVox: 0, volumeMm3: 0, volumeMl: 0 },
                    { id: 4, key: "infratentorial", region: "Infratentorial", short: "IT", numLesions: 1, numVox: 1, volumeMm3: 1, volumeMl: 0.001 },
                  ],
                },
                lesions: [
                  { ml: 0.001, region: "Periventricular", regionId: 1, world: [2, 2, 2] },
                  { ml: 0.001, region: "Infratentorial", regionId: 4, world: [5, 5, 5] },
                ],
                provenance: { backend: "wasm", seconds: 0.1, models: [{ variant: "mdlB" }] },
              },
            });
          }, 30);
        }, 20);
      }
    };
  }, { maskBytes, annBytes, probBytes });

  await page.goto("/");
  await page.locator("#imageInput").setInputFiles({ name: "sub-01_FLAIR.nii", mimeType: "application/octet-stream", buffer: Buffer.from(maskBytes) });
  await expect(page.locator("#fileInfo")).toContainText("sub-01_FLAIR.nii");
  await page.locator("#t1Input").setInputFiles({ name: "sub-01_T1w.nii", mimeType: "application/octet-stream", buffer: Buffer.from(maskBytes) });
  await expect(page.locator("#t1Info")).toContainText("sub-01_T1w.nii");

  // Exercise cancellation first
  await page.evaluate(() => window.__setMockWorkerMode("hang"));
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#runButton")).toBeEnabled();

  // Exercise full completion, legend, lesion stepping, overlay toggle, and download
  await page.evaluate(() => window.__setMockWorkerMode("complete"));
  await page.locator("#runButton").click();
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#regionLegend")).toBeVisible();
  await expect(page.locator("#lesionStats")).toContainText("Periventricular");
  await expect(page.locator("#lesionStats")).toContainText("Infratentorial");

  // Step through lesions
  await page.getByRole("button", { name: "Next lesion" }).click();
  await expect(page.locator(".nd-viewer-label")).toContainText("Lesion 1 of 2");
  await expect(page.locator(".nd-viewer-label")).toContainText("Periventricular");
  await page.getByRole("button", { name: "Next lesion" }).click();
  await expect(page.locator(".nd-viewer-label")).toContainText("Lesion 2 of 2");
  await expect(page.locator(".nd-viewer-label")).toContainText("Infratentorial");

  // Toggle overlay visibility
  const overlayBtn = page.getByRole("button", { name: "Overlay", exact: true });
  await expect(overlayBtn).toHaveAttribute("aria-pressed", "true");
  await overlayBtn.click();
  await expect(overlayBtn).toHaveAttribute("aria-pressed", "false");
  await overlayBtn.click();
  await expect(overlayBtn).toHaveAttribute("aria-pressed", "true");

  // Switch to lesion probability overlay and verify sub-threshold 0.001 background stays transparent
  const probViewBtn = page.locator('#resultList .nd-volume-toggle[data-stage="probability"] .nd-view-btn');
  await probViewBtn.click();
  await expect(probViewBtn).toHaveClass(/active/);

  async function measureProbabilityCanvas() {
    const png = await page.locator("#gl1").screenshot();
    return page.evaluate(async (bytes) => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const total = canvas.width * canvas.height;
      let orangeBoxPixels = 0;
      let brightLesionPixels = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        // Low-warm orange flood (e.g. rgb(180, 90, 0)) appears across the FOV if calMin defaults to 0
        if (r > 120 && g > 40 && g < 160 && b < 40) orangeBoxPixels++;
        // High-probability lesion voxels (0.88-0.92) map to bright yellow-white in the warm colormap
        if (r > 200 && g > 180) brightLesionPixels++;
      }
      return { total, orangeRatio: orangeBoxPixels / total, brightLesionPixels };
    }, Array.from(png));
  }

  await expect.poll(async () => (await measureProbabilityCanvas()).brightLesionPixels, { timeout: 10000 }).toBeGreaterThan(0);
  const beforeToggle = await measureProbabilityCanvas();
  expect(beforeToggle.orangeRatio).toBeLessThan(0.02);

  // Toggling overlay off and back on preserves calMin transparency
  await overlayBtn.click();
  await expect(overlayBtn).toHaveAttribute("aria-pressed", "false");
  await overlayBtn.click();
  await expect(overlayBtn).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await measureProbabilityCanvas()).brightLesionPixels, { timeout: 10000 }).toBeGreaterThan(0);
  const afterToggle = await measureProbabilityCanvas();
  expect(afterToggle.orangeRatio).toBeLessThan(0.02);

  // Download the annotated mask
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="annotated"] .nd-download-btn').click(),
  ]);
  expect(download.suggestedFilename()).toBe("sub-01_FLAIR_space-flair_desc-annotated_seg-lst.nii");
});
