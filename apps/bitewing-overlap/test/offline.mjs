// Offline desktop verification for Bitewing Contact Overlap: feeds the deterministic
// synthetic bitewing phantom through the UI, runs the Web Worker, and validates all downloads.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateBitewingPhantom } from "@neurodesk/dental-core";

export function syntheticBitewingPng() {
  const phantom = generateBitewingPhantom();
  return {
    name: phantom.name,
    mimeType: "image/png",
    buffer: Buffer.from(phantom.png),
    width: phantom.width,
    height: phantom.height,
    truth: phantom.truth,
  };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticBitewingPng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-bitewing.png", { timeout: 60000 });
  await expect(page.locator("#pixelsPerMm")).toHaveValue("10");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Overlap quantified", { timeout: 60000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const metrics = await download(row("Overlap metrics"));
  assert.equal(metrics.filename, "synthetic-bitewing_bitewing_overlap.csv");
  const csvText = metrics.bytes.toString("utf8");
  assert.match(csvText, /c1,46–45,46–45,lower,local,100,90,10,9,0,0,4,0\.4,0,0,open,/);
  assert.match(csvText, /c2,45–44,45–44,lower,local,100,100,10,10,12,1\.2,0,0,12,12,moderate,/);
  assert.match(csvText, /c3,16–15,16–15,upper,local,110,110,11,11,24,2\.4,0,0,21\.82,21\.82,severe,/);

  const annotated = await download(row("Annotated radiograph"));
  assert.equal(annotated.filename, "synthetic-bitewing_annotated.png");
  const decodedPng = decode(new Uint8Array(annotated.bytes));
  assert.equal(decodedPng.width, sample.width);
  assert.equal(decodedPng.height, sample.height);

  const provenance = await download(row("Provenance report"));
  assert.equal(provenance.filename, "synthetic-bitewing_provenance.json");
  const report = JSON.parse(provenance.bytes.toString("utf8"));
  assert.equal(report.app, "bitewing-overlap");
  assert.equal(report.calibration.pixelsPerMm, 10);
  assert.equal(report.results.summary.openCount, 1);
  assert.equal(report.results.summary.moderateCount, 1);
  assert.equal(report.results.summary.severeCount, 1);
  assert.equal(report.results.contacts[1].radiopacityConfirmed, true);
  assert.equal(report.results.contacts[2].radiopacityConfirmed, true);

  return { filename: metrics.filename, summary: report.results.summary };
}
