// End-to-end workflow tests for PA Ceph against the production build:
// - Verified synthetic PA phantom loading (+4.00 mm Menton, occlusal & mandibular cants,
//   Grummons triangles, Ricketts frontal widths)
// - Strict phantom guard (renamed bytes stay uncalibrated)
// - Overlay / Original / Report views & interactive Menton landmark nudging
// - Uncalibrated px mode (no fabricated mm, exact angles/ratios/asymmetry %)
// - All 3 frozen output artifacts (pa-ceph-tracing.png, pa-ceph-report.json, pa-ceph-measurements.csv)
// - WebMCP neurodeskAutomation: 2-point ruler calibration + DICOM calibration preservation
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticPaCephPng } from "../test/offline.mjs";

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

// Build a minimal valid Explicit VR Little Endian uncompressed 8-bit DICOM with PixelSpacing.
function buildMinimalDicomWithSpacing(rows = 64, cols = 64, spacingStr = "0.25\\0.25") {
  const chunks = [];
  const push = (arr) => chunks.push(Buffer.from(arr));
  const writeTag = (group, elem, vr, dataBuf) => {
    const padded = dataBuf.length % 2 === 1 ? Buffer.concat([dataBuf, Buffer.from([vr === "OB" || vr === "OW" ? 0 : 0x20])]) : dataBuf;
    const isLong = vr === "OB" || vr === "OW" || vr === "UN";
    const hdr = Buffer.alloc(isLong ? 12 : 8);
    hdr.writeUInt16LE(group, 0);
    hdr.writeUInt16LE(elem, 2);
    hdr.write(vr, 4, 2, "ascii");
    if (isLong) {
      hdr.writeUInt16LE(0, 6);
      hdr.writeUInt32LE(padded.length, 8);
    } else {
      hdr.writeUInt16LE(padded.length, 6);
    }
    push(hdr);
    push(padded);
  };
  const u16 = (v) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v, 0);
    return b;
  };

  push(Buffer.alloc(128, 0));
  push(Buffer.from("DICM", "ascii"));

  // Group 0002 Transfer Syntax UID = Explicit VR Little Endian
  const tsUid = Buffer.from("1.2.840.10008.1.2.1", "ascii");
  writeTag(0x0002, 0x0010, "UI", tsUid);

  // Group 0028 Image Pixel Module
  writeTag(0x0028, 0x0002, "US", u16(1)); // SamplesPerPixel
  writeTag(0x0028, 0x0004, "CS", Buffer.from("MONOCHROME2", "ascii"));
  writeTag(0x0028, 0x0010, "US", u16(rows));
  writeTag(0x0028, 0x0011, "US", u16(cols));
  writeTag(0x0028, 0x0030, "DS", Buffer.from(spacingStr, "ascii"));
  writeTag(0x0028, 0x0100, "US", u16(8)); // BitsAllocated
  writeTag(0x0028, 0x0101, "US", u16(8)); // BitsStored
  writeTag(0x0028, 0x0102, "US", u16(7)); // HighBit
  writeTag(0x0028, 0x0103, "US", u16(0)); // PixelRepresentation

  const pixels = Buffer.alloc(rows * cols, 96);
  writeTag(0x7fe0, 0x0010, "OB", pixels);
  return Buffer.concat(chunks);
}

