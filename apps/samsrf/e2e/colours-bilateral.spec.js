// End-to-end browser test for SamSrf customisable colour schemes, hemisphere-mirrored
// polar wheels, and bilateral cortical surfaces (LH + RH pairing, unequal vertex counts,
// bilateral cameras, split lh_*/rh_* GIfTI exports, and saved bilateral reload).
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

function makeLabel(indices) {
  const lines = ["#!ascii label", String(indices.length), ...indices.map((i) => `${i} 0 0 0 0`)];
  return new TextEncoder().encode(`${lines.join("\n")}\n`);
}

function buildBilateralData(aperturesMat) {
  const ap = samsrf.readApertures(aperturesMat, "mat");
  try {
    const xy = ap.scaledXy(1);
    const kernel = samsrf.hrf.spmCanonical(1);
    const synth = (params, seed) => {
      const rfp = samsrf.prfProfile("@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)", params, xy);
      const raw = samsrf.predictTimecourse(rfp, ap);
      const conv = samsrf.hrf.convolve(raw, kernel, 1);
      return Array.from(conv, (v, t) => 200 + 20 * v + 0.05 * Math.sin(t * 1.3 + seed));
    };
    // Unequal vertex counts: LH = 4 vertices, RH = 5 vertices.
    const lhCourses = [
      synth([0.3, 0, 0.35], 1), // right visual field (0°, contralateral for LH)
      synth([0, 0.35, 0.35], 2), // upper vertical (+90°)
      synth([0.25, -0.25, 0.4], 3),
      synth([0.1, 0.1, 0.3], 4),
    ];
    const rhCourses = [
      synth([-0.3, 0, 0.35], 5), // left visual field (180°, contralateral for RH)
      synth([0, 0.35, 0.35], 6), // upper vertical (+90°)
      synth([-0.25, -0.25, 0.4], 7),
      synth([-0.15, 0.2, 0.35], 8),
      synth([0, -0.3, 0.35], 9),
    ];
    const lhMesh = freeSurferSurface(
      [-10, 0, 0, 0, 10, 0, -5, -10, 0, -5, 0, 12],
      [0, 1, 2, 0, 1, 3, 1, 2, 3, 0, 2, 3],
    );
    const rhMesh = freeSurferSurface(
      [10, 0, 0, 0, 10, 0, 5, -10, 0, 5, 0, 12, 12, 4, 4],
      [0, 1, 2, 0, 1, 3, 1, 2, 3, 0, 3, 4],
    );
    return {
      lhRun: giftiRun(lhCourses),
      rhRun: giftiRun(rhCourses),
      lhMesh,
      rhMesh,
      lhCurv: freeSurferCurv([-0.3, 0.3, -0.2, 0.2]),
      rhCurv: freeSurferCurv([0.2, -0.2, 0.3, -0.3, 0.1]),
      lhLabel: makeLabel([0, 1, 2]),
      rhLabel: makeLabel([0, 1, 2, 3]),
    };
  } finally {
    ap.free();
  }
}

const payload = (name, buffer, mimeType = "application/octet-stream") => ({
  name,
  mimeType,
  buffer: Buffer.from(buffer),
});

