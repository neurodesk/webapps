import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticFastq } from "@neurodesk/genomics-core/fixtures";

export function syntheticFastqUpload() {
  const fx = generateSyntheticFastq();
  return { name: fx.name, mimeType: "application/gzip", buffer: Buffer.from(fx.gzipped), truth: fx.truth };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticFastqUpload();
  await page.locator("#datasetInput").setInputFiles({ name: sample.name, mimeType: sample.mimeType, buffer: sample.buffer });
  await expect(page.locator("#fileInfo")).toContainText(sample.name, { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("QC complete · 200 reads", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const report = await download(row("QC report (JSON)"));
  const parsed = JSON.parse(report.bytes.toString("utf8"));
  assert.equal(parsed.summary.totalReads, 200);
  assert.equal(parsed.summary.n50, 100);
  return { filename: report.filename, reads: parsed.summary.totalReads };
}
