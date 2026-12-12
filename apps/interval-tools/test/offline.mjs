import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticIntervals } from "@neurodesk/genomics-core/fixtures-wave2";

export function syntheticIntervalsUpload() {
  const fx = generateSyntheticIntervals();
  return {
    trackA: { name: fx.trackA.name, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.trackA.text, "utf8") },
    trackB: { name: fx.trackB.name, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.trackB.text, "utf8") },
  };
}

export async function verifyOffline(page, { download }) {
  const fx = syntheticIntervalsUpload();
  await page.locator("#datasetInput").setInputFiles(fx.trackA);
  await page.locator("#maskInput").setInputFiles(fx.trackB);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-track-a.bed", { timeout: 30000 });
  await page.locator("#opSelect").selectOption("jaccard");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Intervals ready · 3 output · 350 bp · Jaccard 0.2414", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.intersectionBp, 350);
  assert.equal(parsed.summary.unionBp, 1450);
  return { filename: summary.filename, jaccard: parsed.summary.jaccard };
}
