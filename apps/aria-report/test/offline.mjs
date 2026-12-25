import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

// Offline desktop verification: loads the public longitudinal FLAIR + T2* study,
// runs the full browser-local pipeline on CPU, and validates the downloaded JSON report and masks.
export async function verifyOffline(page, { download }) {
  await selectExample(page, 'ds007522-longitudinal-flair-t2star');
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
  await page.locator('#advancedSettings').evaluate((section) => { section.open = true; });
  await page.locator('#backend').selectOption('wasm');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toHaveText(/^Report ready · ARIA-E: .+ · ARIA-H: .+$/, { timeout: 540000 });

  const reportDownload = await download('#resultList .nd-volume-toggle:has-text("ARIA report (JSON)") .nd-download-btn');
  const report = JSON.parse(reportDownload.bytes.toString('utf8'));
  assert.notEqual(report.grades.ariaE.grade, 'not_assessed');
  assert.equal(report.grades.ariaHMicrohemorrhages.grade, 'not_assessed');
  assert.ok(Number.isInteger(report.grades.ariaHMicrohemorrhages.totalCount));
  assert.equal(report.grades.ariaHSiderosis.grade, 'not_assessed');

  const maskDownload = await download('#resultList .nd-volume-toggle:has-text("Microhemorrhage labels") .nd-download-btn');
  const nii = gunzipSync(maskDownload.bytes);
  assert.equal(nii.readInt32LE(0), 348);
  return {
    ariaEGrade: report.grades.ariaE.label,
    ariaHGrade: report.grades.ariaHMicrohemorrhages.label,
    ariaESites: report.grades.ariaE.siteCount,
    incidentMicrobleeds: report.grades.ariaHMicrohemorrhages.incidentCount,
  };
}
