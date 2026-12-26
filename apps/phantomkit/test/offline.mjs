import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

export async function verifyOffline(page, { download }) {
  await selectExample(page, 'nema-pet');
  await expect(page.locator('#fileInfo')).toContainText('PET_ImageTemplate.nii.gz', { timeout: 60000 });
  await expect(page.locator('#phantomSelect')).toHaveValue('PET');
  await expect(page.locator('#registrationMode')).toHaveValue('rigid');
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('PET QA complete', { timeout: 150000 });

  const csvResult = await download('#resultList .nd-volume-toggle[data-stage="vial_stats"] .nd-download-btn');
  const csv = Buffer.from(csvResult.bytes).toString('utf8');
  assert.ok(csv.includes('vial,formulation,count,mean'), 'Expected vial stats CSV header');
  const dataRows = csv.trim().split('\n').slice(1);
  assert.equal(dataRows.length, 5, 'Expected 5 NEMA PET cylinder rows');
  for (const row of dataRows) {
    const count = Number(row.split(',')[6]);
    assert.ok(Number.isFinite(count) && count > 0, `Expected non-zero voxel count in offline PET row: ${row}`);
  }
  const overlayResult = await download('#resultList .nd-volume-toggle[data-stage="vial_overlay"] .nd-download-btn');
  assert.ok(overlayResult.bytes.length > 352, 'Expected non-empty NIfTI vial atlas overlay');
  return { filename: csvResult.filename, bytes: csvResult.bytes.length };
}