test("bilateral surfaces, mirrored polar wheels, and custom colour schemes work end to end", async ({ page }) => {
  const apMat = syntheticBars();
  const data = buildBilateralData(apMat);
  const model = {
    Name: "BiPRF",
    TR: 1,
    Scaling_Factor: 1,
    Hrf: 0,
    Aperture_File: "aps",
    Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    Param_Names: ["x0", "y0", "Sigma"],
    Scaled_Param: [1, 1, 1],
    Only_Positive: [0, 0, 1],
    Param1: [-0.4, 0, 0.4],
    Param2: [-0.4, 0, 0.4],
    Param3: [0.35],
    Fine_Fit_Threshold: 0,
  };

  await page.goto("/");
  await page.locator("#runsInput").setInputFiles([
    payload("lh_uBars1.gii", data.lhRun),
    payload("rh_uBars1.gii", data.rhRun),
    payload("lh.inflated", data.lhMesh),
    payload("rh.inflated", data.rhMesh),
    payload("lh.curv", data.lhCurv),
    payload("rh.curv", data.rhCurv),
    payload("lh.V1.label", data.lhLabel, "text/plain"),
    payload("rh.V1.label", data.rhLabel, "text/plain"),
    payload("aps_Bars.mat", apMat),
    payload("BiPRF.json", new TextEncoder().encode(JSON.stringify(model)), "application/json"),
  ]);

  // Bilateral inputs detected; bilateral camera toolbar active.
  await expect(page.locator("#runsDrop")).toContainText("1 LH + 1 RH run (bilateral)");
  await expect(page.locator('[data-view="dorsal"]')).toBeVisible();
  await expect(page.locator('[data-view="left"]')).toBeVisible();
  await expect(page.locator('[data-view="right"]')).toBeVisible();
  await expect(page.locator('[data-view="medial"]')).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();

  // Connective fields remains single-hemisphere only.
  await page.locator("#analysis").selectOption("cf");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#runHint")).toContainText("single-hemisphere");
  await page.locator("#analysis").selectOption("prf");
  await page.locator("#modelInput").setInputFiles([
    payload("BiPRF.json", new TextEncoder().encode(JSON.stringify(model)), "application/json"),
  ]);
  await expect(page.locator("#runButton")).toBeEnabled();

  // Fit bilateral pRF model.
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("pRF maps ready", { timeout: 30_000 });

  // Output lists split LH and RH GIfTIs alongside bi lossless + provenance.
  await expect(page.locator("#resultList")).toContainText("Polar angle (LH)");
  await expect(page.locator("#resultList")).toContainText("Polar angle (RH)");

  // Default polar scheme is SamSrf -romao with bilateral mirrored LH / RH wheels in legend.
  const colormapSelect = page.locator('[data-nd-control="colormapSelect"]');
  await expect(colormapSelect).toHaveValue("romao");
  await expect(page.locator("#colourLegend")).toBeVisible();
  await expect(page.locator("#colourLegend")).toContainText("SamSrf RomaO (CVD-friendly) (reversed)");
  await expect(page.locator("#colourLegend")).toContainText("Mirrored LH / RH");
  await expect(page.locator("#colourLegend canvas")).toHaveCount(2);

  // Open Colours sidebar section and toggle hemisphere mirroring off/on.
  await page.locator("#colourSection > summary").click();
  await expect(page.locator("#reverseScheme")).toBeChecked();
  await expect(page.locator("#mirrorPolar")).toBeChecked();
  await page.locator("#mirrorPolar").uncheck();
  await expect(page.locator("#colourLegend")).toContainText("Unmirrored");
  await expect(page.locator("#colourLegend canvas")).toHaveCount(1);
  await page.locator("#mirrorPolar").check();
  await expect(page.locator("#colourLegend canvas")).toHaveCount(2);

  // Switch polar colormap to SurfAnnotate YBGR.
  await colormapSelect.selectOption("ybgr");
  await expect(page.locator("#colourLegend")).toContainText("YBGR polar");
  await expect(page.locator("#reverseScheme")).not.toBeChecked();

  // Load a custom CSV colour wheel.
  const customCsv = "R,G,B\n1,0,0\n0,1,0\n0,0,1\n1,0,0\n";
  await page.locator("#schemeInput").setInputFiles([
    payload("lab_wheel.csv", new TextEncoder().encode(customCsv), "text/csv"),
  ]);
  await expect(colormapSelect).toHaveValue("custom-lab_wheel");
  await expect(page.locator("#colourLegend")).toContainText("lab_wheel (custom)");

  // Save defaults JSON and verify it round-trips custom scheme + mirror flag.
  const [defaultsDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#saveColours").click(),
  ]);
  expect(defaultsDl.suggestedFilename()).toBe("SamSrf_defaults.json");
  const defaultsJson = JSON.parse(readFileSync(await defaultsDl.path(), "utf8"));
  expect(defaultsJson.def_cmap_angle).toBe("custom-lab_wheel");
  expect(defaultsJson.mirror_polar).toBe(true);
  expect(defaultsJson.custom_schemes["custom-lab_wheel"]).toBeTruthy();

  // Reset restores SamSrf defaults (-romao).
  await page.locator("#resetColours").click();
  await expect(colormapSelect).toHaveValue("romao");
  await expect(page.locator("#reverseScheme")).toBeChecked();

  // View Eccentricity map -> toolbar shows Fire and legend switches to horizontal colour bar.
  await page.locator('#resultList [data-stage$="_ecc.gii"] button', { hasText: "View" }).first().click();
  await expect(colormapSelect).toHaveValue("fire");
  await expect(page.locator("#colourLegend canvas.nd-viewer-legend-ramp")).toHaveCount(1);
  await expect(page.locator("#colourLegend .nd-viewer-legend-ticks")).toContainText("°");

  // Inspect shows LH / RH hemisphere-local 1-based indices and hides legend.
  await page.locator('[data-view="inspect"]').click();
  await expect(page.locator("#colourLegend")).toBeHidden();
  await page.locator("#inspectVertex").fill("1");
  await page.locator("#inspectVertex").dispatchEvent("change");
  await expect(page.locator("#inspectLead")).toContainText("LH #2");
  await page.locator("#inspectVertex").fill("5");
  await page.locator("#inspectVertex").dispatchEvent("change");
  await expect(page.locator("#inspectLead")).toContainText("RH #2");

  // Download bilateral ZIP and verify split GIfTIs + provenance nvertLh = 4.
  const [zipDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#downloadAll").click(),
  ]);
  const zipBuf = readFileSync(await zipDl.path());
  const archive = unzipSync(new Uint8Array(zipBuf));
  const names = Object.keys(archive);
  expect(names.some((n) => n.startsWith("lh_") && n.endsWith("_pol.gii"))).toBe(true);
  expect(names.some((n) => n.startsWith("rh_") && n.endsWith("_pol.gii"))).toBe(true);
  const provName = names.find((n) => n.endsWith("_provenance.json"));
  const prov = JSON.parse(new TextDecoder().decode(archive[provName]));
  expect(prov.options.hemisphere).toBe("bi");
  expect(prov.options.nvertLh).toBe(4);

  // Clear and reload saved bilateral ZIP + bilateral surfaces -> restores bilateral polar view.
  await page.locator('[data-view="posterior"]').click();
  await page.locator("#clearInputs").click();
  await page.locator("#runsInput").setInputFiles([
    payload("lh.inflated", data.lhMesh),
    payload("rh.inflated", data.rhMesh),
    payload(zipDl.suggestedFilename(), zipBuf, "application/zip"),
  ]);
  await expect(page.locator("#statusText")).toContainText("Loaded bi_BiPRF");
  await expect(page.locator("#colourLegend")).toBeVisible();
  await expect(page.locator("#colourLegend canvas")).toHaveCount(2);

  // Re-attach original bilateral runs + apertures + paired labels and verify RH time-series replay in Inspect.
  await page.locator("#runsInput").setInputFiles([
    payload("lh_uBars1.gii", data.lhRun),
    payload("rh_uBars1.gii", data.rhRun),
    payload("lh.V1.label", data.lhLabel, "text/plain"),
    payload("rh.V1.label", data.rhLabel, "text/plain"),
    payload("aps_Bars.mat", apMat),
  ]);
  await expect(page.locator("#statusText")).toContainText("Attached time series to bi_BiPRF", { timeout: 15_000 });
  await page.locator('[data-view="inspect"]').click();
  await page.locator("#inspectVertex").fill("4");
  await page.locator("#inspectVertex").dispatchEvent("change");
  await expect(page.locator("#inspectLead")).toContainText("RH #1");
  await expect(page.locator("#downloadTimecourse")).toBeEnabled();
  await expect(page.locator("#inspectCharts")).toContainText("Observed vs. predicted time series");
});
