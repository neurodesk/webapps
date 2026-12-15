// Offline desktop verification for Soft Profile: feeds the deterministic synthetic
// soft-tissue lateral profile phantom through the UI, runs the Web Worker analysis,
// and validates downloaded tracing PNG, report JSON, and measurements CSV.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateSoftProfilePhantom } from "@neurodesk/dental-core";

export function syntheticSoftProfilePng() {
  const phantom = generateSoftProfilePhantom();
  return {
    name: phantom.filename,
    mimeType: "image/png",
    buffer: Buffer.from(phantom.pngBytes),
    phantom,
  };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticSoftProfilePng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-soft-profile.png", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · H-angle /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const tracing = await download(row("Annotated soft-profile tracing"));
  assert.equal(tracing.filename, "soft-profile-tracing.png");
  const decodedPng = decode(new Uint8Array(tracing.bytes));
  assert.equal(decodedPng.width, sample.phantom.width);
  assert.equal(decodedPng.height, sample.phantom.height);

  const reportDl = await download(row("Soft-profile report"));
  assert.equal(reportDl.filename, "soft-profile-report.json");
  const report = JSON.parse(reportDl.bytes.toString("utf8"));
  assert.equal(report.app, "soft-profile");
  assert.equal(report.results.calibrated, true);
  assert.equal(report.calibration.pixelsPerMm, 3);
  assert.equal(report.results.facing, "right");
  assert.equal(report.results.landmarkCount, 16);
  assert.equal(report.results.merrifieldTangentLip, "Li");

  const csvDl = await download(row("Soft-profile measurements"));
  assert.equal(csvDl.filename, "soft-profile-measurements.csv");
  const csvText = csvDl.bytes.toString("utf8");
  assert.match(csvText, /e_line_ls,/);
  assert.match(csvText, /s_line_ls,/);
  assert.match(csvText, /h_angle,/);
  assert.match(csvText, /z_angle,/);
  assert.match(csvText, /nasolabial_angle,/);
  assert.match(csvText, /,mm,/);

  return { filename: csvDl.filename, summary: report.results.summary };
}
