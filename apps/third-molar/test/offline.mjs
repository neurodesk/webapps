// Offline desktop verification for Third Molar Risk: feeds the deterministic
// synthetic impacted third molar CBCT phantom through the UI and validates exports.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateThirdMolarCbctPhantom } from "@neurodesk/dental-core/phantoms3d";

let cachedSample = null;
export async function syntheticThirdMolarNiftiGz() {
  if (!cachedSample) {
    const phantom = await generateThirdMolarCbctPhantom();
    cachedSample = {
      name: "synthetic-cbct-third-molar.nii.gz",
      mimeType: "application/gzip",
      buffer: Buffer.from(phantom.niiGz),
      phantom,
    };
  }
  return cachedSample;
}

export async function verifyOffline(page, { download }) {
  const sample = await syntheticThirdMolarNiftiGz();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-third-molar.nii.gz", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · FDI #48 /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const pngFile = await download(row("Annotated M3/IAN 3-panel view"));
  assert.equal(pngFile.filename, "third-molar-risk.png");
  const img = decode(new Uint8Array(pngFile.bytes));
  assert.ok(img.width >= 600 && img.height >= 400);
}
