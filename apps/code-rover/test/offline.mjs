import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

export async function verifyOffline(page, { download }) {
  await page.locator('#runButton').click();
  await expect(page.locator('#meter')).toHaveText('7 / 12 m', { timeout: 90000 });
  const result = await download('#download');
  const data = JSON.parse(result.bytes.toString());
  assert.equal(data.nbformat, 4);
  assert.match(data.cells[1].source, /distance = 4 \+ 3/);
  return { filename: result.filename, bytes: result.bytes.length };
}