test("verified synthetic PA phantom computes Grummons & Ricketts analysis, updates on Menton nudge, handles uncalibrated mode, and downloads all 3 verified artifacts", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  const sample = syntheticPaCephPng();
  await page.context().route(example.files[0].url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      headers: { "access-control-allow-origin": "*" },
      body: sample.buffer,
    }),
  );

  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pa-ceph.png", {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("4.0 px/mm");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^PA analysis complete · Me \+4\.00 mm/, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Switch through Original, Overlay, and Report views
  for (const label of ["Original", "Overlay", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }

  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Grummons Paired Triangles (1987)");
  expect(reportText).toContain("Jugal triangle (Cg–JR–JL)");
  expect(reportText).toContain("Mandibular morphology triangle (Me–AgR–AgL)");
  expect(reportText).toContain("Occlusal plane cant (UMR–UML vs Z-plane)");
  expect(reportText).toContain("+2.96°");
  expect(reportText).toContain("Menton (Me) deviation from MSR");
  expect(reportText).toContain("+4.00");
  expect(reportText).toContain("Ricketts Frontal Transverse Widths");
  expect(reportText).toContain("Ricketts Frontal Maxillomandibular Width — Right");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Download and verify all 3 frozen artifacts
  const tracing = await downloadRow(page, "Annotated PA tracing");
  expect(tracing.name).toBe("pa-ceph-tracing.png");
  const decodedPng = decode(new Uint8Array(tracing.bytes));
  expect(decodedPng.width).toBe(640);
  expect(decodedPng.height).toBe(720);
  expect(decodedPng.channels).toBe(4);

  const reportJson = await downloadRow(page, "PA asymmetry report");
  expect(reportJson.name).toBe("pa-ceph-report.json");
  const recBefore = JSON.parse(reportJson.text);
  expect(recBefore.app).toBe("pa-ceph");
  expect(recBefore.results.calibrated).toBe(true);
  expect(recBefore.results.landmarkCount).toBe(19);
  expect(recBefore.results.summary.mentonDeviation).toBeCloseTo(4.0, 2);
  expect(recBefore.results.summary.occlusalCantDeg).toBeCloseTo(2.961, 2);
  expect(recBefore.results.summary.mandibularCantDeg).toBeCloseTo(2.663, 2);

  const csvFile = await downloadRow(page, "PA measurements table");
  expect(csvFile.name).toBe("pa-ceph-measurements.csv");
  expect(csvFile.text).toContain("triangle_mandibular_asymmetry,");
  expect(csvFile.text).toContain("occlusal_cant,");
  expect(csvFile.text).toContain("midline_me,");
  expect(csvFile.text).toContain("ricketts_mmw_right,");
  expect(csvFile.text).toContain("ricketts_mmw_left,");
  expect(csvFile.text).toContain(",mm,");
  expect(csvFile.text).toContain(",mm²,");

  // Interactive Menton nudge: move Me left in viewer (= toward Patient Right) by 20 px (-5 mm)
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Overlay", exact: true }).click();
  await page.locator("#activeLandmark").selectOption("Me");
  await page.locator("#canvas").focus();
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Shift+ArrowLeft");
  }
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^PA analysis complete · Me -1\.00 mm/, {
    timeout: 60000,
  });

  // Uncalibrated px mode: angles/ratios/asymmetry % stay exact; linear -> px, area -> px², zero mm
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#calibrationMode").selectOption("none");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("uncalibrated px");

  const uncalCsv = await downloadRow(page, "PA measurements table");
  expect(uncalCsv.text).toContain(",px,");
  expect(uncalCsv.text).toContain(",px²,");
  expect(uncalCsv.text).toContain("uncalibrated-px");
  expect(uncalCsv.text).not.toContain(",mm,");
  expect(uncalCsv.text).not.toContain(",mm²,");
});

test("strict phantom guard keeps renamed copy of synthetic bytes uncalibrated without auto-applying phantom landmarks", async ({ page }) => {
  const sample = syntheticPaCephPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: "renamed-pa-film.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("renamed-pa-film.png");
  await expect(page.locator("#fileInfo")).toContainText("uncalibrated (px)");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("uncalibrated px");
});

test("neurodeskAutomation runs 2-point ruler analysis and preserves DICOM calibration when calibration parameters are omitted", async ({ page }) => {
  const sample = syntheticPaCephPng();
  await page.goto("./");

  // 1. Run with explicit 2-point ruler on renamed PNG
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "user-pa.png",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async (landmarks) => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        msrMode: "grummons-z-perp",
        viewerLeftIsPatientRight: true,
        knownMm: 50,
        rulerP1: [408, 686],
        rulerP2: [608, 686],
        landmarksJson: JSON.stringify(landmarks),
      },
    });
  }, sample.phantom.landmarks);

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toMatch(/succeeded|failed/);

  const snapRuler = await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("snapshot"),
  );
  expect(snapRuler.error?.message ?? null).toBeNull();
  expect(Object.keys(snapRuler.report.artifacts).sort()).toEqual([
    "measurements",
    "provenance",
    "tracing",
  ]);
  expect(snapRuler.report.provenance.calibration.kind).toBe("ruler");
  expect(snapRuler.report.provenance.calibration.pixelsPerMm).toBeCloseTo(4.0, 2);
  expect(snapRuler.report.provenance.results.summary.mentonDeviation).toBeCloseTo(4.0, 2);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "measurements" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(snapRuler.report.artifacts.measurements.sha256);

  // 2. Run on DICOM with PixelSpacing 0.25\0.25 (4.0 px/mm) and NO calibration params
  const dcmBuffer = buildMinimalDicomWithSpacing(64, 64, "0.25\\0.25");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "pa-calibrated.dcm",
    mimeType: "application/dicom",
    buffer: dcmBuffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        msrMode: "grummons-z-perp",
      },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toMatch(/succeeded|failed/);

  const snapDicom = await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("snapshot"),
  );
  expect(snapDicom.error?.message ?? null).toBeNull();
  expect(snapDicom.report.provenance.calibration.kind).toBe("dicom-pixel-spacing");
  expect(snapDicom.report.provenance.calibration.pixelsPerMm).toBeCloseTo(4.0, 2);
});
