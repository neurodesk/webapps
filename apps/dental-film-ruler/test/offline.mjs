// Offline desktop verification for Dental Film Ruler: feeds the deterministic synthetic
// calibration film phantom through the UI, runs measurement & export, and validates all outputs.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateFilmRulerPhantom } from "@neurodesk/dental-core";

export function syntheticFilmRulerPng() {
  const phantom = generateFilmRulerPhantom();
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
  const sample = syntheticFilmRulerPng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText(sample.name, { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("|P1-P2| 30.00 mm", { timeout: 60000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const metrics = await download(row("Ruler metrics"));
  assert.equal(metrics.filename, "synthetic-calibration-film_film_ruler_metrics.csv");
  const csvText = metrics.bytes.toString("utf8");
  assert.match(csvText, /seg_p1_p2,Segment \|P1-P2\|,Segments,30,mm,150/);
  assert.match(csvText, /seg_p2_p3,Segment \|P2-P3\|,Segments,40,mm,200/);
  assert.match(csvText, /seg_p1_p3,Chord \|P1-P3\|,Segments,50,mm,250/);
  assert.match(csvText, /angle_p1_p2_p3,Interior angle ∠P1-P2-P3,Angles,90,deg/);

  const annotated = await download(row("Annotated radiograph"));
  assert.equal(annotated.filename, "synthetic-calibration-film_annotated.png");
  const decodedPng = decode(new Uint8Array(annotated.bytes));
  assert.equal(decodedPng.width, sample.width);
  assert.equal(decodedPng.height, sample.height);

  const provenance = await download(row("Provenance report"));
  assert.equal(provenance.filename, "synthetic-calibration-film_provenance.json");
  const report = JSON.parse(provenance.bytes.toString("utf8"));
  assert.equal(report.app, "dental-film-ruler");
  assert.equal(report.calibration.kind, "ruler");
  assert.equal(report.calibration.pixelsPerMm, 5);
  assert.equal(report.results.segments.p1p2.mm, 30);
  assert.equal(report.results.segments.p2p3.mm, 40);
  assert.equal(report.results.segments.p1p3.mm, 50);
  assert.equal(report.results.anglesDeg.p1p2p3, 90);

  return {
    filename: metrics.filename,
    segments: report.results.segments,
    angleDeg: report.results.anglesDeg.p1p2p3,
  };
}
