import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticPcrTemplate } from "@neurodesk/genomics-core/fixtures-wave2";

export function syntheticPrimerTemplateUpload() {
  const fx = generateSyntheticPcrTemplate();
  return { name: fx.template.name, mimeType: "text/plain", buffer: Buffer.from(fx.template.text, "utf8") };
}

export async function verifyOffline(page, { download }) {
  await page.locator("#datasetInput").setInputFiles(syntheticPrimerTemplateUpload());
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pcr-template.fasta", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Primers checked · 1 amplicon(s) · 420 bp", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.ampliconCount, 1);
  assert.equal(parsed.summary.leadAmpliconBp, 420);
  return { filename: summary.filename, ampliconBp: parsed.summary.leadAmpliconBp };
}
