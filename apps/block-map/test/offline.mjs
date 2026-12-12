import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticPafSynteny } from "@neurodesk/genomics-core/fixtures-wave3";

export function syntheticSyntenyUpload() {
  const fx = generateSyntheticPafSynteny();
  return { name: fx.paf.filename, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.paf.text, "utf8") };
}

export async function verifyOffline(page, { download }) {
  await page.locator("#datasetInput").setInputFiles(syntheticSyntenyUpload());
  await expect(page.locator("#fileInfo")).toContainText("synthetic-synteny.paf", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Synteny ready · 7 blocks", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.keptBlocks, 7);
  assert.equal(parsed.summary.targetContigs, 3);
  return { filename: summary.filename, keptBlocks: parsed.summary.keptBlocks };
}
