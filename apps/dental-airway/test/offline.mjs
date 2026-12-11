// Offline synthetic CBCT airway & sinus NIfTI-1 phantom fixture and desktop verification.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateAirwaySinusCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";

let cached = null;

export async function syntheticAirwaySinusNiiGz() {
  if (!cached) {
    const built = await generateAirwaySinusCbctPhantom();
    cached = {
      name: "synthetic-cbct-airway-sinus.nii.gz",
      mimeType: "application/gzip",
      buffer: Buffer.from(built.niiGz),
      groundTruth: built.groundTruth,
    };
  }
  return cached;
}

export async function verifyOffline(page, { download }) {
  const sample = await syntheticAirwaySinusNiiGz();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-airway-sinus.nii.gz", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Airway complete · Vol /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const maskDl = await download(row("Binary segmentation mask"));
  assert.equal(maskDl.filename, "airway-sinus-mask.nii.gz");
  const decoded = await decodeNiftiVolume(new Uint8Array(maskDl.bytes));
  assert.deepEqual(decoded.dims, [88, 88, 72]);

  const stlDl = await download(row("Watertight 3D surface mesh"));
  assert.equal(stlDl.filename, "airway-sinus.stl");
  const dv = new DataView(stlDl.bytes.buffer, stlDl.bytes.byteOffset, stlDl.bytes.byteLength);
  assert.ok(dv.getUint32(80, true) > 1000);
}
