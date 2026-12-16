import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end scientific workflow tests for Canal Curvature:
// 1. Real pinned synthetic curved canal phantom example -> exact 30.0° Schneider & 8.0 mm Pruett oracle
// 2. Interactive curve-point movement on the canvas -> updated angle/radius in CSV & JSON exports
// 3. Automation contract operation dispatch (straight 0° canal & curved canal artifacts)
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticCanalPng, verifyOffline } from "../test/offline.mjs";

const examples = regressionFixtures('canal-curvature');

async function downloadResult(page, label) {
  const row = page.locator(`#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`);
  const [download] = await Promise.all([page.waitForEvent("download"), row.click()]);
  const path = await download.path();
  return {
    filename: download.suggestedFilename(),
    bytes: readFileSync(path),
  };
}

test("pinned synthetic curved canal example computes exact 30.0° Schneider and 8.0 mm Pruett radius, and moving a curve point updates exports", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];

  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);

  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#knownFileLengthMm")).toHaveValue("21");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Schneider 30.0°", { timeout: 30000 });
  await expect(page.locator("#statusText")).toContainText("R 8.0 mm");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Verify Report view renders structured curvature & calibration tables
  await page.locator(".nd-view-tab[data-view='report']").click();
  await expect(page.locator("#report")).toBeVisible();
  await expect(page.locator("#report")).toContainText("Schneider 30.0°");
  await expect(page.locator("#report")).toContainText("Weine 45.0°");
  await expect(page.locator("#report")).toContainText("8.00 mm");
  await expect(page.locator("#report")).toContainText("10–20°");
  await expect(page.locator("#report")).toContainText("25–70°");

  // Switch back to Annotated view and verify initial CSV, annotated PNG, and JSON provenance
  await page.locator(".nd-view-tab[data-view='annotated']").click();
  await expect(page.locator("#canvas")).toBeVisible();

  const initialCsv = await downloadResult(page, "Canal curvature metrics");
  expect(initialCsv.filename).toBe("synthetic-periapical-curved-canal_canal_curvature.csv");
  const initialCsvText = initialCsv.bytes.toString("utf8");
  expect(initialCsvText).toContain("schneider_angle,Schneider curvature angle,Curvature,30,deg");
  expect(initialCsvText).toContain("pruett_radius,Pruett radius of curvature (3-point circle),Curvature,8,mm,80");

  const initialPng = await downloadResult(page, "Annotated radiograph");
  expect(initialPng.filename).toBe("synthetic-periapical-curved-canal_annotated.png");
  const decodedPng = decode(new Uint8Array(initialPng.bytes));
  expect(decodedPng.width).toBe(512);
  expect(decodedPng.height).toBe(512);

  const initialProv = await downloadResult(page, "Provenance report");
  expect(initialProv.filename).toBe("synthetic-periapical-curved-canal_provenance.json");
  const initialJson = JSON.parse(initialProv.bytes.toString("utf8"));
  expect(initialJson.results.schneider.angleDeg).toBeCloseTo(30.0, 4);
  expect(initialJson.results.weine.angleDeg).toBeCloseTo(45.0, 4);
  expect(initialJson.results.pruett.radiusMm).toBeCloseTo(8.0, 4);
  expect(initialJson.calibration.pixelsPerMm).toBeCloseTo(10.0, 4);

  // Move landmark C (apex) and M (midCurve) using keyboard nudges on the focused canvas
  // to create a visibly larger curvature angle and tighter Pruett radius.
  await page.locator("#activeLandmark").selectOption("apex");
  await page.locator("#canvas").focus();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Shift+ArrowRight");
  }
  await page.locator("#activeLandmark").selectOption("midCurve");
  await page.locator("#canvas").focus();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("Shift+ArrowRight");
  }

  // Editing landmarks clears stale exports and collapses Output
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Measurement complete · Schneider /, {
    timeout: 30000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  const updatedCsv = await downloadResult(page, "Canal curvature metrics");
  const updatedProv = await downloadResult(page, "Provenance report");
  const updatedJson = JSON.parse(updatedProv.bytes.toString("utf8"));

  // Apex moved +30 px right -> Schneider angle increases significantly above 30° and Pruett radius changes
  expect(updatedJson.landmarks.apex.x).toBeGreaterThan(initialJson.landmarks.apex.x + 20);
  expect(updatedJson.results.schneider.angleDeg).toBeGreaterThan(initialJson.results.schneider.angleDeg + 5);
  expect(Math.abs(updatedJson.results.pruett.radiusMm - initialJson.results.pruett.radiusMm)).toBeGreaterThan(0.5);
  expect(updatedCsv.bytes.toString("utf8")).not.toBe(initialCsvText);

  // Changing calibration control clears stale run and collapses Output
  await page.locator("#knownFileLengthMm").fill("25");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
});

test("automation operation measure supports straight 0° canal parameters and downloads declared artifacts", async ({ page }) => {
  const sample = syntheticCanalPng();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-straight-canal.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      operation: "measure",
      parameters: {
        knownFileLengthMm: 21,
        orifice: [220, 120],
        curveStart: [220, 220],
        midCurve: [220, 270],
        apex: [220, 320],
        fileStart: [420, 120],
        fileEnd: [420, 330],
        notation: "fdi",
        toothId: "46",
      },
    });
  });

  await expect
    .poll(() =>
      page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
    )
    .toBe("succeeded");

  const report = await page.evaluate(
    async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).report,
  );
  expect(report.provenance.results.schneider.angleDeg).toBeCloseTo(0, 6);
  expect(report.provenance.results.pruett.isInfinite).toBe(true);
  expect(report.provenance.results.lengths.workingLengthMm).toBeCloseTo(20.0, 4);
  expect(report.provenance.parameters.toothFdi).toBe(46);
  expect(Object.keys(report.artifacts).sort()).toEqual(["annotated", "metrics", "provenance"]);

  const downloadPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "metrics" }),
  );
  const downloaded = await downloadPromise;
  const csv = readFileSync(await downloaded.path(), "utf8");
  expect(csv).toContain("schneider_angle,Schneider curvature angle,Curvature,0,deg");
  expect(csv).toContain("infinite (straight canal)");
});

test("offline desktop verifier succeeds end-to-end", async ({ page }) => {
  await page.goto("./");
  const summary = await verifyOffline(page, {
    download: async (selector) => {
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator(selector).click(),
      ]);
      return {
        filename: download.suggestedFilename(),
        bytes: readFileSync(await download.path()),
      };
    },
  });
  expect(summary.filename).toBe("synthetic-periapical-curved-canal_canal_curvature.csv");
  expect(summary.schneiderAngleDeg).toBeGreaterThan(0);
});
