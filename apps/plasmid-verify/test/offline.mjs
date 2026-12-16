import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticPlasmidVerify } from "@neurodesk/genomics-core/fixtures-wave4";

export function syntheticPlasmidVerifyUpload() {
  const fx = generateSyntheticPlasmidVerify();
  return {
    reads: { name: fx.reads.filename, mimeType: "text/plain", buffer: Buffer.from(fx.reads.text, "utf8") },
    reference: { name: fx.reference.filename, mimeType: "text/plain", buffer: Buffer.from(fx.reference.text, "utf8") },
  };
}

export async function uploadFixture(page) {
  const fx = syntheticPlasmidVerifyUpload();
  await page.locator("#datasetInput").setInputFiles(fx.reads);
  await page.locator("#maskInput").setInputFiles(fx.reference);
}

export async function verifyOffline(page, { download }) {
  await uploadFixture(page);
  await expect(page.locator("#fileInfo")).toContainText("pSYN-verify-reads.fastq", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Verified pSYN_Verify:", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.match(parsed.summary.verdict, /^VARIANTS FOUND/);
  assert.ok(parsed.summary.variantCount >= 2);
  return { filename: summary.filename, variantCount: parsed.summary.variantCount };
}
