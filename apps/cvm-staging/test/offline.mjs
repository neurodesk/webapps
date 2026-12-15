// Offline desktop verification for CVM Staging: feeds the deterministic synthetic
// cervical spine cephalogram phantom through the UI, runs the Web Worker staging,
// and validates downloaded PNG tracing, JSON report, and CSV morphometrics.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateCvmCephPhantom } from "@neurodesk/dental-core";

export function syntheticCvmPng() {
  const phantom = generateCvmCephPhantom();
  return {
    name: phantom.filename,
    mimeType: "image/png",
    buffer: Buffer.from(phantom.pngBytes),
    phantom,
  };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticCvmPng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cvm-ceph.png", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^CVM staging complete · CS3 /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const tracing = await download(row("Annotated CVM tracing"));
  assert.equal(tracing.filename, "cvm-staging-tracing.png");
  const decodedPng = decode(new Uint8Array(tracing.bytes));
  assert.equal(decodedPng.width, sample.phantom.width);
  assert.equal(decodedPng.height, sample.phantom.height);

  const reportDl = await download(row("CVM staging report"));
  assert.equal(reportDl.filename, "cvm-staging-report.json");
  const report = JSON.parse(reportDl.bytes.toString("utf8"));
  assert.equal(report.app, "cvm-staging");
  assert.equal(report.results.calibrated, true);
  assert.equal(report.results.staging.ruleStage, "CS3");
  assert.equal(report.results.staging.ambiguous, false);
  assert.equal(Object.keys(report.landmarks).length, 13);

  const metrics = await download(row("CVM morphometrics"));
  assert.equal(metrics.filename, "cvm-staging-metrics.csv");
  const csvText = metrics.bytes.toString("utf8");
  assert.match(csvText, /c2_concavity_depth,/);
  assert.match(csvText, /c3_taper_ratio,/);
  assert.match(csvText, /mito_cvba,/);

  return { filename: reportDl.filename, stage: report.results.staging.finalStage };
}
