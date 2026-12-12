import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticExpressionMatrix } from "@neurodesk/genomics-core/fixtures-wave2";

export function syntheticExpressionUpload() {
  const fx = generateSyntheticExpressionMatrix();
  return {
    matrix: { name: fx.matrix.name, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.matrix.text, "utf8") },
    metadata: { name: fx.metadata.name, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.metadata.text, "utf8") },
  };
}

export async function verifyOffline(page, { download }) {
  const fx = syntheticExpressionUpload();
  await page.locator("#datasetInput").setInputFiles(fx.matrix);
  await page.locator("#metadataInput").setInputFiles(fx.metadata);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-counts.tsv", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Expression ready · 60 genes · 8 samples", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.totalGenes, 60);
  assert.equal(parsed.summary.metadataMatched, 8);
  assert.ok(parsed.summary.pc1VariancePercent > 70);
  return { filename: summary.filename, pc1: parsed.summary.pc1VariancePercent };
}
