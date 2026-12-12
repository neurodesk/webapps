import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticMsa } from "@neurodesk/genomics-core/fixtures-wave2";

export function syntheticMsaUpload() {
  const fx = generateSyntheticMsa();
  return { name: fx.alignment.name, mimeType: "text/plain", buffer: Buffer.from(fx.alignment.text, "utf8") };
}

export async function verifyOffline(page, { download }) {
  await page.locator("#datasetInput").setInputFiles(syntheticMsaUpload());
  await expect(page.locator("#fileInfo")).toContainText("synthetic-kinase-msa.afa", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Alignment ready · 6 seqs × 60 cols", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.sequenceCount, 6);
  assert.equal(parsed.summary.columnCount, 60);
  assert.equal(parsed.summary.alphabet, "protein");
  return { filename: summary.filename, columnCount: parsed.summary.columnCount };
}
