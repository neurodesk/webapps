import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateSyntheticNewick } from "@neurodesk/genomics-core/fixtures-wave2";

export function syntheticTreeUpload() {
  const fx = generateSyntheticNewick();
  return {
    tree: { name: fx.tree.name, mimeType: "text/plain", buffer: Buffer.from(fx.tree.text, "utf8") },
    metadata: { name: fx.metadata.name, mimeType: "text/tab-separated-values", buffer: Buffer.from(fx.metadata.text, "utf8") },
  };
}

export async function verifyOffline(page, { download }) {
  const fx = syntheticTreeUpload();
  await page.locator("#datasetInput").setInputFiles(fx.tree);
  await page.locator("#metadataInput").setInputFiles(fx.metadata);
  await expect(page.locator("#fileInfo")).toContainText("synthetic-vertebrates.nwk", { timeout: 30000 });
  await page.locator("#rootingSelect").selectOption("midpoint");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Tree ready · 10 tips · midpoint rooting", { timeout: 60000 });
  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const summary = await download(row("Summary report (JSON)"));
  const parsed = JSON.parse(summary.bytes.toString("utf8"));
  assert.equal(parsed.summary.tipCount, 10);
  assert.equal(parsed.summary.metadataMatched, 10);
  return { filename: summary.filename, tipCount: parsed.summary.tipCount };
}
