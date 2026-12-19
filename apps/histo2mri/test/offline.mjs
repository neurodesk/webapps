import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { expect } from '@playwright/test';
import { writeTiffStack } from '@neurodesk/webapp-components/file-io/tiff';

// Offline desktop check: the fixture MRI (also its own brain mask, so the grids match) and a
// synthetic slide go in, the mounting is set by hand, and the exported command must name them.
export async function verifyOffline(page, { fixture, download }) {
  const bytes = await readFile(fixture);
  const data = new Uint8Array(40 * 30).map((_, i) => (i % 40) * 6);
  const slide = Buffer.from(writeTiffStack({ width: 40, height: 30, data }));
  await page.locator('#mriInput').setInputFiles(fixture);
  await expect(page.locator('#mriInfo')).toContainText(basename(fixture), { timeout: 60000 });
  await page.locator('#histologyInput').setInputFiles({ name: 'section.tif', mimeType: 'image/tiff', buffer: slide });
  await expect(page.locator('#histologyInfo')).toContainText('section.tif', { timeout: 60000 });
  await page.locator('#brainMaskInput').setInputFiles({ name: 'brain_mask.nii.gz', mimeType: 'application/octet-stream', buffer: bytes });
  await expect(page.locator('#brainMaskInfo')).toContainText('brain_mask.nii.gz', { timeout: 60000 });
  await page.locator('#tissueMaskInput').setInputFiles({ name: 'section_mask.tif', mimeType: 'image/tiff', buffer: slide });
  await expect(page.locator('#tissueMaskInfo')).toContainText('section_mask.tif', { timeout: 60000 });
  await page.locator('#orientation').selectOption('axial');
  await page.locator('#rotation').fill('0');
  await page.locator('#flip').selectOption('none');
  await page.locator('#pixelSize').fill('8');
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Command ready');
  const result = await download('#resultList .nd-volume-toggle[data-stage="command"] .nd-download-btn');
  const text = result.bytes.toString('utf8');
  for (const part of ['histo2mri register', '--histo section.tif', '--histo-mask section_mask.tif', `--mri ${basename(fixture)}`, '--orientation axial', '--histo-pixel-size 8', "--flip ''"]) {
    assert.ok(text.includes(part), `command lacks ${part}`);
  }
  return { filename: result.filename, bytes: result.bytes.length };
}
