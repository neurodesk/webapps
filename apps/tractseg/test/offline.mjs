import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

export async function verifyOffline(page, { download }) {
  await selectExample(page, 'ds006676-peaks');
  await expect(page.locator('#fileInfo')).toContainText('peaks.nii.gz', { timeout: 60_000 });
  await expect(page.locator('#runButton')).toBeEnabled();

  // Coronal single-orientation on WASM keeps headless desktop verification fast and deterministic.
  await page.locator('#orientationMode').selectOption('single');
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#backend').selectOption('wasm');

  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('72/72 tracts segmented', { timeout: 7 * 60 * 1000 });

  const atlas = await download('#resultList .nd-volume-toggle[data-stage="atlas"] .nd-download-btn');
  const atlasRaw = gunzipSync(atlas.bytes);
  assert.equal(atlasRaw.readInt32LE(0), 348, 'Expected NIfTI-1 3D bundle atlas');
  assert.equal(atlasRaw.readInt16LE(40), 3, 'Expected 3D NIfTI atlas');

  const seg4d = await download('#resultList .nd-volume-toggle[data-stage="segmentation4d"] .nd-download-btn');
  const seg4dRaw = gunzipSync(seg4d.bytes);
  assert.equal(seg4dRaw.readInt32LE(0), 348, 'Expected NIfTI-1 4D bundle segmentations');
  assert.equal(seg4dRaw.readInt16LE(40), 4, 'Expected 4D NIfTI segmentation');
  assert.equal(seg4dRaw.readInt16LE(48), 72, 'Expected 72 tract channels');

  const vols = await download('#resultList .nd-volume-toggle[data-stage="volumes"] .nd-download-btn');
  const tsv = vols.bytes.toString('utf8');
  assert.match(tsv, /^bundle\tvoxels\tvolume_mm3\tvolume_ml\nAF_left\t/m, 'Expected 72-tract volumes TSV');
  const lines = tsv.trim().split('\n');
  assert.equal(lines.length, 73, 'Expected header + 72 tract rows');

  return { filename: seg4d.filename, bytes: seg4d.bytes.length };
}
