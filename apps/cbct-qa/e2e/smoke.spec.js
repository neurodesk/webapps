import { expect, test } from '@playwright/test';
import { routeExampleAssets } from '../test/offline.mjs';
import examples from '../examples.json' with { type: 'json' };

test('loads SEDENTEXCT QA phantom, runs worker physics QA suite, displays MTF50, and downloads CSV', async ({ page }) => {
  await routeExampleAssets(page);
  await page.goto('./');

  await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
  await page.locator('select[data-neurodesk-example]').selectOption('synthetic-sedentexct-qa-phantom');
  await expect(page.locator('#runBtn')).toBeEnabled({ timeout: 15000 });

  await page.locator('#runBtn').click();
  await expect(page.locator('#statusText')).toContainText('MTF50', { timeout: 20000 });
  await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(3);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#resultList .nd-volume-toggle').last().getByRole('button', { name: /download/i }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('cbct-qa-metrics.csv');
});

test('cancels in-flight example download via footer cancel button', async ({ page }) => {
  let releaseRoute;
  const blocked = new Promise((resolve) => { releaseRoute = resolve; });
  await page.context().route(examples[0].files[0].url, async (route) => {
    await blocked;
    await route.abort();
  });

  await page.goto('./');
  await page.locator('select[data-neurodesk-example]').selectOption('synthetic-sedentexct-qa-phantom');
  await expect(page.locator('#cancelButton')).toBeVisible({ timeout: 5000 });
  await page.locator('#cancelButton').click();
  releaseRoute();
  await expect(page.locator('#runBtn')).toBeDisabled();
  await expect(page.locator('#cancelButton')).toBeHidden({ timeout: 5000 });
});
