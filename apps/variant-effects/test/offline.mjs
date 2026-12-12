import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticVariantEffects } from "@neurodesk/genomics-core/fixtures-wave3";

export function syntheticVariantEffectsUpload() {
  const fx = generateSyntheticVariantEffects();
  return { name: fx.vcfGz.filename, mimeType: "application/gzip", buffer: Buffer.from(fx.vcfGz.bytes) };
}

export async function verifyOffline(page, { download }) {
  await page.locator("#datasetInput").setInputFiles(syntheticVariantEffectsUpload());
  await expect(page.locator("#fileInfo")).toContainText("synthetic-vep.vcf.gz", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Effects ready · 16 matched · 3 HIGH · 6 MODERATE", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.impactCounts.HIGH, 3);
  assert.equal(parsed.summary.impactCounts.MODERATE, 6);
  return { filename: summary.filename, matchedCount: parsed.summary.matchedCount };
}
