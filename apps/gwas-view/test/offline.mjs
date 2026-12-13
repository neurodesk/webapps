import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticGwas } from "@neurodesk/genomics-core/fixtures";

export function syntheticGwasUpload() {
  const fx = generateSyntheticGwas();
  return { name: fx.name, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.text, "utf8"), truth: fx.truth };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticGwasUpload();
  await page.locator("#datasetInput").setInputFiles({ name: sample.name, mimeType: sample.mimeType, buffer: sample.buffer });
  await expect(page.locator("#fileInfo")).toContainText(sample.name, { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("GWAS ready · 3,000 SNPs · 8 hits", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const csv = await download(row("Top hits (CSV)"));
  assert.match(csv.bytes.toString("utf8"), /rs100751,2,/);
  return { filename: csv.filename };
}
