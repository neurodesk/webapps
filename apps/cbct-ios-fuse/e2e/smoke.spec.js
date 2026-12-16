import { installTestExample } from "../../../test-utils/upload-only.mjs";
import { expect, test } from '@playwright/test';
import { dentalFileDropTests, checkReportReplacement } from '../../../test-utils/dental-file-drop.mjs';
import { routeExampleAssets, uploadFixture } from '../test/offline.mjs';
import examples from '../../../test/example-fixtures/cbct-ios-fuse.json' with { type: 'json' };

dentalFileDropTests(test, routeExampleAssets, examples[0].files, ['#cbctField', '#iosField']);

test('loads example CBCT + IOS, runs worker registration, renders report and downloads STL', async ({ page }) => {
  await routeExampleAssets(page);
  await page.goto('./');

  await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
  await uploadFixture(page);
  await expect(page.locator('#runBtn')).toBeEnabled({ timeout: 15000 });

  await page.locator('#runBtn').click();
  await expect(page.locator('#statusText')).toContainText('Fusion complete', { timeout: 25000 });
  await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(4);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#resultList .nd-volume-toggle').first().getByRole('button', { name: /download/i }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('aligned-ios-in-cbct.stl');
  await checkReportReplacement(page, examples[0].files[0]);
});

test('cancels in-flight example download via footer cancel button', async ({ page }) => {
  let releaseRoute;
  const blocked = new Promise((resolve) => { releaseRoute = resolve; });
  await page.context().route(examples[0].files[0].url, async (route) => {
    await blocked;
    await route.abort();
  });

  await page.goto('./');
  await installTestExample(page, examples[0]);
  await page.locator('select[data-neurodesk-example]').selectOption('synthetic-cbct-ios-arch');
  await expect(page.locator('#cancelButton')).toBeVisible({ timeout: 5000 });
  await page.locator('#cancelButton').click();
  releaseRoute();
  await expect(page.locator('#runBtn')).toBeDisabled();
  await expect(page.locator('#cancelButton')).toBeHidden({ timeout: 5000 });
});
