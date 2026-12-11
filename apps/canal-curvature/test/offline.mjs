// Offline desktop verification for Canal Curvature: feeds a synthetic curved-canal
// periapical phantom PNG through the UI, runs the Web Worker pipeline, and validates downloads.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateCurvedCanalPhantom } from "@neurodesk/dental-core/phantoms";

export function syntheticCanalPng() {
  const phantom = generateCurvedCanalPhantom();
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
  const sample = syntheticCanalPng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText(sample.name, { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Measurement complete · Schneider /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const metrics = await download(row("Canal curvature metrics"));
  assert.equal(metrics.filename, "synthetic-periapical-curved-canal_canal_curvature.csv");
  const csvText = metrics.bytes.toString("utf8");
  assert.match(csvText, /schneider_angle,Schneider curvature angle,Curvature,/);
  assert.match(csvText, /working_length,Curved working length/);

  const annotated = await download(row("Annotated radiograph"));
  assert.equal(annotated.filename, "synthetic-periapical-curved-canal_annotated.png");
  const decodedPng = decode(new Uint8Array(annotated.bytes));
  assert.equal(decodedPng.width, sample.width);
  assert.equal(decodedPng.height, sample.height);

  const provenance = await download(row("Provenance report"));
  assert.equal(provenance.filename, "synthetic-periapical-curved-canal_provenance.json");
  const report = JSON.parse(provenance.bytes.toString("utf8"));
  assert.equal(report.app, "canal-curvature");
  assert.equal(
    report.disclaimer,
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  assert.ok(Number.isFinite(report.results.schneider.angleDeg));

  return {
    filename: metrics.filename,
    schneiderAngleDeg: report.results.schneider.angleDeg,
  };
}
