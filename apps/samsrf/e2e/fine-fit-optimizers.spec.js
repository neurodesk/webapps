// End-to-end browser tests for SamSrf fine-fit optimizers:
// Hooke-Jeeves with CSS + concurrent HRF, BOBYQA, Bounded Levenberg-Marquardt,
// provenance fineFit metadata, and CSS complex-convention conflict guards.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import * as samsrf from "@neurodesk/samsrf/node";
import { giftiRun, matFile } from "../../../packages/samsrf/test/fixtures.js";

function syntheticBars(height = 6, width = 6, volumes = 24) {
  const movie = new Array(height * width * volumes).fill(0);
  for (let t = 0; t < volumes; t += 1) {
    const bar = t % (width + 1);
    for (let y = 0; y < height; y += 1) {
      if (bar < width) movie[y + height * (bar + width * t)] = 1;
    }
  }
  return matFile({ ApFrm: { dims: [height, width, volumes], data: movie } });
}

function buildRun(aperturesMat, { scale = 10, exponent = null, hrfParams = null } = {}) {
  const ap = samsrf.readApertures(aperturesMat, "mat");
  try {
    const xy = ap.scaledXy(scale);
    const kernel = hrfParams ? samsrf.hrf.doublegamma(1, hrfParams) : samsrf.hrf.spmCanonical(1);
    const synth = (params) => {
      const rfp = samsrf.prfProfile("@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)", params, xy);
      let raw = Array.from(samsrf.predictTimecourse(rfp, ap));
      if (exponent !== null) raw = raw.map((v) => Math.max(0, v) ** exponent);
      const conv = samsrf.hrf.convolve(Float64Array.from(raw), kernel, 1);
      return Array.from(conv, (v) => 100 + 15 * v);
    };
    return giftiRun([
      synth([0.2 * scale, 0.1 * scale, 0.35 * scale]),
      synth([-0.25 * scale, -0.1 * scale, 0.4 * scale]),
    ]);
  } finally {
    ap.free();
  }
}

function fastFineModel(extra = {}) {
  return {
    Name: "FineOpt",
    TR: 1,
    Scaling_Factor: 10,
    Hrf: 0,
    Aperture_File: "aps_Bars",
    Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    Param_Names: ["x0", "y0", "Sigma"],
    Scaled_Param: [1, 1, 1],
    Only_Positive: [0, 0, 1],
    Param1: [-3, 0, 3],
    Param2: [-3, 0, 3],
    Param3: [3.5],
    Fine_Fit_Threshold: 0.01,
    ...extra,
  };
}

async function readZipProvenance(page) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#downloadAll").click(),
  ]);
  const path = await download.path();
  const entries = unzipSync(readFileSync(path));
  const provKey = Object.keys(entries).find((k) => k.endsWith("_provenance.json"));
  expect(provKey).toBeTruthy();
  return JSON.parse(Buffer.from(entries[provKey]).toString("utf8"));
}

test("fine-fit optimizers run Hooke-Jeeves (CSS+HRF), BOBYQA, and Bounded LM with conflict guards", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#runButton")).toBeVisible();

  const apertures = syntheticBars();
  const runCssHrf = buildRun(apertures, { exponent: 0.5, hrfParams: [6.5, 15.5, 1.1, 1.0, 5.5] });

  await page.locator("#runsField input[type=file]").setInputFiles({
    name: "lh_run1.gii",
    mimeType: "application/octet-stream",
    buffer: Buffer.from(runCssHrf),
  });
  await page.locator("#aperturesField input[type=file]").setInputFiles({
    name: "aps_Bars.mat",
    mimeType: "application/octet-stream",
    buffer: Buffer.from(apertures),
  });

  // Open Advanced settings and load a CSS + concurrent HRF model.
  await page.locator("#advancedSettings > summary").click();
  const cssHrfModel = fastFineModel({ Compressive_Nonlinearity: true, Hrf: "Inf" });
  await page.locator("#modelJson").fill(JSON.stringify(cssHrfModel, null, 2));
  await page.locator("#modelJson").dispatchEvent("change");

  // 1. Hooke-Jeeves with CSS + concurrent HRF (auto-expands 3 -> 9 steps).
  await page.locator("#fineFit").selectOption("hooke-jeeves");
  await page.locator("#runButton").click();
  await expect(page.locator("#downloadAll")).toBeEnabled({ timeout: 30_000 });
  const hjProv = await readZipProvenance(page);
  expect(hjProv.fineFit.algorithm).toBe("hooke-jeeves");
  expect(hjProv.fineFit.steps.length).toBe(9);
  expect(hjProv.fineFit.maxIterations).toBe(72);
  expect(hjProv.fineFit.maxShrinks).toBe(6);

  // 2. Bounded Levenberg-Marquardt + CSS conflict guards.
  await page.locator("#fineFit").selectOption("bounded-lm");
  await expect(page.locator("#fineFit")).toHaveValue("bounded-lm");

  // Switching CSS convention to SamSrf must be refused and reverted.
  await page.locator("#cssConvention").selectOption("samsrf");
  await expect(page.locator("#cssConvention")).toHaveValue("nonnegative");
  await expect(page.locator("#statusText")).toContainText(/Css_Convention='samsrf'/);

  // Clicking Use MATLAB fit settings must also refuse while Bounded LM + CSS is active.
  await page.locator("#matlabSettingsBtn").click();
  await expect(page.locator("#cssConvention")).toHaveValue("nonnegative");
  await expect(page.locator("#statusText")).toContainText(/incompatible/i);

  // Run Bounded LM on CSS + HRF.
  await page.locator("#runButton").click();
  await expect(page.locator("#downloadAll")).toBeEnabled({ timeout: 30_000 });
  const blmProv = await readZipProvenance(page);
  expect(blmProv.fineFit.algorithm).toBe("bounded-lm");

  // 3. BOBYQA on CSS + HRF.
  await page.locator("#fineFit").selectOption("bobyqa");
  await page.locator("#runButton").click();
  await expect(page.locator("#downloadAll")).toBeEnabled({ timeout: 30_000 });
  const bobyqaProv = await readZipProvenance(page);
  expect(bobyqaProv.fineFit.algorithm).toBe("bobyqa");

  // 4. With Css_Convention='samsrf' (after switching back to Nelder-Mead), selecting BOBYQA must refuse.
  await page.locator("#fineFit").selectOption("nelder-mead");
  await page.locator("#cssConvention").selectOption("samsrf");
  await expect(page.locator("#cssConvention")).toHaveValue("samsrf");
  await page.locator("#fineFit").selectOption("bobyqa");
  await expect(page.locator("#fineFit")).toHaveValue("nelder-mead");
  await expect(page.locator("#statusText")).toContainText(/Css_Convention='samsrf'/);
});
