import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';

test('settings restore column choices, invalidate results and preserve figure exports', async ({ page }) => {
  await page.goto('./');
  await page.locator('#datasetInput').setInputFiles({
    name: 'points.csv', mimeType: 'text/csv', buffer: Buffer.from('group,x,y,z\nA,3,4,9\nB,7,2,8\nB,5,6,1'),
  });
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#y').selectOption('z');
  await page.locator('#settingsSection > summary').click();
  async function download(label) {
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: label, exact: true }).click();
    return readFile(await (await pending).path());
  }
  const saved = await download('Save settings');
  expect(JSON.parse(saved).parameters.y).toBe('z');
  await page.locator('#y').selectOption('y');
  await page.locator('#runButton').click();
  await expect(page.locator('#chart')).toBeVisible();
  await page.locator('#settingsInput').setInputFiles({ name: 'settings.json', mimeType: 'application/json', buffer: saved });
  await expect(page.locator('#chart')).toHaveCount(0);
  await expect(page.locator('#y')).toHaveValue('z');
  await page.locator('#runButton').click();
  await page.locator('#chart').press('ArrowRight');
  await expect(page.locator('#viewerInfo')).toContainText('Record 1');
  const png = await download('PNG');
  expect(png.readUInt32BE(16)).toBe(3200);
  const pdf = await download('PDF');
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  expect(pdf.subarray(-6).toString()).toBe('%%EOF\n');
});
