import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { pinnedDentalGzip } from '../../../test-utils/dental-offline.mjs';
import examples from "../../../test/example-fixtures/dental-airway.json" with { type: "json" };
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
      buffer: pinnedDentalGzip(built.niiGz, examples[0].files[0]),
      groundTruth: built.groundTruth,
    };
  }
  return cached;
}

export async function uploadFixture(page) {
  await uploadFiles(page, [["#imageInput", await syntheticAirwaySinusNiiGz()]]);
}

export async function verifyOffline(page, { download }) {
  await uploadFixture(page);
  await expect(page.locator("#fileInfo")).toContainText(examples[0].files[0].name, {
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
