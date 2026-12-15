import { installTestExample } from "../../../test-utils/upload-only.mjs";
import { expect, test } from '@playwright/test';
import { dentalFileDropTests, checkReportReplacement } from '../../../test-utils/dental-file-drop.mjs';
import { routeExampleAssets, uploadFixture } from '../test/offline.mjs';
import examples from '../../../test/example-fixtures/periapical-cbct.json' with { type: 'json' };

dentalFileDropTests(test, routeExampleAssets, examples[0].files, ['#t1Field', '#t2Field']);

test('loads T1/T2 endodontic CBCT example, segments lesions in worker, displays CBCTPAI 4 -> 3, and downloads STL', async ({ page }) => {
  await routeExampleAssets(page);
  await page.goto('./');

  await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
  await uploadFixture(page);
  await expect(page.locator('#runBtn')).toBeEnabled({ timeout: 15000 });

  await page.locator('#runBtn').click();
  await expect(page.locator('#statusText')).toContainText('CBCTPAI 4 → 3', { timeout: 20000 });
  await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(4);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#resultList .nd-volume-toggle').first().getByRole('button', { name: /download/i }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('periapical-lesion-t1.stl');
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
  await page.locator('select[data-neurodesk-example]').selectOption('synthetic-endodontic-healing-pair');
  await expect(page.locator('#cancelButton')).toBeVisible({ timeout: 5000 });
  await page.locator('#cancelButton').click();
  releaseRoute();
  await expect(page.locator('#runBtn')).toBeDisabled();
  await expect(page.locator('#cancelButton')).toBeHidden({ timeout: 5000 });
});
