import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticGenomeTracks } from "@neurodesk/genomics-core/fixtures-wave2";

export function syntheticTracksUpload() {
  const fx = generateSyntheticGenomeTracks();
  return [
    { name: fx.gff3.name, mimeType: "text/plain", buffer: Buffer.from(fx.gff3.text, "utf8") },
    { name: fx.bed.name, mimeType: "text/plain", buffer: Buffer.from(fx.bed.text, "utf8") },
    { name: fx.bedgraph.name, mimeType: "text/plain", buffer: Buffer.from(fx.bedgraph.text, "utf8") },
  ];
}

export async function verifyOffline(page, { download }) {
  await page.locator("#datasetInput").setInputFiles(syntheticTracksUpload());
  await expect(page.locator("#fileInfo")).toContainText("synthetic-genes.gff3", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Tracks ready · 3 tracks · 12 features in view", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.trackCount, 3);
  assert.equal(parsed.summary.featuresInRegion, 12);
  return { filename: summary.filename, trackCount: parsed.summary.trackCount };
}
