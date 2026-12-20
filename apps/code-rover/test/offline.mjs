import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

export async function verifyOffline(page, { download }) {
  await page.locator('#startLesson').click();
  await page.locator('#choices button').nth(1).click();
  await page.locator('#quickRun').click();
  await expect(page.locator('#output')).toHaveText('7', { timeout: 90000 });
  await expect(page.locator('#meter')).toHaveText('7 / 12 m');
  await page.locator('#codeTools > summary').click();
  const result = await download('#lessonDownload');
  const data = JSON.parse(result.bytes.toString());
  assert.equal(data.nbformat, 4);
  assert.match(data.cells[1].source, /distance = 4 \+ 3/);
  return { filename: result.filename, bytes: result.bytes.length };
}
