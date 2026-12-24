import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end workflow tests for Dental Film Ruler against the production build:
// real pinned synthetic example loading, 3-4-5 right triangle oracle verification,
// Report view & all 3 downloads (CSV, annotated PNG, provenance JSON),
// recalibration after zoom + magnification factor adjustment with CSV distance verification,
// uncalibrated px-only mode, adding/resetting extra points, and neurodeskAutomation.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticFilmRulerPng } from "../test/offline.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('dental-film-ruler');
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function downloadRow(page, label) {
  const pending = page.waitForEvent("download");
  await page
    .locator("#resultList .nd-volume-toggle")
    .filter({ hasText: label })
    .getByRole("button", { name: "Download", exact: true })
    .click();
  const dl = await pending;
  const path = await dl.path();
  return {
    name: dl.suggestedFilename(),
    bytes: readFileSync(path),
    text: readFileSync(path, "utf8"),
  };
}

function parseCsvRows(csvText) {
  const lines = csvText.trim().split("\n");
  const headers = lines[0].split(",");
  return lines.slice(1).map((line) => {
    const cells = line.split(",");
    return Object.fromEntries(headers.map((h, i) => [h, cells[i]]));
  });
}

test("pinned synthetic calibration phantom verifies 30-40-50 mm & 90 deg oracle across report and all 3 downloads", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await expect(page.locator("#calibrationBadge")).toContainText("5.00 px/mm");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("|P1-P2| 30.00 mm");
  await expect(page.locator("#statusText")).toContainText("|P2-P3| 40.00 mm");
  await expect(page.locator("#statusText")).toContainText("∠P1-P2-P3 90.0°");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Inspect Report view
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("30.000 mm");
  expect(reportText).toContain("40.000 mm");
  expect(reportText).toContain("50.000 mm");
  expect(reportText).toContain("70.000 mm");
  expect(reportText).toContain("120.000 mm");
  expect(reportText).toContain("90.00°");
  expect(reportText).toContain("180.00°");
  expect(reportText).toContain("Research and educational tool only; not a medical device or clinical diagnosis.");

  // Switch back to Radiograph view
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Radiograph", exact: true }).click();
  await expect(page.locator("#canvas")).toBeVisible();

  // Verify CSV metrics
  const csv = await downloadRow(page, "Ruler metrics");
  expect(csv.name).toBe("synthetic-calibration-film_film_ruler_metrics.csv");
  const rows = Object.fromEntries(parseCsvRows(csv.text).map((r) => [r.id, r]));
  expect(Number(rows.seg_p1_p2.value)).toBeCloseTo(30.0, 3);
  expect(rows.seg_p1_p2.unit).toBe("mm");
  expect(Number(rows.seg_p1_p2.value_px)).toBeCloseTo(150.0, 2);
  expect(Number(rows.seg_p2_p3.value)).toBeCloseTo(40.0, 3);
  expect(Number(rows.seg_p1_p3.value)).toBeCloseTo(50.0, 3);
  expect(Number(rows.polyline_p1_p2_p3.value)).toBeCloseTo(70.0, 3);
  expect(Number(rows.triangle_perimeter.value)).toBeCloseTo(120.0, 3);
  expect(Number(rows.angle_p1_p2_p3.value)).toBeCloseTo(90.0, 3);
  expect(Number(rows.angle_triangle_sum.value)).toBeCloseTo(180.0, 3);

  // Verify annotated PNG at full image resolution
  const png = await downloadRow(page, "Annotated radiograph");
  expect(png.name).toBe("synthetic-calibration-film_annotated.png");
  const decoded = decode(new Uint8Array(png.bytes));
  expect(decoded.width).toBe(512);
  expect(decoded.height).toBe(512);
  expect(decoded.channels).toBe(4);

  // Verify provenance JSON
  const prov = await downloadRow(page, "Provenance report");
  expect(prov.name).toBe("synthetic-calibration-film_provenance.json");
  const record = JSON.parse(prov.text);
  expect(record.app).toBe("dental-film-ruler");
  expect(record.calibration.kind).toBe("ruler");
  expect(record.calibration.pixelsPerMm).toBe(5);
  expect(record.calibration.magnificationFactor).toBe(1);
  expect(record.results.segments.p1p2.mm).toBeCloseTo(30, 6);
  expect(record.results.segments.p2p3.mm).toBeCloseTo(40, 6);
  expect(record.results.segments.p1p3.mm).toBeCloseTo(50, 6);
  expect(record.results.anglesDeg.p1p2p3).toBeCloseTo(90, 6);
  expect(record.results.anglesDeg.sum).toBeCloseTo(180, 6);
});

