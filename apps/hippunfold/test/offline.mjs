import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

export async function verifyOffline(page, { download }) {
  await selectExample(page, 'ds002168-t1w');
  await expect(page.locator('#fileInfo')).toContainText('sub-1425_T1w.nii.gz', { timeout: 120_000 });
  await expect(page.locator('#runButton')).toBeEnabled();

  await page.locator('#hemispheres').selectOption('R');
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#density').selectOption('512');
  await page.locator('#folds').selectOption('1');
  // Keep inference off the desktop viewer's GPU during offline verification.
  await page.locator('#backend').selectOption('wasm');
  await page.locator('#runN4').uncheck();

  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Complete', { timeout: 15 * 60 * 1000 });
  await expect(page.locator('#volumeTable tbody tr')).toHaveCount(8);

  const sf = await download('#resultList .nd-volume-toggle[data-stage="subfields_R"] .nd-download-btn');
  const sfRaw = gunzipSync(sf.bytes);
  assert.equal(sfRaw.readInt32LE(0), 348, 'Expected NIfTI-1 subfield mask');

  const mid = await download('#resultList .nd-volume-toggle[data-stage="surf_mid_R"] .nd-download-btn');
  assert.match(mid.bytes.toString('utf8'), /NIFTI_INTENT_POINTSET/, 'Expected GIFTI native midthickness surface');

  const vols = await download('#resultList .nd-volume-toggle[data-stage="volumes"] .nd-download-btn');
  const tsv = vols.bytes.toString('utf8');
  assert.match(tsv, /^subject\themi\tSub\tCA1\tCA2\tCA3\tCA4\tDG\tSRLM\tCyst/m, 'Expected upstream wide volumes.tsv');

  const bundle = await download('#resultList .nd-volume-toggle[data-stage="bundle"] .nd-download-btn');
  assert.equal(bundle.bytes[0], 0x50);
  assert.equal(bundle.bytes[1], 0x4b);

  return { filename: bundle.filename, bytes: bundle.bytes.length };
}
