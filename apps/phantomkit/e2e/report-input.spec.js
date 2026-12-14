import { expect, test } from '@playwright/test';
import { syntheticNifti } from '../../../test-utils/nifti-fixture.mjs';

test.use({ launchOptions: { args: ['--enable-features=WebMCPTesting'] } });

async function pageFiles(page) {
  return page.evaluate(async () => {
    const tools = await document.modelContext.getTools();
    const describe = tools.find(tool => tool.name === 'app_describe');
    const { pageFiles } = JSON.parse(await document.modelContext.executeTool(describe, {}));
    return Object.fromEntries(pageFiles.map(entry => [entry.input, entry.files.map(file => file.name)]));
  });
}

test('WebMCP keeps the selected report across an image import until reports are cleared', async ({ page }) => {
  await page.goto('/');
  await expect.poll(() => page.evaluate(async () =>
    (await document.modelContext.getTools()).some(tool => tool.name === 'app_describe'),
  )).toBe(true);

  // Pick the report first so the image always finishes loading after the pick.
  await page.locator('#longitudinalInput').setInputFiles({
    name: 'prior.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ type: 'maps_te', phantom: 'SPIRIT', fit_results: [{ Vial: 'A', T2_ms: 88 }] })),
  });
  await expect(page.locator('#statusText')).toContainText('Loaded 1 QA report');
  await page.locator('#imageInput').setInputFiles({
    name: 'scan.nii.gz',
    mimeType: 'application/gzip',
    buffer: syntheticNifti({ dims: [8, 8, 8] }),
  });
  await expect(page.locator('#fileInfo')).toContainText('scan.nii.gz');
  expect(await pageFiles(page)).toEqual({ imageInput: ['scan.nii.gz'], longitudinalInput: ['prior.json'] });

  await page.getByRole('button', { name: 'Report', exact: true }).click();
  const clear = page.getByRole('button', { name: 'Clear imported reports' });
  // The session controls below must not cover the bottom of the picker or Clear.
  for (const control of [page.locator('#longitudinalInput'), clear]) {
    await control.scrollIntoViewIfNeeded();
    expect(await control.evaluate(element => {
      const { left, bottom, width } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(left + width / 2, bottom - 2));
    })).toBe(true);
  }
  await clear.click();
  expect(await pageFiles(page)).toEqual({ imageInput: ['scan.nii.gz'] });
});
