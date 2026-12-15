// End-to-end workflow tests for Mandibular Canal Tracer against the production build:
// real pinned synthetic mandible CBCT loading, 3D canal tracing, Report inspection,
// verified downloads of STL / NIfTI mask / PNG / CSV / JSON, and WebMCP automation.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { syntheticMandibleNifti } from "../test/offline.mjs";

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

test("real pinned example traces right mandibular canal, inspects metrics, and downloads verified STL, NIfTI mask, PNG, CSV, and JSON", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Canal traced \(right\)/, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);

  // Switch to Report view and inspect morphometry metrics
  await page
    .locator("nd-viewer-toolbar")
    .getByRole("button", { name: "Report", exact: true })
    .click();
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Right mandible");
  expect(reportText).toContain("3D canal arc length");
  expect(reportText).toContain("Mean canal lumen diameter");
  expect(reportText).toContain("Lowest canal Z position");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Switch back to MPR and verify slice slider interaction works
  await page
    .locator("nd-viewer-toolbar")
    .getByRole("button", { name: "MPR", exact: true })
    .click();
  await expect(page.locator("#sliceSliders")).toBeVisible();

  // Download and verify all 5 artifacts
  const stl = await downloadRow(page, "Mandibular canal mesh");
  expect(stl.name).toBe("mandibular-canal.stl");
  const stlDv = new DataView(stl.bytes.buffer, stl.bytes.byteOffset, stl.bytes.byteLength);
  const tris = stlDv.getUint32(80, true);
  expect(tris).toBeGreaterThanOrEqual(200);
  expect(stl.bytes.byteLength).toBe(84 + tris * 50);

  const mask = await downloadRow(page, "3D canal label mask");
  expect(mask.name).toBe("mandibular-canal-mask.nii.gz");
  expect(mask.bytes[0]).toBe(0x1f);
  expect(mask.bytes[1]).toBe(0x8b);
  const decodedMask = await decodeNiftiVolume(new Uint8Array(mask.bytes));
  expect(decodedMask.dims).toEqual([96, 88, 64]);
  expect(decodedMask.datatype).toBe("UINT8");
  let maskOnes = 0;
  for (let i = 0; i < decodedMask.data.length; i++) {
    if (decodedMask.data[i] === 1) maskOnes++;
  }
  expect(maskOnes).toBeGreaterThan(100);

  const png = await downloadRow(page, "Annotated multiplanar view");
  expect(png.name).toBe("mandibular-canal.png");
  const decodedPng = decode(new Uint8Array(png.bytes));
  expect(decodedPng.width).toBe(1200);
  expect(decodedPng.height).toBe(420);
  expect(decodedPng.channels).toBe(4);

  const csv = await downloadRow(page, "Centerline & diameter profile");
  expect(csv.name).toBe("mandibular-canal.csv");
  expect(csv.text).toMatch(
    /^station,side,arc_mm,x_mm,y_mm,z_mm,diameter_mm,radius_mm,lumen_grey_value,wall_rays,quality\n/,
  );
  expect(csv.text.trim().split("\n").length).toBeGreaterThanOrEqual(25);

  const jsonFile = await downloadRow(page, "Canal morphometry report");
  expect(jsonFile.name).toBe("mandibular-canal.json");
  const rec = JSON.parse(jsonFile.text);
  expect(rec.app).toBe("canal-tracer");
  expect(rec.coordinateSystem).toBe("scanner-RAS-mm");
  expect(rec.intensityScale).toBe("relative-cbct-grey-value");
  expect(rec.input.verifiedSyntheticPhantom).toBe(true);
  expect(rec.summary.lengthMm).toBeGreaterThanOrEqual(29);
  expect(rec.summary.lengthMm).toBeLessThanOrEqual(50);
  expect(Math.abs(rec.summary.meanDiameterMm - 3.2)).toBeLessThanOrEqual(1.0);
  expect(rec.summary.maskVoxelCount).toBe(maskOnes);
  expect(rec.summary.stlTriangleCount).toBe(tris);
});

test("neurodeskAutomation runs trace with rootApexMmJson and verifies all 5 artifacts", async ({ page }) => {
  const sample = await syntheticMandibleNifti();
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
        side: "left",
        targetIntensity: -200,
        rootApexMmJson: "[-20.7, 10.9, 2.5]",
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
    "profile",
    "provenance",
    "stl",
  ]);
  expect(report.provenance.summary.side).toBe("left");
  expect(report.provenance.summary.rootApex).not.toBeNull();
  expect(report.provenance.summary.rootApex.centerlineDistanceMm).toBeGreaterThan(0);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "stl" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.stl.sha256);
});

test("neurodeskAutomation rejects arbitrary CBCT without explicit seeds and succeeds with explicit startMmJson/endMmJson", async ({ page }) => {
  const sample = await syntheticMandibleNifti();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-patient-cbct.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: { side: "right", targetIntensity: -200 },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 30000 },
    )
    .toBe("failed");

  const failedSnap = await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("snapshot"),
  );
  expect(failedSnap.error?.message).toContain("Place both Mandibular Foramen");

  // Re-adopt and re-run with explicit startMmJson and endMmJson
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-patient-cbct.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  const startJson = JSON.stringify(sample.phantom.groundTruth.rightCanalStartMm);
  const endJson = JSON.stringify(sample.phantom.groundTruth.rightCanalEndMm);
  await page.evaluate(
    async ({ startMmJson, endMmJson }) => {
      await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
      await globalThis.neurodeskAutomation.dispatch("start", {
        parameters: {
          side: "right",
          targetIntensity: -200,
          startMmJson,
          endMmJson,
        },
      });
    },
    { startMmJson: startJson, endMmJson: endJson },
  );

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toBe("succeeded");
});

test("neurodeskAutomation preserves loaded UI settings when optional parameters are omitted", async ({ page }) => {
  const sample = await syntheticMandibleNifti();
  await page.goto("./");

  // Set non-default UI settings before invoking WebMCP with omitted parameters.
  await page.locator("#side").selectOption("left");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#targetIntensity").fill("-150");

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: sample.name,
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
      { timeout: 60000 },
    )
    .toBe("succeeded");

  const snapshot = await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("snapshot"),
  );
  expect(snapshot.report.provenance.summary.side).toBe("left");
  expect(snapshot.report.provenance.parameters.targetGreyValue).toBe(-150);
});
