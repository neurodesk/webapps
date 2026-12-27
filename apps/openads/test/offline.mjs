import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

export async function verifyOffline(page, { download }) {
  await selectExample(page, 'strokefair-sub-02e8eb42-mni');
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60_000 });
  await page.locator('#runButton').click();
  await expect(page.locator('#reportView')).toContainText('Automatic Radiological Report', { timeout: 120_000 });
  await expect(page.locator('#resultLimitationNotice')).toBeVisible();
  await expect(page.locator('#resultLimitationNotice')).toHaveText(
    'Healthy brains can show false stroke detections, and small, brainstem or skull-base lesions can be missed. Check the masks against the original images. An empty mask does not exclude acute stroke. Research use only, not for diagnosis.',
  );
  await expect(page.locator('#reportView')).not.toContainText('[object Object]');
  await expect(page.locator('#reportView')).toContainText('103.99 mL');
  const result = await download('#resultList .nd-volume-toggle[data-stage="stroke_mni"] .nd-download-btn');
  assert.equal(result.filename, 'sub-02e8eb42_stroke-mask_space-MNI152.nii.gz');
  assert.equal(result.bytes[0], 0x1f);
  assert.equal(result.bytes[1], 0x8b);
  const nifti = gunzipSync(result.bytes);
  assert.equal(nifti.readInt32LE(0), 348);
  assert.ok(nifti.length > 352);
  assert.deepEqual([nifti.readInt16LE(42), nifti.readInt16LE(44), nifti.readInt16LE(46)], [182, 218, 182]);
  return { filename: result.filename, bytes: result.bytes.length };
}
