import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticPlasmid } from "@neurodesk/genomics-core/fixtures";

export function syntheticPlasmidUpload() {
  const fx = generateSyntheticPlasmid();
  return { name: fx.name, mimeType: "text/plain", buffer: Buffer.from(fx.text, "utf8"), truth: fx.truth };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticPlasmidUpload();
  await page.locator("#datasetInput").setInputFiles({ name: sample.name, mimeType: sample.mimeType, buffer: sample.buffer });
  await expect(page.locator("#fileInfo")).toContainText("pSYN19.gb", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Map ready · pSYN19 (2,400 bp)", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.length, 2400);
  assert.equal(parsed.summary.featureCount, 3);
  return { filename: summary.filename, length: parsed.summary.length };
}
