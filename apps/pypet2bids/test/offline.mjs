import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { expect } from "@playwright/test";
import { unzipSync } from "fflate";
import { selectExample } from "../../../test-utils/load-example.mjs";

// Offline desktop verification: loads the bundled real GE SIGNA PET/MR [18F]FDG
// phantom DICOM series, converts to PET-BIDS NIfTI + JSON + BIDS ZIP, and verifies
// exact dimensions, affine, and PET-BIDS sidecar parity with pypet2bids 1.6.0.
export async function verifyOffline(page, { download }) {
  await selectExample(page, "ge-signa-petmr-aarhus");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Converted sub-01_trc-FDG_pet", {
    timeout: 60000,
  });

  const niftiDl = await download('#resultList .nd-volume-toggle[data-stage="nifti"] .nd-download-btn');
  assert.equal(niftiDl.filename, "sub-01_trc-FDG_pet.nii.gz");
  const raw = gunzipSync(niftiDl.bytes);
  assert.deepEqual([raw.readInt16LE(42), raw.readInt16LE(44), raw.readInt16LE(46)], [128, 128, 89]);
  assert.equal(raw.readInt16LE(70), 16, "PET volume is float32");
  assert.ok(Math.abs(raw.readFloatLE(280) - -1.953125) < 1e-5);
  assert.ok(Math.abs(raw.readFloatLE(320) - 2.78) < 1e-3);

  const jsonDl = await download('#resultList .nd-volume-toggle[data-stage="sidecar"] .nd-download-btn');
  assert.equal(jsonDl.filename, "sub-01_trc-FDG_pet.json");
  const meta = JSON.parse(jsonDl.bytes.toString("utf8"));
  assert.equal(meta.Manufacturer, "GE");
  assert.equal(meta.ManufacturersModelName, "SIGNA PET/MR");
  assert.equal(meta.TracerName, "FDG");
  assert.equal(meta.TracerRadionuclide, "18Fluorine");
  assert.ok(Math.abs(meta.InjectedRadioactivity - 20.92499) < 1e-4);
  assert.deepEqual(meta.FrameTimesStart, [0]);
  assert.deepEqual(meta.FrameDuration, [600]);
  assert.deepEqual(meta.DecayCorrectionFactor, [1.0319]);
  assert.deepEqual(meta.ScatterFraction, [0.304542]);
  assert.equal(meta.TimeZero, "13:46:53");

  const zipDl = await download('#resultList .nd-volume-toggle[data-stage="bidsZip"] .nd-download-btn');
  assert.equal(zipDl.filename, "sub-01_pet-bids.zip");
  const files = Object.keys(unzipSync(new Uint8Array(zipDl.bytes)));
  assert.ok(files.includes("dataset_description.json"));
  assert.ok(files.includes("sub-01/pet/sub-01_trc-FDG_pet.nii.gz"));
  assert.ok(files.includes("sub-01/pet/sub-01_trc-FDG_pet.json"));

  return { filename: niftiDl.filename, bytes: niftiDl.bytes.length };
}
