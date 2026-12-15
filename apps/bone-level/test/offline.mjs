// Offline desktop verification for Bone Level: feeds the deterministic synthetic
// periapical molar phantom through the UI, runs the Web Worker measurement,
// and validates downloaded CSV, annotated PNG, and JSON provenance outputs.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generatePeriapicalBonePhantom } from "@neurodesk/dental-core/phantoms";

export function syntheticPeriapicalPng() {
  const phantom = generatePeriapicalBonePhantom();
  return {
    name: phantom.name,
    mimeType: "image/png",
    buffer: Buffer.from(phantom.png),
    truth: phantom.truth,
  };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticPeriapicalPng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-periapical-molar.png", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Measurement complete · Tooth 46 · M 25.0% · D 40.0%", {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const metrics = await download(row("Bone level metrics"));
  assert.equal(metrics.filename, "synthetic-periapical-molar_bone_level.csv");
  const csvText = metrics.bytes.toString("utf8");
  assert.match(csvText, /mesial,46,46,fdi,schei_bone_loss_percent,25,%/);
  assert.match(csvText, /mesial,46,46,fdi,cej_to_crest_projected,3\.5,mm/);
  assert.match(csvText, /distal,46,46,fdi,schei_bone_loss_percent,40,%/);
  assert.match(csvText, /distal,46,46,fdi,cej_to_crest_projected,5\.6,mm/);

  const annotated = await download(row("Annotated radiograph"));
  assert.equal(annotated.filename, "synthetic-periapical-molar_annotated.png");
  const decodedPng = decode(new Uint8Array(annotated.bytes));
  assert.equal(decodedPng.width, 512);
  assert.equal(decodedPng.height, 512);

  const provenance = await download(row("Provenance report"));
  assert.equal(provenance.filename, "synthetic-periapical-molar_provenance.json");
  const report = JSON.parse(provenance.bytes.toString("utf8"));
  assert.equal(report.app, "bone-level");
  assert.equal(report.results.sites.mesial.scheiPercent, 25);
  assert.equal(report.results.sites.mesial.cejToCrestMm, 3.5);
  assert.equal(report.results.sites.distal.scheiPercent, 40);
  assert.equal(report.results.sites.distal.cejToCrestMm, 5.6);

  return {
    filename: metrics.filename,
    mesialPct: report.results.sites.mesial.scheiPercent,
    distalPct: report.results.sites.distal.scheiPercent,
  };
}
