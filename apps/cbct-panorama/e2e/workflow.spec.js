import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end workflow tests for CBCT Panorama against the production build:
// - Loading the real pinned synthetic-cbct-mandible.nii.gz example
// - Auto-applying verified reference mandible arch spline
// - Reconstructing curved panorama and perpendicular buccal-lingual cross-sections
// - Clicking panoramic panel to select active cross-section
// - Inspecting arch metrics in Report view
// - Downloading and validating PNG, montage PNG, NIfTI-1 (.nii.gz), CSV, and JSON
// - Executing WebMCP / neurodeskAutomation `run` operation with custom parameters
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode as decodePng } from "fast-png";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import { verifyOffline } from "../test/offline.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('cbct-panorama');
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

test("real pinned mandible CBCT example reconstructs panorama and cross-sections, responds to panoramic clicks, and downloads all 5 verified files", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("reference arch");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Panorama ready · arch /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);

  // Click on the left third of the panoramic panel (bottom half of Multi-view canvas)
  // to select an earlier cross-section and confirm #location updates.
  const locationBefore = await page.locator("#location").innerText();
  const box = await page.locator("#canvas").boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box.x + box.width * 0.18, box.y + box.height * 0.78);
  await expect(page.locator("#location")).not.toHaveText(locationBefore);
  await expect(page.locator("#location")).toContainText("Section #");

  // Switch across toolbar views and inspect Report metrics
  for (const label of ["Axial", "Panorama", "Cross-section", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }

  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Total arch length");
  expect(reportText).toContain("Cross-section count");
  expect(reportText).toContain("Active arc position");
  expect(reportText).toContain("Cross-section BL extent");
  expect(reportText).toContain("Cross-section SI extent");
  expect(reportText).toContain("Volume spacing");
  expect(reportText).toContain("Affine source");
  expect(reportText).toContain("reference-phantom");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Download and verify all 5 frozen-snapshot artifacts
  const panoPng = await downloadRow(page, "Synthetic panoramic PNG");
  expect(panoPng.name).toBe("cbct-panorama.png");
  const decodedPanoPng = decodePng(new Uint8Array(panoPng.bytes));
  expect(decodedPanoPng.width).toBeGreaterThan(100);
  expect(decodedPanoPng.height).toBeGreaterThan(80);
  expect(decodedPanoPng.channels).toBe(4);

  const montagePng = await downloadRow(page, "Cross-section montage PNG");
  expect(montagePng.name).toBe("cbct-cross-sections.png");
  const decodedMontage = decodePng(new Uint8Array(montagePng.bytes));
  expect(decodedMontage.width).toBeGreaterThan(200);
  expect(decodedMontage.height).toBeGreaterThan(150);
  expect(decodedMontage.channels).toBe(4);

  const panoNifti = await downloadRow(page, "Curved panoramic NIfTI-1");
  expect(panoNifti.name).toBe("cbct-panorama.nii.gz");
  const decodedNifti = await decodeNiftiVolume(new Uint8Array(panoNifti.bytes));
  expect(decodedNifti.dims[0]).toBeGreaterThan(100);
  expect(decodedNifti.dims[1]).toBeGreaterThan(80);
  expect(decodedNifti.dims[2]).toBe(1);
  expect(decodedNifti.datatype).toBe("FLOAT32");

  const csvFile = await downloadRow(page, "Arch geometry & metrics (CSV)");
  expect(csvFile.name).toBe("cbct-panorama.csv");
  expect(csvFile.text).toContain("total_arch_length_mm");
  expect(csvFile.text).toContain("reference-phantom");
  expect(csvFile.text).toContain("sform");

  const jsonFile = await downloadRow(page, "Arch geometry & provenance (JSON)");
  expect(jsonFile.name).toBe("cbct-panorama.json");
  const provenance = JSON.parse(jsonFile.text);
  expect(provenance.app).toBe("cbct-panorama");
  expect(provenance.results.archOrigin).toBe("reference-phantom");
  expect(provenance.results.isReferencePhantom).toBe(true);
  expect(provenance.results.totalArchLengthMm).toBeGreaterThan(70);
  expect(provenance.results.crossSectionCount).toBeGreaterThan(15);
  expect(provenance.results.affineSource).toBe("sform");
});

test("WebMCP / neurodeskAutomation runs cbct-panorama.run with custom archPointsJson and downloads verified artifacts", async ({ page }) => {
  const generated = await generateMandibleCbctPhantom();
  await page.goto("./");

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-mandible.nii.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from(generated.niiGz),
  });

  const customArch = JSON.stringify([
    [22, -4, 6],
    [16, 12, 6],
    [0, 21, 6],
    [-16, 12, 6],
    [-22, -4, 6],
  ]);

  await page.evaluate(async (archPointsJson) => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      operation: "run",
      parameters: {
        slabThicknessMm: 10,
        slabMode: "mip",
        crossSectionSpacingMm: 5,
        archPointsJson,
      },
    });
  }, customArch);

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
  expect(snapshot.state).toBe("succeeded");

  const { report } = snapshot;
  expect(Object.keys(report.artifacts).sort()).toEqual([
    "cross_sections_png",
    "metrics_csv",
    "panorama_nifti",
    "panorama_png",
    "provenance_json",
  ]);
  expect(report.provenance.parameters.slabThicknessMm).toBe(10);
  expect(report.provenance.parameters.slabMode).toBe("mip");
  expect(report.provenance.results.archOrigin).toBe("parameter-supplied");
  expect(report.provenance.results.isReferencePhantom).toBe(false);
  expect(report.provenance.landmarks.archControlPointsMm).toHaveLength(5);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "metrics_csv" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.metrics_csv.sha256);
});

test("WebMCP batch run omitting optional parameters preserves prior UI settings (12 mm MIP)", async ({ page }) => {
  const generated = await generateMandibleCbctPhantom();
  await page.goto("./");

  // Configure UI settings before batch run
  await page.locator("#slabThicknessMm").fill("12");
  await page.locator("#slabMode").selectOption("mip");
  await page.locator("#crossSectionSpacingMm").fill("6");

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "preserve-ui-mandible.nii.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from(generated.niiGz),
  });

  const customArch = JSON.stringify([
    [22, -4, 6],
    [16, 12, 6],
    [0, 21, 6],
    [-16, 12, 6],
    [-22, -4, 6],
  ]);

  // Supply ONLY archPointsJson; omit slabThicknessMm, slabMode, crossSectionSpacingMm
  await page.evaluate(async (archPointsJson) => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      operation: "run",
      parameters: { archPointsJson },
    });
  }, customArch);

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
  expect(snapshot.state).toBe("succeeded");

  const { report } = snapshot;
  expect(report.provenance.parameters.slabThicknessMm).toBe(12);
  expect(report.provenance.parameters.slabMode).toBe("mip");
  expect(report.provenance.parameters.crossSectionSpacingMm).toBe(6);
  expect(report.provenance.results.archOrigin).toBe("parameter-supplied");

  await expect(page.locator("#slabThicknessMm")).toHaveValue("12");
  await expect(page.locator("#slabMode")).toHaveValue("mip");
  await expect(page.locator("#crossSectionSpacingMm")).toHaveValue("6");
});

test("the desktop offline verifier completes on the bundled example", async ({ page }) => {
  await page.goto("./");
  await verifyOffline(page, {
    download: async (selector) => {
      const pending = page.waitForEvent("download");
      await page.locator(selector).click();
      const file = await pending;
      return { filename: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
    },
  });
});
