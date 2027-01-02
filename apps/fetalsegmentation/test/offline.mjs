import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

// Segments the bundled dHCP 30-week 3T fetal brain example on CPU with SVRTK BOUNTI
// (19-label AttentionUNet + BET) and verifies the returned multilabel NIfTI mask and
// per-structure CSV volumetry report.
export async function verifyOffline(page, { download }) {
  await selectExample(page, 'dhcp-fetal-t2w-30w');
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
  await page.locator('#protocolSelect').selectOption('bounti');
  await page.locator('#modeSelect').selectOption('standard');
  await page.locator('#advancedSettings').evaluate((section) => { section.open = true; });
  await page.locator('#backend').selectOption('wasm');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Segmentation complete', { timeout: 300000 });

  const segmentation = await download('#resultList .nd-volume-toggle:has-text("BOUNTI 19-label mask") .nd-download-btn');
  assert.equal(segmentation.filename, 'dhcp-fetal-t2w-30w-mask-brain_bounti-19.nii.gz');
  const nifti = gunzipSync(segmentation.bytes);
  assert.deepEqual([nifti.readInt16LE(42), nifti.readInt16LE(44), nifti.readInt16LE(46)], [180, 221, 180]);
  assert.equal(nifti.readInt16LE(70), 2, 'labels are uint8');
  const labels = new Set(nifti.subarray(352));
  assert.equal(labels.size, 20, `expected 20 classes (0..19), got ${labels.size}`);

  const csv = await download('#resultList .nd-volume-toggle:has-text("Volumetry report (CSV)") .nd-download-btn');
  assert.equal(csv.filename, 'dhcp-fetal-t2w-30w-mask-brain_bounti-19-volumetry.csv');
  const csvText = Buffer.from(csv.bytes).toString('utf8');
  assert.ok(csvText.includes('Cortical GM Left'), 'CSV includes Cortical GM Left');
  assert.ok(csvText.includes('volume_ml'), 'CSV includes volume_ml column');
  return { filename: segmentation.filename, csvFilename: csv.filename, structures: labels.size - 1 };
}
