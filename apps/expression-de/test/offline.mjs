import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticExpressionDe } from "@neurodesk/genomics-core/fixtures-wave4";

export function syntheticExpressionDeUpload() {
  const fx = generateSyntheticExpressionDe();
  return {
    counts: { name: fx.counts.filename, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.counts.text, "utf8") },
    design: { name: fx.design.filename, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.design.text, "utf8") },
  };
}

export async function verifyOffline(page, { download }) {
  const fx = syntheticExpressionDeUpload();
  await page.locator("#datasetInput").setInputFiles(fx.counts);
  await page.locator("#maskInput").setInputFiles(fx.design);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-de-counts.tsv", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Treated vs Control: 10 up, 10 down", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.upRegulated, 10);
  assert.equal(parsed.summary.downRegulated, 10);
  return { filename: summary.filename, upRegulated: parsed.summary.upRegulated, downRegulated: parsed.summary.downRegulated };
}
