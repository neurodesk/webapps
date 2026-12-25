import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

// Verifies DentalSegmentator offline in the packaged desktop bundle: selects the bundled CC-BY-4.0
// clinical dental CBCT, runs real nnU-Net v2 3D ONNX inference on WASM, and validates the 5-class
// uint8 NIfTI mask and volumetric JSON/CSV downloads.
export async function verifyOffline(page, { download }) {
  await selectExample(page, 'sts3d-clinical-cbct');
  await expect(page.locator('#runBtn')).toBeEnabled({ timeout: 60000 });
  await page.locator('#settingsSection').evaluate((el) => { el.open = true; });
  await page.locator('#stepSize').selectOption('1');
  await page.locator('#exportStlClass').selectOption('none');
  await page.locator('#backend').selectOption('wasm');
  await page.locator('#runBtn').click();
  await expect(page.locator('#statusText')).toContainText('Segmentation complete', { timeout: 600000 });

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;
  const mask = await download(row('Segmentation Mask'));
  const raw = gunzipSync(mask.bytes);
  assert.equal(raw.readInt16LE(70), 2, 'mask datatype must be UINT8');
  const classes = new Set(raw.subarray(352));
  assert.ok(classes.size >= 4, `expected >=4 label values (bg + >=3 dental structures), got ${classes.size}`);

  const report = await download(row('Volumetric Report'));
  const parsed = JSON.parse(report.bytes.toString('utf8'));
  assert.equal(parsed.app.id, 'dental-segmentator');
  assert.ok(parsed.detectedClasses >= 3);
  return { filename: mask.filename, detectedClasses: parsed.detectedClasses };
}
