import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticSingleCell } from "@neurodesk/genomics-core/fixtures-wave3";

export function syntheticSingleCellUpload() {
  const fx = generateSyntheticSingleCell();
  return [
    { name: fx.matrixGz.filename, mimeType: "application/gzip", buffer: Buffer.from(fx.matrixGz.bytes) },
    { name: fx.barcodes.filename, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.barcodes.text, "utf8") },
    { name: fx.features.filename, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.features.text, "utf8") },
    { name: fx.embeddings.filename, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.embeddings.text, "utf8") },
  ];
}

export async function verifyOffline(page, { download }) {
  await page.locator("#datasetInput").setInputFiles(syntheticSingleCellUpload());
  await expect(page.locator("#fileInfo")).toContainText("matrix.mtx.gz", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Atlas ready · 120 cells · 3 clusters", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.nCells, 120);
  assert.equal(parsed.summary.clusterCount, 3);
  return { filename: summary.filename, nCells: parsed.summary.nCells };
}
