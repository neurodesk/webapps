import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

export const publicDentalApps = [
  'arch-analysis', 'occlusion-map', 'ios-superimpose', 'dental-film-ruler',
  'bitewing-overlap', 'bone-level', 'mandible-indices', 'canal-curvature',
];

export async function verifyPublicDental(page, example) {
  const picker = page.locator('select[data-neurodesk-example]');
  await expect(picker.locator('option').nth(1)).toHaveAttribute('value', example.id);
  await picker.selectOption(example.id);
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 90000 });
  if (await page.locator('#pixelsPerMm').count()) {
    expect(Number(await page.locator('#pixelsPerMm').inputValue())).toBe(0);
  }
  if (await page.locator('#manualPixelsPerMm').count()) {
    await expect(page.locator('#calibrationMode')).toHaveValue('none');
  }
  await page.locator('#runButton').click();
  const report = page.locator('#resultList [data-stage="provenance"] .nd-download-btn');
  await expect(report).toBeVisible({ timeout: 120000 });
  const waiting = page.waitForEvent('download');
  await report.click();
  const download = await waiting;
  expect(download.suggestedFilename()).toMatch(/\.json$/);
  const text = await readFile(await download.path(), 'utf8');
  const record = JSON.parse(text);
  for (const { role, name, sha256 } of example.files) {
    if (example.files.length > 1) expect(record.inputs[role]).toEqual({ name, sha256 });
    else expect(record.input.name).toBe(name);
  }
  expect(text).not.toMatch(/synthetic-.*\.(png|stl)/i);
}

// Exercise the same selection and exports as an uploaded case. Initial guides
// are for UI testing and cannot serve as reference anatomical measurements.
export function publicDentalTest(examples) {
  const example = examples.find(item => !item.id.startsWith('synthetic-'));
  test('public dental example loads first and exports a report without phantom calibration', async ({ page }) => {
    test.setTimeout(240000);
    await page.goto('./');
    await verifyPublicDental(page, example);
  });
}
