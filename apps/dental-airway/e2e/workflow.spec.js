// End-to-end workflow tests for Airway & Sinus Volumetry against the production build:
// real pinned synthetic CBCT example from Hugging Face, Airway mode (MCA + area profile),
// Sinus mode (+ virtual sinus-floor graft fill), all 5 frozen-snapshot downloads
// (NIfTI mask, binary STL, annotated PNG, profile CSV, summary JSON), and WebMCP runs.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { syntheticAirwaySinusNiiGz } from "../test/offline.mjs";

const examples = JSON.parse(
  readFileSync(new URL("../examples.json", import.meta.url), "utf8"),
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

test("real pinned example runs Airway mode & Sinus mode and downloads verified NIfTI, STL, PNG, CSV, and JSON", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("reference seed applied");
  await expect(page.locator("#seedReadout")).toContainText("Seed: (0.0, -16.0, 36.0) mm");
  await expect(page.locator("#runButton")).toBeEnabled();

  // 1. Run Pharyngeal Airway mode
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Airway complete · Vol /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);

  // Switch views: Axial -> Report -> MPR + Profile
  for (const label of ["Axial", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }
  const airwayReport = await page.locator("#report").innerText();
  expect(airwayReport).toContain("Axial-plane Minimum Cross-Sectional Area (axial MCA)");
  expect(airwayReport).toContain("Passed (enclosed cavity)");
  expect(airwayReport).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Download and validate all 5 artifacts
  const maskDl = await downloadRow(page, "Binary segmentation mask");
  expect(maskDl.name).toBe("airway-sinus-mask.nii.gz");
  const decodedMask = await decodeNiftiVolume(new Uint8Array(maskDl.bytes));
  expect(decodedMask.dims).toEqual([88, 88, 72]);

  const stlDl = await downloadRow(page, "Watertight 3D surface mesh");
  expect(stlDl.name).toBe("airway-sinus.stl");
  const stlDv = new DataView(stlDl.bytes.buffer, stlDl.bytes.byteOffset, stlDl.bytes.byteLength);
  const triCount = stlDv.getUint32(80, true);
  expect(triCount).toBeGreaterThan(1000);
  expect(stlDl.bytes.byteLength).toBe(84 + triCount * 50);

  const pngDl = await downloadRow(page, "Annotated MPR + area profile");
  expect(pngDl.name).toBe("airway-sinus.png");
  const decodedPng = decode(new Uint8Array(pngDl.bytes));
  expect(decodedPng.width).toBe(1024);
  expect(decodedPng.height).toBe(768);
  expect(decodedPng.channels).toBe(4);

  const csvDl = await downloadRow(page, "Slice-by-slice area profile");
  expect(csvDl.name).toBe("airway-sinus-profile.csv");
  expect(csvDl.text).toContain("slice_index,z_mm,voxel_count,area_mm2,");
  expect(csvDl.text).toContain(",true,false");

  const jsonDl = await downloadRow(page, "Volumetry summary");
  expect(jsonDl.name).toBe("airway-sinus.json");
  const airwaySummary = JSON.parse(jsonDl.text);
  expect(airwaySummary.app).toBe("dental-airway");
  expect(airwaySummary.results.mode).toBe("airway");
  expect(airwaySummary.results.leakGuard.touchedBoundary).toBe(false);
  expect(Math.abs(airwaySummary.results.metrics.mca.areaMm2 - 120.95)).toBeLessThanOrEqual(12);
  expect(Math.abs(airwaySummary.results.metrics.mca.zMm - 36)).toBeLessThanOrEqual(2);

  // 2. Switch to Maxillary Sinus (+ virtual graft) mode and run
  await page.locator("#mode").selectOption("sinus");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#graftField")).toBeVisible();
  await expect(page.locator("#seedReadout")).toContainText("Seed: (22.0, 12.0, 44.0) mm");
  await page.locator("#graftLiftMm").fill("10");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Sinus complete · Vol /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);

  const sinusJsonDl = await downloadRow(page, "Volumetry summary");
  const sinusSummary = JSON.parse(sinusJsonDl.text);
  expect(sinusSummary.results.mode).toBe("sinus");
  expect(sinusSummary.results.leakGuard.touchedBoundary).toBe(false);
  const sinusMetrics = sinusSummary.results.metrics.sinus;
  expect(Math.abs(sinusMetrics.volumeCm3 - 7.74)).toBeLessThanOrEqual(0.6);
  expect(sinusMetrics.graftLiftMm).toBe(10);
  expect(sinusMetrics.graftVolumeCm3).toBeGreaterThan(1.0);
  expect(sinusMetrics.graftVolumeCm3).toBeLessThan(sinusMetrics.volumeCm3);
});

test("neurodeskAutomation runs segment with seedMmJson in sinus mode and verifies artifact hashes", async ({ page }) => {
  const sample = await syntheticAirwaySinusNiiGz();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "user-cbct-sinus.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        mode: "sinus",
        maxIntensity: -450,
        graftLiftMm: 6,
        seedMmJson: "[-22, 12, 44]",
      },
    });
  });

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
  expect(Object.keys(report.artifacts).sort()).toEqual([
    "annotated",
    "mask",
    "mesh",
    "profile",
    "summary",
  ]);
  expect(report.provenance.results.mode).toBe("sinus");
  expect(Math.abs(report.provenance.results.metrics.sinus.volumeCm3 - 7.74)).toBeLessThanOrEqual(0.6);
  expect(report.provenance.results.metrics.sinus.graftVolumeCm3).toBeGreaterThan(0.5);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "mesh" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.mesh.sha256);
});

test("WebMCP omits optional parameters without overwriting currently loaded UI values", async ({ page }) => {
  const sample = await syntheticAirwaySinusNiiGz();
  await page.goto("./");

  // Pre-configure optional Z-bounds in the UI before invoking WebMCP
  await page.locator("#zMinMm").fill("14");
  await page.locator("#zMaxMm").fill("58");

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "user-cbct-ui-preserve.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    // Omit optional zMinMm and zMaxMm; only provide mode and seedMmJson
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        mode: "airway",
        seedMmJson: "[0, -16, 36]",
      },
    });
  });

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
  expect(snapshot.report.provenance.results.mode).toBe("airway");
  expect(snapshot.report.provenance.parameters.zMinMm).toBe(14);
  expect(snapshot.report.provenance.parameters.zMaxMm).toBe(58);
  await expect(page.locator("#zMinMm")).toHaveValue("14");
  await expect(page.locator("#zMaxMm")).toHaveValue("58");
});
