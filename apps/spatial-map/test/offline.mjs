import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticSpatial } from "@neurodesk/genomics-core/fixtures-wave3";

export function syntheticSpatialUpload() {
  const fx = generateSyntheticSpatial();
  return {
    coords: { name: fx.coords.filename, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.coords.text, "utf8") },
    counts: { name: fx.counts.filename, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.counts.text, "utf8") },
  };
}

export async function verifyOffline(page, { download }) {
  const fx = syntheticSpatialUpload();
  await page.locator("#datasetInput").setInputFiles(fx.coords);
  await page.locator("#maskInput").setInputFiles(fx.counts);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-tissue-spots.tsv", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Spatial ready · 144 spots", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.nSpots, 144);
  assert.ok(parsed.summary.moransI > 0.7);
  return { filename: summary.filename, moransI: parsed.summary.moransI };
}
