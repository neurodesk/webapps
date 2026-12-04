import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const examples = JSON.parse(await readFile(new URL('../examples.json', import.meta.url)));
const ctIds = ['stroke-ct-uclh-p26', 'stroke-ct-uclh-p09'];

test('head CT examples load through the soft-tissue window with published context and fault recovery', async ({ page }) => {
  test.setTimeout(240000);
  await page.goto('/');
  await page.waitForFunction(() => globalThis.app?.nv?.canvas, null, { timeout: 60000 });
  const selector = page.locator('[data-neurodesk-examples]');
  const menu = page.locator('select[data-neurodesk-example]');

  for (const id of ctIds) {
    const example = examples.find(item => item.id === id);
    await menu.selectOption(id);
    await expect(selector).toHaveAttribute('data-example-state', 'ready', { timeout: 120000 });
    await expect(selector).toHaveAttribute('data-example-id', id);
    await expect(selector.locator('[role="status"]')).toHaveText(`${example.label} loaded.`);
    const state = await page.evaluate(() => ({
      isCt: Boolean(app.structuralCt),
      sourceName: app.structuralCt?.source?.name ?? null,
      standInName: app.structuralFile?.name ?? null,
      hasBrainRange: Boolean(app.structuralCt?.brainRangeFile),
      review: app.maskReviewActive,
    }));
    expect(state.isCt).toBe(true);
    expect(state.sourceName).toBe(example.files[0].name);
    expect(state.standInName).toMatch(/_ct-window\.nii$/);
    expect(state.hasBrainRange).toBe(true);
    expect(state.review).toBe(false);
    // UCLH Stroke EIT Dataset publishes no per-case age, sex, or exact onset time.
    await expect(page.locator('#patientAge')).toHaveValue('');
    await expect(page.locator('#patientSex')).toHaveValue('');
    await expect(page.locator('#patientTpo')).toHaveValue('');
  }
});

test.describe('CT example download fault injection', () => {
  test.use({ serviceWorkers: 'block' });
  test('a failed or cancelled CT example download preserves previous inputs and can be retried', async ({ page }) => {
    test.setTimeout(240000);
    await page.goto('/');
    await page.waitForFunction(() => globalThis.app?.nv?.canvas, null, { timeout: 60000 });
    const selector = page.locator('[data-neurodesk-examples]');
    const menu = page.locator('select[data-neurodesk-example]');
    const p09 = examples.find(item => item.id === 'stroke-ct-uclh-p09');
    const p26 = examples.find(item => item.id === 'stroke-ct-uclh-p26');

    await page.route(p09.files[0].url, route => route.abort('failed'));
    await menu.selectOption(p09.id);
    await expect(selector).toHaveAttribute('data-example-state', 'error', { timeout: 30000 });
    expect(await page.evaluate(() => app.structuralFile)).toBeNull();
    await page.unroute(p09.files[0].url);

    await menu.selectOption(p09.id);
    await expect(selector).toHaveAttribute('data-example-state', 'ready', { timeout: 120000 });
    await expect(selector).toHaveAttribute('data-example-id', p09.id);
    expect(await page.evaluate(() => app.structuralCt?.source?.name)).toBe(p09.files[0].name);

    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route(p26.files[0].url, async route => {
      await gate;
      await route.abort('failed').catch(() => {});
    });
    const requested = page.waitForRequest(p26.files[0].url);
    await menu.selectOption(p26.id);
    await requested;
    await selector.getByRole('button', { name: 'Cancel example download' }).click();
    await expect(selector).toHaveAttribute('data-example-state', 'cancelled');
    release();
    await page.unroute(p26.files[0].url);
    expect(await page.evaluate(() => app.structuralCt?.source?.name)).toBe(p09.files[0].name);
  });
});

test('UCLH patient 9 head CT produces a downloadable native lesion candidate', { tag: '@heavy' }, async ({ page }) => {
  test.setTimeout(1800000);
  await page.goto('/');
  await page.waitForFunction(() => globalThis.app?.nv?.canvas, null, { timeout: 60000 });
  await page.locator('select[data-neurodesk-example]').selectOption('stroke-ct-uclh-p09');
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 120000 });
  expect(await page.evaluate(() => Boolean(app.structuralCt))).toBe(true);

  await page.locator('#runLesionPreparationButton').click();
  await expect(page.locator('#downloadEditedLesionMaskButton')).toBeEnabled({ timeout: 1740000 });

  const candidate = await page.evaluate(() => ({
    review: app.maskReviewActive,
    confirmed: app.lesionMaskConfirmed,
    maskOrigin: app.maskOrigin,
    voxels: app.nv.drawBitmap.reduce((sum, value) => sum + Number(value > 0), 0),
    dims: app.nativeStructuralInfo.dims,
    spacing: app.nativeStructuralInfo.spacing,
    affine: app.nativeStructuralInfo.affine,
    overlapResult: app.overlapResult,
    mniLesionFile: app.mniLesionFile,
    reportingPrimary: document.getElementById('runFullPipelineButton')?.classList.contains('btn-primary') ?? null,
    approvalVisible: !document.getElementById('maskApprovalBanner')?.classList.contains('hidden'),
  }));
  expect(candidate.review).toBe(true);
  expect(candidate.confirmed).toBe(false);
  expect(candidate.maskOrigin).toBe('calmar-ct');
  expect(candidate.overlapResult).toBeNull();
  expect(candidate.mniLesionFile).toBeNull();
  expect(candidate.reportingPrimary).toBe(false);
  expect(candidate.approvalVisible).toBe(true);
  expect(candidate.voxels).toBeGreaterThan(0);
  expect(candidate.voxels).toBeLessThan(candidate.dims.reduce((a, b) => a * b) / 2);

  const download = page.waitForEvent('download');
  await page.locator('#downloadEditedLesionMaskButton').click();
  const bytes = await readFile(await (await download).path());
  expect(bytes.length).toBeGreaterThan(352);
  expect(bytes.readInt32LE(0)).toBe(348);
  expect([0, 1, 2].map(axis => bytes.readInt16LE(42 + axis * 2))).toEqual(candidate.dims);
  expect(bytes.readInt16LE(70)).toBe(2);
  const offset = bytes.readFloatLE(108);
  expect([...new Set(bytes.subarray(offset))].sort()).toEqual([0, 1]);
  expect(bytes.subarray(offset).reduce((sum, value) => sum + value, 0)).toBe(candidate.voxels);
  for (let axis = 0; axis < 3; axis++) {
    const affineSpacing = Math.hypot(candidate.affine[0][axis], candidate.affine[1][axis], candidate.affine[2][axis]);
    expect(bytes.readFloatLE(80 + axis * 4)).toBeCloseTo(candidate.spacing[axis], 4);
    expect(bytes.readFloatLE(80 + axis * 4)).toBeCloseTo(affineSpacing, 3);
  }
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 4; col++) {
      expect(bytes.readFloatLE(280 + 16 * row + 4 * col)).toBeCloseTo(candidate.affine[row][col], 4);
    }
  }

  // Clearing results restores the native CT so a subsequent run keeps CT density trimming.
  await page.evaluate(() => app.clearResults({ full: false }));
  const afterClear = await page.evaluate(() => ({
    isCt: Boolean(app.structuralCt),
    sameAsNative: app.structuralFile === app.nativeStructuralFile,
    prealignAffine: app.prealignSamplingAffine,
  }));
  expect(afterClear).toEqual({ isCt: true, sameAsNative: true, prealignAffine: null });
});
