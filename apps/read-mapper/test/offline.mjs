import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticReadMapper } from "@neurodesk/genomics-core/fixtures-wave4";

export function syntheticReadMapperUpload() {
  const fx = generateSyntheticReadMapper();
  return {
    reads: { name: fx.reads.filename, mimeType: "text/plain", buffer: Buffer.from(fx.reads.text, "utf8") },
    reference: { name: fx.reference.filename, mimeType: "text/plain", buffer: Buffer.from(fx.reference.text, "utf8") },
  };
}

export async function verifyOffline(page, { download }) {
  const fx = syntheticReadMapperUpload();
  await page.locator("#datasetInput").setInputFiles(fx.reads);
  await page.locator("#maskInput").setInputFiles(fx.reference);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-reads.fastq", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Mapped 112 / 120 reads", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.mappedReads, 112);
  assert.equal(parsed.summary.unmappedReads, 8);
  return { filename: summary.filename, mappedReads: parsed.summary.mappedReads };
}
