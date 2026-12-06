// Browser tests for the SamSrf interactive inspection workspace:
// fresh-run inspection (observed vs. predicted BOLD, 2D pRF heatmap, scatter plots, CSV export),
// saved archive reload (maps-only -> attach runs -> full time-series replay), two-result comparison,
// CF target-vs-peak-seed inspection, and 3D surface click picking.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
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

function prfCourses(aperturesMat) {
  const ap = samsrf.readApertures(aperturesMat, "mat");
  try {
    const xy = ap.scaledXy(1);
    const kernel = samsrf.hrf.spmCanonical(1);
    const make = (params, seed) => {
      const rfp = samsrf.prfProfile("@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)", params, xy);
      const raw = samsrf.predictTimecourse(rfp, ap);
      const conv = samsrf.hrf.convolve(raw, kernel, 1);
      return Array.from(conv, (v, t) => 2 * v + 1 + 0.04 * Math.sin(t * 1.9 + seed));
    };
    return [
      make([0.25, 0, 0.35], 1),
      make([-0.25, 0.2, 0.45], 2),
      make([0, -0.3, 0.3], 3),
      Array.from({ length: ap.volumes }, (_, t) => Math.cos(t * 2.3)),
    ];
  } finally {
    ap.free();
  }
}

const payload = (name, buffer) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(buffer) });

test("fresh forward pRF fit opens in Inspect with observed vs. predicted time series, 2D profile, scatter, and CSV export", async ({ page }) => {
  const apMat = syntheticBars();
  const runBytes = giftiRun(prfCourses(apMat));
  const model = {
    Name: "InspectPRF", TR: 1, Scaling_Factor: 1, Hrf: 0, Aperture_File: "aps",
    Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    Param_Names: ["x0", "y0", "Sigma"], Scaled_Param: [1, 1, 1], Only_Positive: [0, 0, 1],
    Param1: [-0.5, 0, 0.5], Param2: [-0.5, 0, 0.5], Param3: [0.3, 0.5], Fine_Fit_Threshold: 0,
  };

  await page.goto("/");
  await page.locator("#analysis").selectOption("prf");
  await page.locator("#modelInput").setInputFiles(payload("model.json", JSON.stringify(model)));
  await page.locator("#runsInput").setInputFiles([payload("lh_run1.gii", runBytes), payload("aps.mat", apMat)]);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("pRF maps ready");

  // Open Inspect via the toolbar tab.
  await page.locator('[data-view="inspect"]').click();
  await expect(page.locator("#inspectReport")).toBeVisible();
  await expect(page.locator("#inspectLead")).toContainText("lh_InspectPRF");
  await expect(page.locator("#inspectNotes")).toContainText("Exact forward pRF replay");
  await expect(page.locator("#inspectCharts svg path.nd-chart-range")).toHaveCount(1);
  await expect(page.locator("#inspectCharts svg path.nd-chart-median")).toHaveCount(1);
  await expect(page.locator("#inspectCharts svg.nd-chart")).toHaveCount(3);
  await expect(page.locator("#inspectTable")).toContainText("Replayed trace r²");

  // Switch comparison plots and download the time series CSV.
  await page.locator("#inspectComparison").selectOption("ecc-size");
  await expect(page.locator("#inspectCharts")).toContainText("Eccentricity vs.");
  const csvDownload = page.waitForEvent("download");
  await page.locator("#downloadTimecourse").click();
  const csvFile = await csvDownload;
  expect(csvFile.suggestedFilename()).toMatch(/^lh_InspectPRF_v\d+_timeseries\.csv$/);
  const csvText = readFileSync(await csvFile.path(), "utf8");
  expect(csvText.split("\n")[0]).toBe("time_s,observed,predicted,residual");
  expect(csvText.trim().split("\n")).toHaveLength(25);

  // Download the ZIP, reload a clean page, inspect maps-only, then attach runs + apertures to restore time series.
  const zipDownload = page.waitForEvent("download");
  await page.locator("#downloadAll").click();
  const zipPath = await (await zipDownload).path();
  const zipBytes = readFileSync(zipPath);

  await page.goto("/");
  await page.locator("#inspectSection > summary").click();
  await page.locator("#resultsInput").setInputFiles(payload("lh_InspectPRF_maps.zip", zipBytes));
  await expect(page.locator("#inspectReport")).toBeVisible();
  await expect(page.locator("#inspectLead")).toContainText("lh_InspectPRF");
  await expect(page.locator("#inspectNotes")).toContainText("Load the original functional runs");
  await expect(page.locator("#downloadTimecourse")).toBeDisabled();

  // Attaching an opposite-hemisphere run to LH saved results is refused cleanly (stays maps-only).
  await page.locator("#runsInput").setInputFiles([payload("rh_run1.gii", runBytes), payload("aps.mat", apMat)]);
  await expect(page.locator("#statusText")).toContainText("Runs are rh, but lh_InspectPRF is lh", { timeout: 15000 });
  await expect(page.locator("#downloadTimecourse")).toBeDisabled();

  // Attach original matching runs + apertures without re-running the fit.
  await page.locator("#runsInput").setInputFiles([payload("lh_run1.gii", runBytes), payload("aps.mat", apMat)]);
  await expect(page.locator("#inspectNotes")).toContainText("Exact forward pRF replay", { timeout: 15000 });
  await expect(page.locator("#downloadTimecourse")).toBeEnabled();
  await expect(page.locator("#inspectCharts svg path.nd-chart-median")).toHaveCount(1);

  // Compare with a second result set.
  await page.locator("#compareInput").setInputFiles(payload("lh_InspectPRF_maps.zip", zipBytes));
  await expect(page.locator("#inspectComparison")).toHaveValue("compare-results");
  await expect(page.locator("#inspectCharts")).toContainText("MAE = 0");
  await expect(page.locator("#inspectCharts .nd-chart-level")).toHaveCount(1);

  // Corrupt ZIP reports an error without crashing.
  await page.locator("#resultsInput").setInputFiles(payload("corrupt.zip", "not a zip"));
  await expect(page.locator("#statusText")).toContainText("not a valid ZIP archive");

  // Clear inputs resets Inspect cleanly.
  await page.getByRole("button", { name: "Clear inputs", exact: true }).click();
  await expect(page.locator("#vertexInput")).toBeDisabled();
  await expect(page.locator("#openInspectBtn")).toBeDisabled();
});

