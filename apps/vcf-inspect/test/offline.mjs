import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticVcf } from "@neurodesk/genomics-core/fixtures";

export function syntheticVcfUpload() {
  const fx = generateSyntheticVcf();
  return { name: fx.name, mimeType: "application/gzip", buffer: Buffer.from(fx.bgzf), truth: fx.truth };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticVcfUpload();
  await page.locator("#datasetInput").setInputFiles({ name: sample.name, mimeType: sample.mimeType, buffer: sample.buffer });
  await expect(page.locator("#fileInfo")).toContainText(sample.name, { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("VCF ready · 11 variants · Ts/Tv 2.00", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.matchedRecords, 11);
  assert.equal(parsed.summary.tsTvRatio, 2);
  return { filename: summary.filename, variants: parsed.summary.matchedRecords };
}
