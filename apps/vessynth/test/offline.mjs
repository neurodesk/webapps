import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { expect } from "@playwright/test";
import { selectExample } from "../../../test-utils/load-example.mjs";

// The installed desktop app segments the bundled 64^3 Lausanne 3T TOF-MRA Circle-of-Willis
// example using the default 64/32 (8x overlap) preset on CPU and verifies both vessel voxel
// count (~6,695, ref container 6,696) and physical mm^3/mL volume (~1.03 mL, 1,030 mm^3).
export async function verifyOffline(page, { download }) {
  await selectExample(page, "lausanne-tof-cow-64");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30000 });
  await page.locator("#advancedSettings").evaluate((section) => { section.open = true; });
  await page.locator("#backend").selectOption("wasm");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Segmentation complete · 1\.0[0-9] mL /, { timeout: 180000 });

  const binary = await download('#resultList .nd-volume-toggle:has-text("Vessel mask") .nd-download-btn');
  assert.equal(binary.filename, "sub-000_ses-20110101_desc-cow64_angio_vessynth_tof_vessels_binary.nii.gz");
  const nifti = gunzipSync(binary.bytes);
  assert.deepEqual([nifti.readInt16LE(42), nifti.readInt16LE(44), nifti.readInt16LE(46)], [64, 64, 64]);
  assert.equal(nifti.readInt16LE(70), 2, "binary vessel mask is uint8");
  assert.equal(nifti.readInt16LE(252), 1, "qform_code preserved from input");
  assert.equal(nifti.readInt16LE(254), 1, "sform_code preserved from input");

  const voxels = nifti.subarray(352);
  let vesselVoxels = 0;
  for (let i = 0; i < voxels.length; i++) {
    if (voxels[i] === 1) vesselVoxels++;
  }
  assert.ok(Math.abs(vesselVoxels - 6695) <= 150, `unexpected vessel voxel count ${vesselVoxels} (expected ~6695)`);

  const prob = await download('#resultList .nd-volume-toggle:has-text("Vessel probability") .nd-download-btn');
  assert.equal(prob.filename, "sub-000_ses-20110101_desc-cow64_angio_vessynth_tof_vessels_prob.nii.gz");
  const probNifti = gunzipSync(prob.bytes);
  assert.equal(probNifti.readInt16LE(70), 16, "probability map is float32");

  const csv = await download('#resultList .nd-volume-toggle:has-text("Vessel metrics") .nd-download-btn');
  const [csvHeader, csvRow] = Buffer.from(csv.bytes).toString("utf8").trim().split("\n").map((line) => line.split(","));
  const volumeMm3 = Number(csvRow[csvHeader.indexOf("vessel_volume_mm3")]);
  const volumeMl = Number(csvRow[csvHeader.indexOf("vessel_volume_ml")]);
  assert.ok(volumeMm3 > 950 && volumeMm3 < 1100, `expected physical volume ~1030 mm^3, got ${volumeMm3}`);
  assert.ok(volumeMl > 0.95 && volumeMl < 1.1, `expected physical volume ~1.03 mL, got ${volumeMl}`);

  const json = await download('#resultList .nd-volume-toggle:has-text("Run summary") .nd-download-btn');
  assert.equal(json.filename, "sub-000_ses-20110101_desc-cow64_angio_vessynth_tof_summary.json");
  const summaryJson = JSON.parse(Buffer.from(json.bytes).toString("utf8"));
  assert.equal(summaryJson.modality, "TOF");
  assert.equal(summaryJson.provenance.model.id, "TOF");
  assert.ok(summaryJson.metrics.vesselVolumeMm3 > 950 && summaryJson.metrics.vesselVolumeMm3 < 1100);

  return {
    filename: binary.filename,
    vesselVoxels,
    volumeMl,
  };
}
