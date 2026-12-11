// End-to-end browser test for the Aqil et al. (2021) Divisive normalisation preset:
// preset selection, run completion, DN parameter maps, Inspect exact replay & 2D profile,
// zip download with model JSON, and MATLAB fit settings notice.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import * as samsrf from "@neurodesk/samsrf/node";
import { giftiRun, matFile } from "../../../packages/samsrf/test/fixtures.js";

function syntheticBars(height = 8, width = 8, volumes = 36) {
  const movie = new Array(height * width * volumes).fill(0);
  for (let t = 0; t < volumes; t += 1) {
    const phase = t % 9;
    if (phase === 8) continue;
    const horizontal = t >= 18;
    const bar = phase % width;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const hit = horizontal ? Math.abs(y - bar) <= 1 : Math.abs(x - bar) <= 1;
        if (hit) movie[y + height * (x + width * t)] = 1;
      }
    }
  }
  return matFile({ ApFrm: { dims: [height, width, volumes], data: movie } });
}

function buildDnRun(aperturesMat, scale = 10) {
  const ap = samsrf.readApertures(aperturesMat, "mat");
  try {
    const xy = ap.scaledXy(scale);
    const kernel = samsrf.hrf.spmCanonical(1);
    const source = "@(P,ApWidth)prf_gaussian_rf_2sigma(P(1),P(2),P(3),P(4),ApWidth)";
    const synth = (params) => {
      const raw = samsrf.predictResponse(source, params, xy, ap, true);
      const conv = samsrf.hrf.convolve(raw, kernel, 1);
      return Array.from(conv, (v) => 100 + 25 * v);
    };
    return giftiRun([
      synth([2.0, -2.0, 1.5, 4.0, 0.4, 40]),
      synth([-2.0, 2.0, 1.6, 4.2, 0.0, 20]),
    ]);
  } finally {
    ap.free();
  }
}

test("divisive normalisation preset runs, renders DN maps and Inspect replay, and exports model JSON", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#runButton")).toBeVisible();

  const apertures = syntheticBars();
  const runBytes = buildDnRun(apertures);

  await page.locator("#runsField input[type=file]").setInputFiles({
    name: "lh_dn_run1.gii",
    mimeType: "application/octet-stream",
    buffer: Buffer.from(runBytes),
  });
  await page.locator("#aperturesField input[type=file]").setInputFiles({
    name: "aps_Bars.mat",
    mimeType: "application/octet-stream",
    buffer: Buffer.from(apertures),
  });

  // Select the Divisive normalisation preset and verify its fields in Advanced settings.
  await page.locator("#preset").selectOption("divnorm");
  await page.locator("#advancedSettings > summary").click();
  const presetModel = JSON.parse(await page.locator("#modelJson").inputValue());
  expect(presetModel.Name).toBe("pRF_DivNorm");
  expect(presetModel.Divisive_Normalisation).toBe(true);
  expect(presetModel.Param_Names).toEqual(["x0", "y0", "Centre", "Surround", "Delta", "NormConst"]);

  // Clicking Use MATLAB fit settings on DN warns that there is no MATLAB reference.
  await page.locator("#matlabSettingsBtn").click();
  await expect(page.locator("#statusText")).toContainText(/no MATLAB reference/i);

  // Switch back to double precision with a compact grid for fast in-browser execution.
  const fastDn = {
    ...presetModel,
    Data_Precision: "double",
    Scaling_Factor: 10,
    Polar_Search_Space: false,
    Param1: [-2.5, 2.5],
    Param2: [-2.5, 2.5],
    Param3: [1.5],
    Param4: [4.0],
    Param5: [0, 0.5],
    Param6: [20, 100],
    Fine_Fit_Optimizer: "bounded-lm",
  };
  await page.locator("#modelJson").fill(JSON.stringify(fastDn, null, 2));
  await page.locator("#modelJson").dispatchEvent("change");

  await page.locator("#runButton").click();
  await expect(page.locator("#downloadAll")).toBeEnabled({ timeout: 30_000 });
  await expect(page.locator("#statusText")).toContainText("pRF maps ready");

  // Verify DN parameter maps appear in the Output result list.
  const resultText = await page.locator("#resultList").textContent();
  expect(resultText).toContain("Centre");
  expect(resultText).toContain("Surround");
  expect(resultText).toContain("Delta");
  expect(resultText).toContain("NormConst");

  // Open the Inspect view and verify exact timecourse replay and 2D DN profile.
  await page.locator('[data-view="inspect"]').click();
  await expect(page.locator("#inspectReport")).toBeVisible();
  await expect(page.locator("#inspectNotes")).toContainText(/Exact forward pRF replay/i, { timeout: 15_000 });
  await expect(page.locator("#inspectCharts")).toContainText(/NormConst =/i);

  // Download ZIP and verify saved model JSON retains Divisive_Normalisation: true.
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#downloadAll").click(),
  ]);
  const entries = unzipSync(readFileSync(await download.path()));
  const modelKey = Object.keys(entries).find((k) => k.endsWith("_model.json"));
  expect(modelKey).toBeTruthy();
  const savedModel = JSON.parse(Buffer.from(entries[modelKey]).toString("utf8"));
  expect(savedModel.Divisive_Normalisation).toBe(true);
  expect(savedModel.Param_Names).toEqual(["x0", "y0", "Centre", "Surround", "Delta", "NormConst"]);
});
