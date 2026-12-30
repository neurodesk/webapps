import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

export async function verifyOffline(page, { download }) {
  await selectExample(page, 'hcp-tract-fa');
  await expect(page.locator('#fileInfo')).toContainText('fa.nii.gz', { timeout: 120000 });
  await expect(page.locator('#tractInfo')).toContainText('tract.trk', { timeout: 120000 });
  await expect(page.locator('#numParcels')).toHaveValue('17');
  await expect(page.locator('#runButton')).toBeEnabled();

  // Exercise the default RadTract hyperplane workflow with example-supplied parameters
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Done: 17 parcels (hyperplane)', { timeout: 120000 });

  const parc = await download('#resultList .nd-volume-toggle[data-stage="parcellation"] .nd-download-btn');
  const raw = parc.bytes[0] === 31 && parc.bytes[1] === 139 ? gunzipSync(parc.bytes) : parc.bytes;
  assert.equal(raw.readInt32LE(0), 348, 'Parcellated tract output must be a valid NIfTI-1 file');

  const csv = await download('#resultList .nd-volume-toggle[data-stage="longCsv"] .nd-download-btn');
  const lines = csv.bytes.toString('utf8').trim().split('\n');
  assert.equal(
    lines[0],
    'map,parcellation,parcel,filter,feature_type,feature,value,extractor,extractor_version,radtract_version',
  );
  // 18 ROIs (GLOBAL + P1..P17) x 105 IBSI features = 1,890 data rows + 1 header
  assert.equal(lines.length, 1891, `Expected 1891 CSV lines, got ${lines.length}`);
  const globalMeanLine = lines.find((line) => line.includes(',GLOBAL,original,firstorder,Mean,'));
  assert.ok(globalMeanLine, 'Expected GLOBAL firstorder Mean row');
  const globalMean = Number(globalMeanLine.split(',')[6]);
  assert.ok(globalMean > 0.3 && globalMean < 0.8, `Expected realistic white-matter FA mean, got ${globalMean}`);

  return { filename: parc.filename, bytes: parc.bytes.length, csvRows: lines.length - 1, globalMean };
}
