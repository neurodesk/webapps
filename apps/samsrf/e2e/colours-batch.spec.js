// End-to-end browser tests for SamSrf customisable viewer colour-scale bounds (clamping,
// persistence, independent per-map scales, hidden on Polar angle) and in-browser batch
// analyses (multi-session discovery, session grouping toggle, sequential execution,
// per-job failure isolation, View in viewer, and flat batch ZIP export with batch_summary.json).
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import * as samsrf from "@neurodesk/samsrf/node";
import { freeSurferCurv, freeSurferSurface, giftiRun, matFile } from "../../../packages/samsrf/test/fixtures.js";

function syntheticBars(height = 4, width = 4, volumes = 24) {
  const movie = new Array(height * width * volumes).fill(0);
  for (let t = 0; t < volumes; t += 1) {
    const bar = t % (width + 1);
    for (let y = 0; y < height; y += 1) {
      if (bar < width) movie[y + height * (bar + width * t)] = 1;
    }
  }
  return matFile({ ApFrm: { dims: [height, width, volumes], data: movie } });
}

function buildSurfaceDataset(aperturesMat, scale = 1) {
  const ap = samsrf.readApertures(aperturesMat, "mat");
  try {
    const xy = ap.scaledXy(scale);
    const kernel = samsrf.hrf.spmCanonical(1);
    const synth = (params, seed) => {
      const rfp = samsrf.prfProfile("@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)", params, xy);
      const raw = samsrf.predictTimecourse(rfp, ap);
      const conv = samsrf.hrf.convolve(raw, kernel, 1);
      return Array.from(conv, (v, t) => 200 + 20 * v + 0.05 * Math.sin(t * 1.3 + seed));
    };
    const courses = [
      synth([0.1 * scale, 0, 0.35 * scale], 1), // low eccentricity (~0.1 * scale)
      synth([0.45 * scale, 0, 0.35 * scale], 2), // mid eccentricity (~0.45 * scale)
      synth([0.85 * scale, 0.2 * scale, 0.4 * scale], 3), // high eccentricity (~0.87 * scale)
      synth([0.3 * scale, -0.3 * scale, 0.3 * scale], 4),
    ];
    const mesh = freeSurferSurface(
      [-10, 0, 0, 0, 10, 0, -5, -10, 0, -5, 0, 12],
      [0, 1, 2, 0, 1, 3, 1, 2, 3, 0, 2, 3],
    );
    return {
      run: giftiRun(courses),
      mesh,
      curv: freeSurferCurv([-0.3, 0.3, -0.2, 0.2]),
    };
  } finally {
    ap.free();
  }
}

function tinyFastModel(scalingFactor = 10) {
  return {
    Name: "FastGauss",
    TR: 1,
    Scaling_Factor: scalingFactor,
    Hrf: 0,
    Aperture_File: "aps_Bars",
    Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    Param_Names: ["x0", "y0", "Sigma"],
    Scaled_Param: [1, 1, 1],
    Only_Positive: [0, 0, 1],
    Polar_Search_Space: true,
    Param1: [0, 90, 180, 270],
    Param2: [0.1 * scalingFactor, 0.45 * scalingFactor, 0.85 * scalingFactor],
    Param3: [0.35 * scalingFactor],
    Coarse_Fit_Only: true,
    Fine_Fit_Threshold: 0.01,
  };
}

