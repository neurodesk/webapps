import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const examples = regressionFixtures('aria-report');
const syntheticExample = examples[0];

async function downloadRow(page, label) {
  if (!await page.locator('#outputSection').evaluate((el) => el.open)) {
    await page.locator('#outputSection summary').click();
  }
  const pending = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle').filter({ hasText: label }).locator('.nd-download-btn').click();
  const file = await pending;
  return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

test('app boots, is cross-origin isolated, and shared app bar owns About (with CC BY-NC-SA notice), Privacy and theme', async ({ page }) => {
  await page.goto('./');
  await expect(page.locator('#viewer')).toBeVisible();
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);

  const bar = page.locator('.nd-app-bar:visible');
  await expect(bar).toHaveCount(1);
  await bar.getByRole('button', { name: 'About', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('SHIVA-CMB');
  await expect(dialog).toContainText('CC BY-NC-SA 4.0');
  await dialog.getByRole('button', { name: 'Close' }).click();

  await bar.locator('[data-neurodesk-theme-toggle]').click();
  await expect(page.locator('html')).toHaveAttribute('data-neurodesk-theme', 'light');
});

test('example loading handles failed download, retry, viewer display, and cancellation cleanly', async ({ page }) => {
  await page.goto('./');
  let failOnce = true;
  await page.route(syntheticExample.files[0].url, async (route) => {
    if (failOnce) {
      failOnce = false;
      await route.abort('failed');
      return;
    }
    await route.continue();
  });

  await addRegressionFixture(page, syntheticExample);
  await page.getByLabel('Input', { exact: true }).selectOption(syntheticExample.id);
  await expect(page.locator('.nd-example-status, #statusText')).toContainText(/fail|error|retry/i, { timeout: 30000 });
  await expect(page.locator('#runButton')).toBeDisabled();

  // Retry succeeds with real hosted bytes and NiiVue loads the preview volume without errors
  await addRegressionFixture(page, syntheticExample);
  await page.getByLabel('Input', { exact: true }).selectOption(syntheticExample.id);
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });
  await expect(page.locator('#modeHint')).toContainText('Longitudinal ARIA-E + Longitudinal ARIA-H');
  await expect(page.locator('#gl1')).toHaveAttribute('data-volume-count', '1', { timeout: 30000 });
  await expect(page.locator('#viewerNotice')).toBeHidden();
  await expect(page.locator('#technicalLog')).not.toContainText('Viewer display error');

  // Clear resets back to initial empty state
  await page.locator('#clearFilesButton').click();
  await expect(page.locator('#runButton')).toBeDisabled();
  await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
});

test('starting an analysis locks inputs and clicking cancel aborts cleanly without stale output', async ({ page }) => {
  await page.goto('./');
  await addRegressionFixture(page, syntheticExample);
  await page.getByLabel('Input', { exact: true }).selectOption(syntheticExample.id);
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });
  await page.locator('#runButton').click();
  await expect(page.locator('#cancelButton')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#imageInput')).toBeDisabled();
  await expect(page.locator('#clearFilesButton')).toBeDisabled();
  await page.locator('#cancelButton').click();
  await expect(page.locator('#statusText')).toHaveText('Analysis cancelled', { timeout: 30000 });
  await expect(page.locator('#runButton')).toBeEnabled();
  await expect(page.locator('#imageInput')).toBeEnabled();
  await expect(page.locator('#resultsReport')).toBeHidden();
});

