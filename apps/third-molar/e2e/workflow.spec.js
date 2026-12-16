import { uploadFixture } from "../test/offline.mjs";
// End-to-end workflow tests for Third Molar Risk against the production build:
// local CBCT fixture upload, full 3D analysis,
// Oblique/MPR/Report views, toggling Rood & Shehab signs, downloading verified
// PNG + CSV + JSON artifacts, non-example missing-landmark rejection, and WebMCP run.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { generateThirdMolarCbctPhantom } from "@neurodesk/dental-core/phantoms3d";

const examples = JSON.parse(
  readFileSync(new URL("../../../test/example-fixtures/third-molar.json", import.meta.url), "utf8"),
);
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

test("uploaded fixture runs full 3D analysis, updates on Rood & Shehab toggle, and exports verified PNG + CSV + JSON", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await uploadFixture(page);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#landmarkStatus")).toContainText("9 / 9 landmarks · 4 canal pts");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · FDI #48 /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Switch across MPR, Oblique, and Report views
  for (const label of ["MPR", "Oblique", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }

  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Mesioangular");
  expect(reportText).toContain("Pell & Gregory Class II, Level B");
  expect(reportText).toContain("lingual-inferior");
  expect(reportText).toContain("Rood & Shehab");
  expect(reportText).toContain("Not marked");
  expect(reportText).not.toContain("Absent");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Toggle 2 Rood & Shehab signs -> clears stale output, then re-analyze
  await page.locator("#roodSection > summary").click();
  await page.locator('input[data-rood-sign="darkening_of_root"]').check();
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await page.locator('input[data-rood-sign="interruption_white_line"]').check();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · FDI #48 /, {
    timeout: 60000,
  });
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Download and verify PNG, CSV, JSON artifacts
  const pngFile = await downloadRow(page, "Annotated M3/IAN 3-panel view");
  expect(pngFile.name).toBe("third-molar-risk.png");
  const decodedPng = decode(new Uint8Array(pngFile.bytes));
  expect(decodedPng.width).toBe(960);
  expect(decodedPng.height).toBe(640);
  expect(decodedPng.channels).toBe(4);

  const csvFile = await downloadRow(page, "Third molar assessment metrics");
  expect(csvFile.name).toBe("third-molar-risk.csv");
  expect(csvFile.text).toContain("winter_angulation,Winter's Angulation,45,deg,Mesioangular");
  expect(csvFile.text).toContain("ganss_ratio,Ganss eruption space ratio,");
  expect(csvFile.text).toContain("canal_wall_clearance,3D M3 apex to canal outer wall,");
  expect(csvFile.text).toContain("rood_shehab,darkening_of_root,Darkening of root,Present");
  expect(csvFile.text).toContain(
    "rood_shehab,interruption_white_line,Interruption of white line of canal,Present",
  );
  expect(csvFile.text).toContain("rood_shehab,narrowing_of_canal,Narrowing of canal,Not marked");

  const jsonFile = await downloadRow(page, "Structured assessment & provenance");
  expect(jsonFile.name).toBe("third-molar-risk.json");
  const record = JSON.parse(jsonFile.text);
  expect(record.app).toBe("third-molar");
  expect(record.results.winter.classification).toBe("Mesioangular");
  expect(record.results.winter.angleDeg).toBeCloseTo(45.0, 1);
  expect(record.results.pellGregory.level).toBe("B");
  expect(record.results.pellGregory.ramusClass).toBe("II");
  expect(record.results.pellGregory.ganssRatio).toBeGreaterThanOrEqual(0.5);
  expect(record.results.pellGregory.ganssRatio).toBeLessThanOrEqual(0.9);
  expect(record.results.canal.centerlineDistanceMm).toBeCloseTo(3.7, 1);
  expect(record.results.canal.wallClearanceMm).toBeCloseTo(2.2, 1);
  expect(record.results.canal.canalPosition).toBe("lingual-inferior");
  expect(record.results.roodShehab.positiveCount).toBe(2);
  expect(record.results.roodShehab.positiveIds).toEqual([
    "darkening_of_root",
    "interruption_white_line",
  ]);

  // Switching toothFdi from 48 to 38 clears pinned #48 reference landmarks so #38 never uses #48's apex
  await page.locator("#toothFdi").selectOption("38");
  await expect(page.locator("#landmarkStatus")).toContainText("0 / 9 landmarks · 0 canal pts");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("ordinary non-example CBCT upload never fabricates landmarks and rejects missing landmarks", async ({ page }) => {
  const phantom = await generateThirdMolarCbctPhantom();
  await page.goto("./");

  // Upload with a different filename -> must NOT auto-apply pinned synthetic landmarks
  await page.locator("#imageInput").setInputFiles({
    name: "patient-cbct-scan.nii.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from(phantom.niiGz),
  });
  await expect(page.locator("#fileInfo")).toContainText("patient-cbct-scan.nii.gz");
  await expect(page.locator("#landmarkStatus")).toContainText("0 / 9 landmarks · 0 canal pts");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("Incomplete 3D landmarks");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("neurodeskAutomation runs analyze with custom parameters and downloads verified artifacts", async ({ page }) => {
  const phantom = await generateThirdMolarCbctPhantom();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-cbct.nii.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from(phantom.niiGz),
  });

  const landmarksPayload = JSON.stringify({
    m2OcclusalMm: phantom.groundTruth.m2OcclusalMm,
    m2CejMm: phantom.groundTruth.m2CejMm,
    m2ApexMm: phantom.groundTruth.m2ApexMm,
    m2DistalMm: phantom.groundTruth.m2DistalMm,
    ramusAnteriorMm: phantom.groundTruth.ramusAnteriorMm,
    m3CrownMesialMm: phantom.groundTruth.m3CrownMesialMm,
    m3CrownDistalMm: phantom.groundTruth.m3CrownDistalMm,
    m3CrownCenterMm: phantom.groundTruth.m3CrownCenterMm,
    m3ApexMm: phantom.groundTruth.m3ApexMm,
    canalPointsMm: phantom.groundTruth.canalPointsMm,
  });

  await page.evaluate(
    async ({ landmarksJson }) => {
      await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
      await globalThis.neurodeskAutomation.dispatch("start", {
        parameters: {
          toothFdi: "48",
          canalRadiusMm: 1.5,
          roodSignsJson: JSON.stringify(["deflection_of_root", "diversion_of_canal"]),
          landmarksJson,
        },
      });
    },
    { landmarksJson: landmarksPayload },
  );

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toMatch(/succeeded|failed/);

  const snapshot = await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("snapshot"),
  );
  expect(snapshot.error?.message ?? null).toBeNull();
  const { report } = snapshot;
  expect(Object.keys(report.artifacts).sort()).toEqual(["annotated", "metrics", "provenance"]);
  expect(report.provenance.results.winter.classification).toBe("Mesioangular");
  expect(report.provenance.results.roodShehab.positiveIds).toEqual([
    "deflection_of_root",
    "diversion_of_canal",
  ]);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "provenance" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.provenance.sha256);
});
