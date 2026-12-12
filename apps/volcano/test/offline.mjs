import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticVolcano } from "@neurodesk/genomics-core/fixtures";

export function syntheticVolcanoUpload() {
  const fx = generateSyntheticVolcano();
  return { name: fx.name, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.text, "utf8"), truth: fx.truth };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticVolcanoUpload();
  await page.locator("#datasetInput").setInputFiles({ name: sample.name, mimeType: sample.mimeType, buffer: sample.buffer });
  await expect(page.locator("#fileInfo")).toContainText(sample.name, { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Plot ready · 5 up · 4 down", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const csv = await download(row("Significant hits (CSV)"));
  assert.match(csv.bytes.toString("utf8"), /FKBP5,up,/);
  return { filename: csv.filename };
}