/** Dispatches a synthetic folder file list (with webkitRelativePath) into a directory <input>. */
async function setFolderInput(page, selector, entries) {
  const serialized = entries.map(({ relPath, bytes, mimeType = "application/octet-stream" }) => ({
    relPath,
    name: relPath.split("/").pop(),
    mimeType,
    b64: Buffer.from(bytes).toString("base64"),
  }));
  await page.evaluate(({ selector: sel, items }) => {
    const input = document.querySelector(sel);
    const dt = new DataTransfer();
    for (const item of items) {
      const bin = atob(item.b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      const file = new File([arr], item.name, { type: item.mimeType });
      Object.defineProperty(file, "webkitRelativePath", { value: item.relPath, configurable: true });
      dt.items.add(file);
    }
    Object.defineProperty(input, "files", { value: dt.files, configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, { selector, items: serialized });
}

test("custom viewer colour-scale bounds clamp scalar maps, hide on Polar, validate, and persist across reload", async ({ page }) => {
  const apMat = syntheticBars();
  const data = buildSurfaceDataset(apMat, 10);
  const model = tinyFastModel(10);

  await page.goto("/");
  await page.locator("#runsInput").setInputFiles([
    { name: "lh_run1.gii", mimeType: "application/octet-stream", buffer: Buffer.from(data.run) },
    { name: "aps_Bars.mat", mimeType: "application/octet-stream", buffer: Buffer.from(apMat) },
    { name: "lh.inflated", mimeType: "application/octet-stream", buffer: Buffer.from(data.mesh) },
    { name: "lh.curv", mimeType: "application/octet-stream", buffer: Buffer.from(data.curv) },
    { name: "model.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(model)) },
  ]);

  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("pRF maps ready", { timeout: 30_000 });

  // Open Colours section: Polar angle is shown first so linear scale controls stay hidden.
  await page.locator("#colourSection > summary").click();
  await expect(page.locator("#scaleField")).toBeHidden();

  // Switch to Eccentricity map: scale controls appear with automatic placeholders (0 and 10).
  await page.locator('#resultList .nd-volume-toggle:has-text("Eccentricity") .nd-view-btn').click();
  await expect(page.locator("#scaleField")).toBeVisible();
  await expect(page.locator("#scaleMapName")).toHaveText("Eccentricity");
  await expect(page.locator("#scaleMin")).toHaveAttribute("placeholder", "0");
  await expect(page.locator("#scaleMax")).toHaveAttribute("placeholder", "10");

  // Set custom [2, 6] bounds -> values below 2° and above 6° clamp to scheme ends and show in legend/location.
  await page.locator("#scaleMin").fill("2");
  await page.locator("#scaleMin").dispatchEvent("change");
  await page.locator("#scaleMax").fill("6");
  await page.locator("#scaleMax").dispatchEvent("change");

  await expect(page.locator("#colourLegend")).toContainText("Custom range");
  await expect(page.locator("#colourLegend .nd-viewer-legend-ticks")).toContainText("2°");
  await expect(page.locator("#colourLegend .nd-viewer-legend-ticks")).toContainText("6°");
  await expect(page.locator("#location")).toContainText("2 to 6 (custom");

  // Invalid inverted range (min >= max) is rejected and preserves previous valid rendering.
  await page.locator("#scaleMin").fill("8");
  await page.locator("#scaleMin").dispatchEvent("change");
  await expect(page.locator("#scaleHint")).toContainText("Upper bound must exceed lower bound");
  await expect(page.locator("#location")).toContainText("2 to 6 (custom");

  // Restore valid min=2, switch to R² -> independent empty scale inputs.
  await page.locator("#scaleMin").fill("2");
  await page.locator("#scaleMin").dispatchEvent("change");
  await page.locator('#resultList .nd-volume-toggle:has-text("R²") .nd-view-btn').click();
  await expect(page.locator("#scaleMapName")).toHaveText("R²");
  await expect(page.locator("#scaleMin")).toHaveValue("");
  await expect(page.locator("#scaleMax")).toHaveValue("");

  // Switch back to Eccentricity -> persisted 2 and 6 return, and survive page reload via localStorage.
  await page.locator('#resultList .nd-volume-toggle:has-text("Eccentricity") .nd-view-btn').click();
  await expect(page.locator("#scaleMin")).toHaveValue("2");
  await expect(page.locator("#scaleMax")).toHaveValue("6");

  await page.reload();
  const savedRaw = await page.evaluate(() => localStorage.getItem("neurodesk.samsrf.colours.v1"));
  const saved = JSON.parse(savedRaw);
  expect(saved.colour_scale.eccentricity).toEqual([2, 6]);
});

test("in-browser batch discovers multi-session study folders, runs sequentially, isolates failures, views results, and exports flat ZIP", async ({ page }) => {
  const apMat = syntheticBars();
  const data = buildSurfaceDataset(apMat, 10);
  const model = tinyFastModel(10);

  await page.goto("/");
  await page.locator("#batchSection > summary").click();

  await setFolderInput(page, "#batchFolderInput", [
    { relPath: "study/dataset_description.json", bytes: new TextEncoder().encode("{}"), mimeType: "application/json" },
    { relPath: "study/aps_Bars.mat", bytes: apMat },
    { relPath: "study/model.json", bytes: new TextEncoder().encode(JSON.stringify(model)), mimeType: "application/json" },
    { relPath: "study/sub-01/ses-01/func/lh_run1.gii", bytes: data.run },
    { relPath: "study/sub-01/ses-02/func/lh_run1.gii", bytes: data.run },
    { relPath: "study/sub-01/surf/lh.inflated", bytes: data.mesh },
    { relPath: "study/sub-02/lh_run1.gii", bytes: data.run },
    { relPath: "study/sub-02/lh.inflated", bytes: data.mesh },
  ]);

  // Multi-session dropdown appears: default per-session has 3 jobs; combine-sessions has 2 jobs.
  await expect(page.locator("#batchSessionModeField")).toBeVisible();
  await expect(page.locator("#batchQueue .nd-volume-toggle")).toHaveCount(3);
  await expect(page.locator("#runBatchBtn")).toHaveText("Run batch (3)");

  await page.locator("#batchSessionMode").selectOption("combine-sessions");
  await expect(page.locator("#batchQueue .nd-volume-toggle")).toHaveCount(2);
  await expect(page.locator("#runBatchBtn")).toHaveText("Run batch (2)");

  // Run the 2-job batch and wait for completion.
  await page.locator("#runBatchBtn").click();
  await expect(page.locator("#statusText")).toContainText("Batch complete (2 jobs)", { timeout: 60_000 });
  await expect(page.locator('#batchQueue [data-batch-job="sub-01"]')).toContainText("done");
  await expect(page.locator('#batchQueue [data-batch-job="sub-02"]')).toContainText("done");

  // Click View on sub-02 (using distinct accessible name) -> loads sub-02's maps, surface, and time series.
  await page.getByRole("button", { name: "View sub-02" }).click();
  await expect(page.locator("#colourLegend")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("#location")).toContainText("Polar angle", { timeout: 15_000 });
  await expect(page.locator("#openInspectBtn")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Download sub-02" })).toBeEnabled();

  // Open Inspect and verify sub-02's time series attached cleanly.
  await page.locator("#openInspectBtn").click();
  await expect(page.locator("#inspectReport")).toBeVisible();
  await expect(page.locator("#inspectReport")).toContainText("Observed vs. predicted time series", { timeout: 15_000 });

  // Download combined batch ZIP and verify flat <jobId>/<file> + batch_summary.json layout (no nested ZIPs).
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#downloadBatchBtn").click(),
  ]);
  expect(download.suggestedFilename()).toBe("samsrf_batch_results.zip");
  const zipPath = await download.path();
  const entries = unzipSync(readFileSync(zipPath));
  const names = Object.keys(entries);
  expect(names).toContain("batch_summary.json");
  expect(names.some((n) => n.startsWith("sub-01/") && n.endsWith("_provenance.json"))).toBe(true);
  expect(names.some((n) => n.startsWith("sub-02/") && n.endsWith("_provenance.json"))).toBe(true);
  expect(names.some((n) => n.endsWith(".zip"))).toBe(false);
  const summary = JSON.parse(new TextDecoder().decode(entries["batch_summary.json"]));
  expect(summary.counts.completed).toBe(2);
  expect(summary.counts.failed).toBe(0);
  expect(summary.jobs[0].runConfig?.analysis).toBe("prf");

  // Removing sub-01 dynamically updates batch_summary.json on re-download.
  await page.getByRole("button", { name: "Remove sub-01 from batch" }).click();
  const [trimmedDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#downloadBatchBtn").click(),
  ]);
  const trimmedEntries = unzipSync(readFileSync(await trimmedDownload.path()));
  const trimmedSummary = JSON.parse(new TextDecoder().decode(trimmedEntries["batch_summary.json"]));
  expect(trimmedSummary.jobs.map((j) => j.id)).toEqual(["sub-02"]);
  expect(Object.keys(trimmedEntries).some((n) => n.startsWith("sub-01/"))).toBe(false);

  // Verify per-job failure isolation AND no input leak from View into remaining jobs.
  const v1Label = new TextEncoder().encode("#!ascii label\n2\n0 0 0 0 0\n1 0 0 0 0\n");
  await page.locator("#clearBatchBtn").click();
  await setFolderInput(page, "#batchFolderInput", [
    { relPath: "study2/aps_Bars.mat", bytes: apMat },
    { relPath: "study2/model.json", bytes: new TextEncoder().encode(JSON.stringify(model)), mimeType: "application/json" },
    { relPath: "study2/sub-01/lh_run1.gii", bytes: data.run },
    { relPath: "study2/sub-01/lh.V1.label", bytes: v1Label },
    { relPath: "study2/sub-01/lh.inflated", bytes: data.mesh },
    { relPath: "study2/sub-02/lh_run1.gii", bytes: new TextEncoder().encode("not a valid gifti") },
  ]);
  await expect(page.locator("#runBatchBtn")).toHaveText("Run batch (2)");
  await page.locator("#runBatchBtn").click();
  await expect(page.locator("#statusText")).toContainText("Batch finished: 1 succeeded, 1 failed", { timeout: 45_000 });
  await expect(page.locator('#batchQueue [data-batch-job="sub-01"]')).toContainText("done");
  await expect(page.locator('#batchQueue [data-batch-job="sub-02"]')).toContainText("failed");

  // Viewing sub-01 (which has lh.V1.label) must not leak lh.V1.label into sub-02's inputPaths or summary.
  await page.getByRole("button", { name: "View sub-01" }).click();
  await expect(page.locator("#location")).toContainText("Polar angle", { timeout: 15_000 });
  const [isoDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#downloadBatchBtn").click(),
  ]);
  const isoEntries = unzipSync(readFileSync(await isoDownload.path()));
  const isoSummary = JSON.parse(new TextDecoder().decode(isoEntries["batch_summary.json"]));
  const sub02Summary = isoSummary.jobs.find((j) => j.id === "sub-02");
  expect(sub02Summary.sources?.roi).toBeUndefined();
  expect(sub02Summary.inputPaths?.roi).toBeUndefined();
});
