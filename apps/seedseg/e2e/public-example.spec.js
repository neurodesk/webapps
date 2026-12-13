import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { readNifti } from '../../../packages/components/src/file-io/NiftiUtils.js';
import { gpuBrowser, hardwareGpu, readAdapterInfo } from '../../../test-utils/hardware-gpu.mjs';
import { downloadRow, expect, test } from './fixtures.js';

test.use(gpuBrowser);

// GitHub's virtual Metal adapter cannot run the v2 network within its watchdog.
const virtualGpu = hardwareGpu && process.env.GITHUB_ACTIONS === 'true';

test('the PROSTATEx example runs the default network and downloads a native-grid mask', async ({ page }) => {
  test.setTimeout(600000);
  await page.goto('/');
  const picker = page.locator('select[data-neurodesk-example]');
  const state = page.locator('[data-neurodesk-examples]');
  const [example] = JSON.parse(await readFile(new URL('../examples.json', import.meta.url), 'utf8'));
  const url = example.files[0].url;
  const pending = [];
  const hold = route => { pending.push(route); };
  await page.context().route(url, hold);
  await picker.selectOption(example.id);
  await page.getByRole('button', { name: 'Cancel example download' }).click();
  await expect(state).toHaveAttribute('data-example-state', 'cancelled');
  await page.context().unroute(url, hold);
  await Promise.all(pending.map(route => route.abort().catch(() => {})));
  const intercept = route => route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } });
  await page.context().route(url, intercept);
  await picker.selectOption(example.id);
  await expect(state).toHaveAttribute('data-example-state', 'error', { timeout: 30000 });
  await expect(page.locator('#runSegmentation')).toBeDisabled();
  await page.context().unroute(url, intercept);
  await picker.selectOption(example.id);
  await expect(state).toHaveAttribute('data-example-state', 'ready', { timeout: 90000 });
  await expect(page.locator('#legacyModel')).not.toBeChecked();
  if (virtualGpu) await page.evaluate(() => window.app.runSegmentation({ backend: 'wasm' }));
  else await page.locator('#runSegmentation').click();
  const row = page.locator('#stage-item-markers');
  await expect(row).toBeVisible({ timeout: 480000 });
  const adapter = await readAdapterInfo(page);
  if (adapter?.isFallbackAdapter) {
    await expect.poll(() => page.evaluate(() => window.app.inferenceExecutor.report?.executionProvider)).toBe('wasm');
  }
  const probability = await downloadRow(page, page.locator('#stage-item-probability'));
  const scores = await readNifti(probability.bytes);
  expect(scores.dims).toEqual([96, 104, 16]);
  expect(scores.data.every(v => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);
  expect(scores.data.some(v => v > 0)).toBe(true);
  const { bytes } = await downloadRow(page, row);
  const volume = await readNifti(bytes);
  expect(volume.dims).toEqual([96, 104, 16]);
  expect(volume.data.length).toBe(96 * 104 * 16);
  expect(volume.data.every(v => Number.isInteger(v) && v >= 0 && v <= 3)).toBe(true);
  const uploaded = await page.request.get(url);
  const buffer = await uploaded.body();
  expect(createHash('sha256').update(buffer).digest('hex')).toBe(example.files[0].sha256);
  await page.locator('#unifiedFiles').setInputFiles({ name: 'custom-T1.nii', mimeType: 'application/x-nifti', buffer });
  await expect(page.locator('#stage-item-markers')).toHaveCount(0);
  await expect(page.locator('#stage-item-probability')).toHaveCount(0);
  await expect(page.locator('#resultsSection')).toBeHidden();
  await expect(page.locator('#runSegmentation')).toBeEnabled();
});
