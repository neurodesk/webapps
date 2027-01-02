// Offline desktop verification for HistoQC: feeds a synthetic H&E PNG slide
// through the UI, runs the Web Worker pipeline, and validates all downloaded outputs.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode, encode } from "fast-png";

const SIZE = 160;

export function syntheticHistologyPng() {
  const rgba = new Uint8Array(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const o = (y * SIZE + x) * 4;
      const inTissue = x >= 20 && x < 140 && y >= 20 && y < 140;
      if (!inTissue) {
        rgba[o] = 246;
        rgba[o + 1] = 246;
        rgba[o + 2] = 246;
      } else if (x >= 28 && x < 48 && y >= 28 && y < 48) {
        // Green felt-tip pen mark
        rgba[o] = 58;
        rgba[o + 1] = 196;
        rgba[o + 2] = 148;
      } else if (x >= 100 && x < 118 && y >= 28 && y < 46) {
        // Dark artifact
        rgba[o] = 12;
        rgba[o + 1] = 10;
        rgba[o + 2] = 12;
      } else if (((x % 4 === 0 || x % 4 === 1) && (y % 4 === 0 || y % 4 === 1))) {
        // Hematoxylin-like nucleus
        rgba[o] = 130;
        rgba[o + 1] = 90;
        rgba[o + 2] = 172;
      } else {
        // Eosin-like cytoplasm
        rgba[o] = 216;
        rgba[o + 1] = 148;
        rgba[o + 2] = 192;
      }
      rgba[o + 3] = 255;
    }
  }
  const buffer = Buffer.from(encode({ width: SIZE, height: SIZE, data: rgba, channels: 4, depth: 8 }));
  return { name: "synthetic-he-slide.png", mimeType: "image/png", buffer };
}

export async function verifyOffline(page, { download }) {
  await page.locator("#imageInput").setInputFiles(syntheticHistologyPng());
  await expect(page.locator("#fileInfo")).toContainText("synthetic-he-slide.png", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^QC complete · /, { timeout: 60000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const usable = await download(row("Usable tissue mask"));
  assert.equal(usable.filename, "synthetic-he-slide_mask_use.png");
  const usablePng = decode(new Uint8Array(usable.bytes));
  assert.equal(usablePng.width, SIZE);
  assert.equal(usablePng.height, SIZE);
  assert.equal(usablePng.channels, 1);

  const tsv = await download(row("HistoQC metrics"));
  assert.equal(tsv.filename, "synthetic-he-slide_histoqc_results.tsv");
  const tsvText = tsv.bytes.toString("utf8");
  assert.match(tsvText, /^#app:\thistoqc\t/);
  assert.match(tsvText, /synthetic-he-slide\.png\t/);

  const json = await download(row("QC provenance report"));
  assert.equal(json.filename, "synthetic-he-slide_histoqc_report.json");
  const report = JSON.parse(json.bytes.toString("utf8"));
  assert.equal(report.app, "histoqc");
  assert.ok(report.metrics.pixels_to_use > 5000);
  assert.ok(report.penCountsByColor.green > 200);

  return {
    filename: tsv.filename,
    usableTissuePercent: report.metrics.usable_tissue_percent,
    pixelsToUse: report.metrics.pixels_to_use,
  };
}
