// Offline desktop verification for Ceph Tracer: feeds the deterministic synthetic
// lateral cephalogram phantom through the UI, runs the Web Worker analysis, and
// validates downloaded CSV, landmarks JSON, annotated PNG, and provenance JSON.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateLateralCephPhantom } from "@neurodesk/dental-core/phantoms";

export function syntheticCephPng() {
  const phantom = generateLateralCephPhantom();
  return {
    name: phantom.name,
    mimeType: "image/png",
    buffer: Buffer.from(phantom.png),
    phantom,
  };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticCephPng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-lateral-ceph-t1.png", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · SNA /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const metrics = await download(row("Cephalometric metrics"));
  assert.equal(metrics.filename, "synthetic-lateral-ceph-t1_ceph_metrics.csv");
  const csvText = metrics.bytes.toString("utf8");
  assert.match(csvText, /sna,/);
  assert.match(csvText, /anb,/);
  assert.match(csvText, /co_a,/);
  assert.match(csvText, /co_gn,/);
  assert.match(csvText, /mm_diff,/);
  assert.match(csvText, /saddle_angle,/);
  assert.match(csvText, /cranial_base_angle,/);
  assert.match(csvText, /wits,/);

  const landmarks = await download(row("Traced landmarks"));
  assert.equal(landmarks.filename, "synthetic-lateral-ceph-t1_landmarks.json");
  const lmJson = JSON.parse(landmarks.bytes.toString("utf8"));
  assert.equal(Object.keys(lmJson.landmarks).length, 21);
  assert.equal(lmJson.calibration.pixelsPerMm, 2);

  const annotated = await download(row("Annotated cephalogram"));
  assert.equal(annotated.filename, "synthetic-lateral-ceph-t1_annotated.png");
  const decodedPng = decode(new Uint8Array(annotated.bytes));
  assert.equal(decodedPng.width, sample.phantom.width);
  assert.equal(decodedPng.height, sample.phantom.height);

  const provenance = await download(row("Provenance report"));
  assert.equal(provenance.filename, "synthetic-lateral-ceph-t1_provenance.json");
  const report = JSON.parse(provenance.bytes.toString("utf8"));
  assert.equal(report.app, "ceph-tracer");
  assert.equal(report.results.calibrated, true);
  assert.equal(report.results.landmarkCount, 21);

  return { filename: metrics.filename, summary: report.results.summary };
}
