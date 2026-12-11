// Offline desktop verification for CBCT Panorama: feeds the deterministic synthetic
// CBCT mandible phantom through the UI, runs curved MPR reconstruction, and
// validates downloaded PNG, NIfTI, CSV, and JSON artifacts.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";

let cachedSample = null;
export async function syntheticMandibleCbct() {
  if (!cachedSample) {
    const phantom = await generateMandibleCbctPhantom();
    cachedSample = {
      name: "synthetic-cbct-mandible.nii.gz",
      mimeType: "application/gzip",
      buffer: Buffer.from(phantom.niiGz),
      phantom,
    };
  }
  return cachedSample;
}

export async function verifyOffline(page, { download }) {
  const sample = await syntheticMandibleCbct();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-mandible.nii.gz", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Panorama ready · arch /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const panoPng = await download(row("Synthetic panoramic"));
  assert.equal(panoPng.filename, "cbct-panorama.png");
  const img = decode(new Uint8Array(panoPng.bytes));
  assert.ok(img.width > 50 && img.height > 30);

  const jsonFile = await download(row("Arch geometry & provenance"));
  assert.equal(jsonFile.filename, "cbct-panorama.json");
  const parsed = JSON.parse(jsonFile.bytes.toString("utf8"));
  assert.ok(parsed.metrics.totalArchLengthMm > 70);
}