test("connective fields inspection plots target vs. peak seed Vx and seed profile in template space", async ({ page }) => {
  const volumes = 24;
  const seed0 = Array.from({ length: volumes }, (_, t) => Math.cos(t * 0.9));
  const seed1 = Array.from({ length: volumes }, (_, t) => Math.sin(t * 1.5));
  const target = Array.from({ length: volumes }, (_, t) => 0.85 * seed1[t] + 0.05 * Math.cos(t * 2.3));
  const runBytes = giftiRun([seed0, seed1, target]);
  // Benson template GIfTI has 3 arrays: polar (degrees), eccentricity, ROI.
  const benson = giftiRun([[45, 135, 0], [1.5, 4.0, 0], [1, 1, 0]]);
  const label = (vertices) => `#!ascii label\n${vertices.length}\n${vertices.map((v) => `${v} 0 0 0 0`).join("\n")}\n`;
  const area = freeSurferCurv([1.0, 1.0, 1.0]);
  const model = { Name: "CF_Inspect", SeedRoi: "lh.seed", Template: "lh_benson", Fit_pRF: -1, Global_Signal_Correction: false };

  await page.goto("/");
  await page.locator("#analysis").selectOption("cf");
  await page.locator("#modelInput").setInputFiles(payload("cf.json", JSON.stringify(model)));
  await page.locator("#runsInput").setInputFiles([
    payload("lh_run.gii", runBytes),
    payload("lh.roi.label", label([2])),
    payload("lh.seed.label", label([0, 1])),
    payload("lh_benson.gii", benson),
    payload("lh.area", area),
  ]);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Connective field maps ready");

  await page.locator('[data-view="inspect"]').click();
  await expect(page.locator("#inspectReport")).toBeVisible();
  await expect(page.locator("#inspectLead")).toContainText("Vertex 2 (MATLAB #3)");
  await expect(page.locator("#inspectLead")).toContainText("Peak seed Vx = 2");
  await expect(page.locator("#inspectNotes")).toContainText("Target vs. peak seed Vx=2");
  await expect(page.locator("#inspectCharts")).toContainText("2 seed vertices in template visual space");
  await expect(page.locator("#inspectTable")).toContainText("Seed template");
  await expect(page.locator("#inspectTable")).toContainText("Pairwise trace r²");
});

test("clicking the 3D surface picks a vertex and highlights it in the viewer and Inspect panel", async ({ page }) => {
  const apMat = syntheticBars();
  const runBytes = giftiRun(prfCourses(apMat));
  // Tetrahedron scaled cleanly in view so the centre of the canvas hits the mesh.
  const mesh = freeSurferSurface([-40, -40, 0, 40, -40, 0, 0, 40, 0, 0, 0, 40], [0, 1, 2, 0, 2, 3, 0, 3, 1, 1, 3, 2]);
  const model = { Name: "PickTest", TR: 1, Scaling_Factor: 1, Hrf: 1, Aperture_File: "aps" };

  await page.goto("/");
  await page.locator("#analysis").selectOption("rc");
  await page.locator("#modelInput").setInputFiles(payload("rc.json", JSON.stringify(model)));
  await page.locator("#runsInput").setInputFiles([
    payload("lh_run.gii", runBytes),
    payload("aps.mat", apMat),
    payload("lh.inflated", mesh),
  ]);
  await expect(page.locator(".nd-viewer-empty")).toBeHidden();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Reverse-correlation maps ready");

  // Click the centre of the canvas (no drag) to pick a vertex on the mesh.
  const box = await page.locator("#gl1").boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator("#location")).toContainText(/Vertex [0-3] \(MATLAB #[1-4]\)/, { timeout: 10000 });
  // Clicking an incompatible opposite-hemisphere preview surface must not pick a result vertex.
  await page.locator("#runsInput").setInputFiles(payload("rh.inflated", mesh));
  await expect(page.locator("#statusText")).toContainText("rh.inflated is rh");
  await page.locator("#location").evaluate((el) => { el.textContent = "unchanged"; });
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(300);
  await expect(page.locator("#location")).toHaveText("unchanged");
});
