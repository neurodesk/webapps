import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from '@playwright/test';
import { selectExample } from '../../../test-utils/load-example.mjs';

test('shared example selector imports the synthetic protocol session', async ({ page }) => {
  await page.goto('./workspace');
  const selector = page.locator('select[data-neurodesk-example]');
  await expect(selector).toBeEnabled({ timeout: 120000 });
  await addRegressionFixture(page, regressionFixtures('dicompare')[0]);
  await selectExample(page, 'synthetic-session');
  await expect(page.getByText('acq-t1wmpr', { exact: true }).first()).toBeVisible({ timeout: 180000 });
  await expect(page.getByText('acq-qsmmegre', { exact: true }).first()).toBeVisible();
  await expect(selector).toBeEnabled();
});