test("recalibration after zoom preserves image coordinates and updates CSV distances & magnification provenance", async ({ page }) => {
  const sample = syntheticFilmRulerPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Zoom in multiple times via toolbar and mouse wheel
  await page.locator("#zoomInBtn").click();
  await page.locator("#zoomInBtn").click();
  const box = await page.locator("#canvas").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -240);

  // Recalibrate while zoomed: change known sphere diameter from 10 mm to 20 mm (2.5 px/mm -> doubles mm distances)
  await page.locator("#referenceMm").fill("20");
  await expect(page.locator("#calibrationBadge")).toContainText("2.50 px/mm");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("|P1-P2| 60.00 mm");
  await expect(page.locator("#statusText")).toContainText("|P2-P3| 80.00 mm");

  const csvDoubled = await downloadRow(page, "Ruler metrics");
  const rowsDoubled = Object.fromEntries(parseCsvRows(csvDoubled.text).map((r) => [r.id, r]));
  // Pixel coordinates were preserved across zoom & recalibration!
  expect(Number(rowsDoubled.seg_p1_p2.value_px)).toBeCloseTo(150.0, 2);
  expect(Number(rowsDoubled.seg_p2_p3.value_px)).toBeCloseTo(200.0, 2);
  expect(Number(rowsDoubled.seg_p1_p2.value)).toBeCloseTo(60.0, 3);
  expect(Number(rowsDoubled.seg_p2_p3.value)).toBeCloseTo(80.0, 3);
  expect(Number(rowsDoubled.seg_p1_p3.value)).toBeCloseTo(100.0, 3);
  expect(Number(rowsDoubled.angle_p1_p2_p3.value)).toBeCloseTo(90.0, 3);

  // Changing magnification factor on an object-plane ruler clears stale results and does NOT alter mm distances
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#magnificationFactor").fill("1.25");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("|P1-P2| 60.00 mm");

  // Switch reference plane to detector -> clears stale results and applies magnification 1.25
  // (60 / 1.25 = 48 mm, 80 / 1.25 = 64 mm, 100 / 1.25 = 80 mm)
  await page.locator("#referencePlane").selectOption("detector");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("|P1-P2| 48.00 mm");

  const csvMag = await downloadRow(page, "Ruler metrics");
  const rowsMag = Object.fromEntries(parseCsvRows(csvMag.text).map((r) => [r.id, r]));
  expect(Number(rowsMag.seg_p1_p2.value)).toBeCloseTo(48.0, 3);
  expect(Number(rowsMag.seg_p2_p3.value)).toBeCloseTo(64.0, 3);
  expect(Number(rowsMag.seg_p1_p3.value)).toBeCloseTo(80.0, 3);
  expect(Number(rowsMag.calibration_magnification_factor.value)).toBeCloseTo(1.25, 3);

  const provMag = await downloadRow(page, "Provenance report");
  const recordMag = JSON.parse(provMag.text);
  expect(recordMag.calibration.magnificationFactor).toBe(1.25);
  expect(recordMag.parameters.referencePlane).toBe("detector");
  expect(recordMag.landmarks.P1).toEqual({ x: 150, y: 170 });
  expect(recordMag.landmarks.P2).toEqual({ x: 300, y: 170 });
  expect(recordMag.landmarks.P3).toEqual({ x: 300, y: 370 });

  // Reset view works cleanly
  await page.locator("#resetViewBtn").click();
});

test("uncalibrated mode reports px only and add/reset point controls update polyline", async ({ page }) => {
  const sample = syntheticFilmRulerPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  // Uncalibrated mode
  await page.locator("#calibrationMode").selectOption("none");
  await page.locator("#addPointButton").click();
  await expect(page.locator("#activePoint")).toHaveValue("P4");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("|P1-P2| 150.0 px");

  const csv = await downloadRow(page, "Ruler metrics");
  const rows = Object.fromEntries(parseCsvRows(csv.text).map((r) => [r.id, r]));
  expect(rows.seg_p1_p2.unit).toBe("px");
  expect(Number(rows.seg_p1_p2.value)).toBeCloseTo(150.0, 2);
  expect(rows.seg_p3_p4).toBeTruthy();
  expect(rows.polyline_total).toBeTruthy();

  const prov = await downloadRow(page, "Provenance report");
  const record = JSON.parse(prov.text);
  expect(record.calibration.kind).toBe("none");
  expect(record.results.calibrated).toBe(false);
  expect(record.results.segments.p1p2.mm).toBeNull();
  expect(record.parameters.pointCount).toBe(4);

  // Reset points restores P1-P3 only
  await page.locator("#resetPointsButton").click();
  await expect(page.locator("#activePoint option")).toHaveCount(6);
});

test("neurodeskAutomation runs measure with custom parameters and downloads verified CSV", async ({ page }) => {
  const sample = syntheticFilmRulerPng();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        calibrationMode: "manual",
        manualPixelsPerMm: 5.0,
        magnificationFactor: 1.0,
        p1: [150, 170],
        p2: [300, 170],
        p3: [300, 370],
      },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 30000 },
    )
    .toMatch(/succeeded|failed/);

  const snapshot = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(snapshot.error?.message ?? null).toBeNull();
  const { report } = snapshot;
  expect(Object.keys(report.artifacts).sort()).toEqual([
    "annotated",
    "metrics",
    "provenance",
  ]);
  expect(report.provenance.calibration.kind).toBe("manual-px-per-mm");
  expect(report.provenance.results.segments.p1p2.mm).toBeCloseTo(30.0, 6);
  expect(report.provenance.results.segments.p2p3.mm).toBeCloseTo(40.0, 6);
  expect(report.provenance.results.segments.p1p3.mm).toBeCloseTo(50.0, 6);
  expect(report.provenance.results.anglesDeg.p1p2p3).toBeCloseTo(90.0, 6);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "metrics" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.metrics.sha256);
});

test("neurodeskAutomation defaults ordinary uploads to uncalibrated none mode and requires ref1/ref2 for ruler", async ({ page }) => {
  const sample = syntheticFilmRulerPng();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "ordinary-bitewing.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", { parameters: {} });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 30000 },
    )
    .toBe("succeeded");

  const noneSnapshot = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(noneSnapshot.report.provenance.calibration.kind).toBe("none");
  expect(noneSnapshot.report.provenance.results.calibrated).toBe(false);
  expect(noneSnapshot.report.provenance.results.segments.p1p2.mm).toBeNull();

  // Requesting ruler mode on an ordinary upload without explicit ref1/ref2 fails cleanly
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "ordinary-bitewing.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: { calibrationMode: "ruler", referenceMm: 10 },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 30000 },
    )
    .toBe("failed");

  const failedSnapshot = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(failedSnapshot.error?.message).toMatch(/Place both REF_1 and REF_2/i);
});
