import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { aarizExample, aarizFile, routeExample, routeModel } from './fixtures.mjs';

test('detects 29 landmarks on real CC-BY-4.0 Aariz clinical lateral cephalogram via ONNX Runtime Web WASM and downloads report', async ({ page }) => {
  test.setTimeout(180000);
  await routeModel(page);
  await routeExample(page, aarizFile);

  await page.goto('./');
  await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
  await expect(page.locator('#runBtn')).toBeDisabled();
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);

  await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption(aarizExample.id);
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 30000 });
  await expect(page.locator('#runBtn')).toBeEnabled();

  await page.locator('#settingsSection').evaluate((el) => { el.open = true; });
  await page.locator('#backend').selectOption('wasm');
  await page.locator('#runBtn').click();
  await expect(page.locator('#statusText')).toContainText('Detected 29 landmarks', { timeout: 120000 });
  await expect(page.locator('#outputSection')).toHaveAttribute('open', '');

  // Verify Report tab renders calibrated Steiner/Tweed/McNamara table
  await page.locator('nd-viewer-toolbar').getByRole('button', { name: 'Report', exact: true }).click();
  await expect(page.locator('#reportView')).toBeVisible();
  await expect(page.locator('#reportView')).toContainText('SNA');
  await expect(page.locator('#reportView')).toContainText('Calibrated (0.1 mm/px)');

  // Verify JSON report download contents
  const dlPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle:has-text("Report (JSON)") .nd-download-btn').click();
  const dl = await dlPromise;
  const report = JSON.parse(readFileSync(await dl.path(), 'utf8'));
  expect(report.app.id).toBe('ceph-ai');
  expect(report.landmarks).toHaveLength(29);
  expect(report.calibrated).toBe(true);
  expect(report.summary.snaDeg).toBeGreaterThan(70);
  expect(report.summary.snaDeg).toBeLessThan(95);
  expect(report.summary.snbDeg).toBeGreaterThan(65);
  expect(report.summary.snbDeg).toBeLessThan(92);
});

test('example loading can be cancelled cleanly from footer cancel button', async ({ page }) => {
  await page.route(aarizFile.url, async () => {
    await new Promise(() => {});
  });
  await page.goto('./');
  await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption(aarizExample.id);
  await expect(page.locator('#cancelButton')).toBeVisible();
  await page.locator('#cancelButton').click();
  await expect(page.locator('#statusText')).toContainText(/cancelled/i);
});
