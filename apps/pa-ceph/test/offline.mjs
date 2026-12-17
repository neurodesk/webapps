// Offline desktop verification for PA Ceph: feeds the deterministic synthetic
// PA frontal cephalogram phantom through the UI, runs the Web Worker analysis,
// and validates downloaded pa-ceph-tracing.png, pa-ceph-report.json, and pa-ceph-measurements.csv.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generatePaCephPhantom } from "@neurodesk/dental-core";

export function syntheticPaCephPng() {
  const phantom = generatePaCephPhantom();
  return {
    name: phantom.filename,
    mimeType: "image/png",
    buffer: Buffer.from(phantom.pngBytes),
    phantom,
  };
}

export async function uploadFixture(page) {
  const sample = syntheticPaCephPng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pa-ceph.png", {
    timeout: 60000,
  });
  return sample;
}

export async function verifyOffline(page, { download }) {
  const sample = await uploadFixture(page);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^PA analysis complete · Me /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const tracing = await download(row("Annotated PA tracing"));
  assert.equal(tracing.filename, "pa-ceph-tracing.png");
  const decodedPng = decode(new Uint8Array(tracing.bytes));
  assert.equal(decodedPng.width, sample.phantom.width);
  assert.equal(decodedPng.height, sample.phantom.height);

  const report = await download(row("PA asymmetry report"));
  assert.equal(report.filename, "pa-ceph-report.json");
  const parsedReport = JSON.parse(report.bytes.toString("utf8"));
  assert.equal(parsedReport.app, "pa-ceph");
  assert.equal(parsedReport.results.calibrated, true);
  assert.equal(parsedReport.results.landmarkCount, 19);
  assert.ok(Math.abs(parsedReport.results.summary.mentonDeviation - 4.0) < 0.01);

  const measurements = await download(row("PA measurements table"));
  assert.equal(measurements.filename, "pa-ceph-measurements.csv");
  const csvText = measurements.bytes.toString("utf8");
  assert.match(csvText, /triangle_mandibular_asymmetry,/);
  assert.match(csvText, /occlusal_cant,/);
  assert.match(csvText, /midline_me,/);
  assert.match(csvText, /ricketts_mmw_right,/);
  assert.match(csvText, /ricketts_mmw_left,/);

  return { filename: measurements.filename, summary: parsedReport.results.summary };
}
