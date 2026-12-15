// Offline desktop verification for Mandible Indices: feeds the deterministic
// synthetic panoramic OPG phantom through the UI, runs the Web Worker pipeline,
// and validates downloaded metrics CSV, cortical profiles JSON, annotated PNG,
// and provenance JSON outputs.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generatePanoramicPhantom } from "@neurodesk/dental-core/phantoms";

export function syntheticOpgPng() {
  const phantom = generatePanoramicPhantom();
  return {
    name: phantom.name,
    mimeType: "image/png",
    buffer: Buffer.from(phantom.png),
    truth: phantom.truth,
  };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticOpgPng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-opg.png", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Indices ready · Right MI 4\.00 mm, Left MI 3\.00 mm/, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (stage) => `#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-download-btn`;

  const metrics = await download(row("metrics"));
  assert.equal(metrics.filename, "synthetic-opg_mandible_indices.csv");
  const csvText = metrics.bytes.toString("utf8");
  assert.match(csvText, /mi_right,.*Patient Right \(Image Left\).*,4,mm/);
  assert.match(csvText, /mi_left,.*Patient Left \(Image Right\).*,3,mm/);
  assert.match(csvText, /habets_asymmetry_signed,.*Ramus height asymmetry \(Co–Go, Habets-type index\)/);

  const profiles = await download(row("profiles"));
  assert.equal(profiles.filename, "synthetic-opg_cortical_profiles.json");
  const profilesObj = JSON.parse(profiles.bytes.toString("utf8"));
  assert.ok(profilesObj.profiles.R.samples.length > 40);
  assert.ok(profilesObj.profiles.L.samples.length > 40);

  const annotated = await download(row("annotated"));
  assert.equal(annotated.filename, "synthetic-opg_annotated.png");
  const decodedAnnotated = decode(new Uint8Array(annotated.bytes));
  assert.equal(decodedAnnotated.width, 768);
  assert.equal(decodedAnnotated.height, 384);

  const provenance = await download(row("provenance"));
  assert.equal(provenance.filename, "synthetic-opg_provenance.json");
  const report = JSON.parse(provenance.bytes.toString("utf8"));
  assert.equal(report.app, "mandible-indices");
  assert.match(report.habetsPositioningCaveat, /6%/);
  assert.ok(Math.abs(report.results.summary.right.mentalIndex - 4.0) < 1e-6);
  assert.ok(Math.abs(report.results.summary.left.mentalIndex - 3.0) < 1e-6);

  return {
    filename: metrics.filename,
    rightMiMm: report.results.summary.right.mentalIndex,
    leftMiMm: report.results.summary.left.mentalIndex,
  };
}
