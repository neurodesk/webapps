import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticBamCoverage } from "@neurodesk/genomics-core/fixtures-wave3";

export function syntheticCoverageUpload() {
  const fx = generateSyntheticBamCoverage();
  return {
    bam: { name: fx.bam.filename, mimeType: "application/octet-stream", buffer: Buffer.from(fx.bam.bytes) },
    bai: { name: fx.bai.filename, mimeType: "application/octet-stream", buffer: Buffer.from(fx.bai.bytes) },
    bed: { name: fx.bed.filename, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.bed.text, "utf8") },
  };
}

export async function verifyOffline(page, { download }) {
  const fx = syntheticCoverageUpload();
  await page.locator("#datasetInput").setInputFiles([fx.bam, fx.bai]);
  await page.locator("#maskInput").setInputFiles(fx.bed);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-panel.bam", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Coverage ready · mean 23.2×", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.ok(Math.abs(parsed.summary.meanDepth - 23.1818) < 0.01);
  return { filename: summary.filename, meanDepth: parsed.summary.meanDepth };
}
