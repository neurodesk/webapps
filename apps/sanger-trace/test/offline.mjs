import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticAb1 } from "@neurodesk/genomics-core/fixtures";

export function syntheticAb1Upload() {
  const fx = generateSyntheticAb1();
  return [
    { name: fx.name, mimeType: "application/octet-stream", buffer: Buffer.from(fx.bytes) },
    { name: "synthetic-sanger-ref.fasta", mimeType: "text/plain", buffer: Buffer.from(fx.referenceFasta, "utf8") },
  ];
}

export async function verifyOffline(page, { download }) {
  const bundle = syntheticAb1Upload();
  await page.locator("#datasetInput").setInputFiles(bundle);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-sanger.ab1", { timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Trace ready · 92 trimmed bp · 1 mixed peak(s)", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.trimmedLength, 92);
  assert.equal(parsed.summary.mixedPeaks, 1);
  assert.equal(parsed.summary.referenceMismatches, 1);
  return { filename: summary.filename, trimmedLength: parsed.summary.trimmedLength };
}
