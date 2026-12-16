import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

export const publicDentalApps = [
  'cbct-qa', 'arch-analysis', 'occlusion-map', 'ios-superimpose', 'dental-film-ruler',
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
  await page.locator('#runButton, #runBtn').click();
  const report = page.locator('#resultList [data-stage="provenance"] .nd-download-btn');
  await expect(report).toBeVisible({ timeout: 120000 });
  const waiting = page.waitForEvent('download');
  await report.click();
  const download = await waiting;
  expect(download.suggestedFilename()).toMatch(/\.json$/);
  const text = await readFile(await download.path(), 'utf8');
  const record = JSON.parse(text);
  if (example.id === 'radrepro-catphan') {
    checkCatphanReport(record);
    expect(record.provenance.phantom.sha256).toBe(example.files[0].sha256);
    await expect(page.locator('#reportView')).not.toContainText('null');
    const csv = page.waitForEvent('download');
    await page.locator('#resultList [data-stage="metrics"] .nd-download-btn').click();
    const metrics = await readFile(await (await csv).path(), 'utf8');
    expect(metrics).toContain('uniformity,noise_sd,17.3,stored units');
    expect(metrics).toContain('cnr,teflon_cnr,19.51,ratio');
    expect(metrics).not.toMatch(/_hu|,HU|linearity|geometry|spatial_resolution/);
    return;
  }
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

// Independent NumPy reference, based on the published Linac B masks.
export function checkCatphanReport(record) {
  expect(record.intensityUnit).toBe('stored units');
  expect(record.geometry).toBeNull();
  expect(record.mtf).toBeNull();
  expect(record.contrast.linearity).toBeNull();
  expect(record.uniformity).toMatchObject({ centerMean: -100.5, cupping: -35.5, noiseSd: 17.3 });
  expect(record.contrast.inserts.map(i => [i.name, i.voxelCount, i.mean, i.sd, i.cnr])).toEqual([
    ['Air', 84, -630.2, 13.7, 29.78],
    ['Air2', 96, -656.5, 15, 30.24],
    ['Delrin', 96, -63.9, 16.9, 6.66],
    ['LDPE', 96, -252.2, 14.8, 4.8],
    ['PMP', 84, -251.2, 16.9, 4.45],
    ['Polystyrene', 96, -233, 12.3, 3.89],
    ['Teflon', 81, 177.4, 19.4, 19.51],
  ]);
}
