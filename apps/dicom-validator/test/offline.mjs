import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { dicomSeries } from '../../../test-utils/dicom-fixture.mjs';

// Desktop/offline smoke check: validates generated MR DICOM slices completely offline,
// verifies report rendering, Modules & IOD view, Image preview, and JSON/CSV exports.
export async function verifyOffline(page, { download }) {
  const slices = dicomSeries({ series: 1, slices: 2 });
  await page.locator('#dicomInput').setInputFiles(slices);
  await expect(page.locator('#fileInfo')).toContainText('2 files');
  await expect(page.locator('#runButton')).toBeEnabled();

  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Validated 2 files', { timeout: 30000 });
  await expect(page.locator('#complianceReport')).toBeVisible();
  await expect(page.locator('#reportSummaryNote')).toContainText('MR Image IOD');

  // Verify Modules & IOD tab and Image preview tab render offline
  await page.locator('.nd-view-tab[data-view="modules"]').click();
  await expect(page.locator('#modulesReport')).toBeVisible();
  await expect(page.locator('#modulesBody tr')).not.toHaveCount(0);

  await page.locator('.nd-view-tab[data-view="preview"]').click();
  await expect(page.locator('#gl1')).toBeVisible();

  await page.locator('.nd-view-tab[data-view="report"]').click();
  const jsonResult = await download('#resultList .nd-volume-toggle[data-stage="report"] .nd-download-btn');
  assert.equal(jsonResult.filename, 'dicom-validation-report.json');
  const parsed = JSON.parse(jsonResult.bytes.toString('utf8'));
  assert.equal(parsed.edition, '2026e');
  assert.equal(parsed.summary.totalFiles, 2);
  assert.ok(parsed.summary.uniqueIods.includes('MR Image IOD'));

  const csvResult = await download('#resultList .nd-volume-toggle[data-stage="findings"] .nd-download-btn');
  assert.equal(csvResult.filename, 'dicom-validation-findings.csv');
  const csvText = csvResult.bytes.toString('utf8');
  assert.ok(csvText.startsWith('File,SeriesUID,Modality,SOPClassUID,IOD,Severity,'));

  return {
    filename: jsonResult.filename,
    bytes: jsonResult.bytes.length,
    filesValidated: parsed.summary.totalFiles,
    totalErrors: parsed.summary.totalErrors,
  };
}