test('@heavy full longitudinal synthetic ARIA workflow detects ARIA-E + incident microbleeds, focuses NiiVue crosshair, preserves review UI state, and exports', async ({ page }) => {
  test.setTimeout(600000);
  const externalUploads = [];
  page.on('request', (req) => {
    if (req.method() !== 'GET' && req.method() !== 'HEAD') {
      externalUploads.push(`${req.method()} ${req.url()}`);
    }
  });

  await page.goto('./');
  await addRegressionFixture(page, syntheticExample);
  await page.getByLabel('Input', { exact: true }).selectOption(syntheticExample.id);
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });

  await page.locator('#advancedSettings').evaluate((el) => { el.open = true; });
  await page.locator('#backend').selectOption('wasm');
  await page.locator('#runButton').click();

  await expect(page.locator('#statusText')).toHaveText(/^Report ready · ARIA-E: .+ · ARIA-H: .+$/, { timeout: 540000 });
  await expect(page.locator('#resultsReport')).toBeVisible();
  await expect(page.locator('#viewerNotice')).toBeHidden();
  await expect(page.locator('#technicalLog')).not.toContainText('Viewer display error');
  await expect(page.locator('#resultsReport')).toContainText('Research use only');
  await expect(page.locator('#resultsReport')).toContainText('Moderate');
  await expect(page.locator('#resultsReport')).toContainText('Mild');

  // Download initial JSON to get E1 centroid and verify pseudonymous caseId
  const initialJsonDl = await downloadRow(page, 'ARIA report (JSON)');
  const initialReport = JSON.parse(initialJsonDl.bytes.toString('utf8'));
  expect(initialReport.caseId).toMatch(/^aria-case-[0-9a-f]{8}$/);
  expect(initialReport.inputs.files).toBeUndefined();
  expect(initialReport.grades.ariaE.grade).toBe('moderate');
  expect(initialReport.grades.ariaE.siteCount).toBe(2);
  expect(initialReport.grades.ariaE.needsAdjudication).toBe(true);
  expect(initialReport.grades.ariaHMicrohemorrhages.grade).toBe('mild');
  expect(initialReport.grades.ariaHMicrohemorrhages.incidentCount).toBe(2);
  expect(initialReport.grades.ariaHMicrohemorrhages.totalCount).toBe(3);
  expect(initialReport.grades.ariaHSiderosis.grade).toBe('not_assessed');

  // Verify clicking E1 · View loads base + overlay into NiiVue and moves crosshair to E1 centroid
  const e1 = initialReport.findings.ariaE[0];
  await page.locator('#resultsReport button[data-control-id="ariaE-jump-0"]').click();
  await expect(page.locator('#resultsReport')).toBeHidden();
  await expect(page.locator('#viewerNotice')).toBeHidden();
  await expect(page.locator('#statusText')).toContainText(`Focused ${e1.id}`);
  await expect(page.locator('#gl1')).toHaveAttribute('data-volume-count', '2', { timeout: 15000 });
  const crosshairAttr = await page.locator('#gl1').getAttribute('data-crosshair-mm');
  expect(crosshairAttr).toBeTruthy();
  const actualMm = crosshairAttr.split(',').map(Number);
  const distMm = Math.hypot(
    actualMm[0] - e1.centroidMm[0],
    actualMm[1] - e1.centroidMm[1],
    actualMm[2] - e1.centroidMm[2],
  );
  expect(distMm).toBeLessThan(2.5);

  await page.locator('#resultsTab').click();
  await expect(page.locator('#resultsReport')).toBeVisible();

  // Verify BGTS <details> stays open across review select edits
  await page.locator('#bgtsDetails summary').click();
  await expect(page.locator('#bgtsDetails')).toHaveAttribute('open', '');
  await page.locator('select[data-control-id="bgts-left_frontal-parenchymalHyperintensity"]').selectOption('2');
  await expect(page.locator('#bgtsDetails')).toHaveAttribute('open', '');

  // Verify Confirm zero cSS is disabled while unreviewed candidates exist; reject them first, then confirm zero
  const cssSelects = page.locator('select[data-control-id^="css-status-"]');
  const cssCount = await cssSelects.count();
  if (cssCount > 0) {
    await expect(page.locator('#reviewSiderosisZero')).toBeDisabled();
    for (let i = 0; i < cssCount; i++) {
      await page.locator(`select[data-control-id="css-status-${i}"]`).selectOption('rejected');
    }
  }
  await expect(page.locator('#reviewSiderosisZero')).toBeEnabled();
  await page.locator('#reviewSiderosisZero').check();
  await expect(page.locator('#resultsReport')).toContainText('0 confirmed focal areas');

  // Test manual cSS addition -> grade becomes Mild, then reject and re-confirm zero -> None
  await page.locator('#addManualCssButton').click();
  await expect(page.locator('#resultsReport')).toContainText('1 confirmed focal area');
  await page.locator(`select[data-control-id="css-status-${cssCount}"]`).selectOption('rejected');
  await page.locator('#reviewSiderosisZero').check();

  // Download updated JSON report, TSV, and native NIfTI mask
  const jsonDl = await downloadRow(page, 'ARIA report (JSON)');
  const report = JSON.parse(jsonDl.bytes.toString('utf8'));
  expect(report.grades.ariaHSiderosis.grade).toBe('none');

  const tsvDl = await downloadRow(page, 'Findings table (TSV)');
  expect(tsvDl.bytes.toString('utf8')).toContain('ARIA-E');
  expect(tsvDl.bytes.toString('utf8')).toContain('ARIA-H_microhemorrhage');

  const maskDl = await downloadRow(page, 'ARIA-E candidate mask (NIfTI)');
  const nii = gunzipSync(maskDl.bytes);
  expect(nii.readInt32LE(0)).toBe(348);

  // Confirm no local image bytes or metadata were uploaded anywhere
  expect(externalUploads).toEqual([]);
});
