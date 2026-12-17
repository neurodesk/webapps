import { installTestExample } from "../../../test-utils/upload-only.mjs";
import { expect, test } from '@playwright/test';
import { dentalFileDropTests, checkReportReplacement } from '../../../test-utils/dental-file-drop.mjs';
import { routeExampleAssets, uploadFixture } from '../test/offline.mjs';
import examples from '../../../test/example-fixtures/root-resorption.json' with { type: 'json' };

dentalFileDropTests(test, routeExampleAssets, examples[0].files, ['#t1Field', '#t2Field']);

test('loads T1/T2 periapical pair, computes magnification-corrected EARR, and downloads CSV', async ({ page }) => {
  await routeExampleAssets(page);
  await page.goto('./');

  await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
  await uploadFixture(page);
  await expect(page.locator('#runBtn')).toBeEnabled({ timeout: 10000 });

  await page.locator('#runBtn').click();
  await expect(page.locator('#statusText')).toContainText('2.5 mm', { timeout: 10000 });
  await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(3);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#resultList .nd-volume-toggle').last().getByRole('button', { name: /download/i }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('root-resorption-metrics.csv');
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
  await page.locator('select[data-neurodesk-example]').selectOption('synthetic-earr-magnified-pair');
  await expect(page.locator('#cancelButton')).toBeVisible({ timeout: 5000 });
  await page.locator('#cancelButton').click();
  releaseRoute();
  await expect(page.locator('#runBtn')).toBeDisabled();
  await expect(page.locator('#cancelButton')).toBeHidden({ timeout: 5000 });
});
