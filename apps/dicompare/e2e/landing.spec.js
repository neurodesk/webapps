import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.context().route('**/cloudflareinsights.com/**', route => route.fulfill({ status: 204 }));
});

test('the app root opens straight into the workspace and navigates to the schema library', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('./');
  await page.waitForURL(url => url.pathname.endsWith('/dicompare/workspace'));
  await expect(page.getByRole('button', { name: 'From data', exact: true })).toBeVisible();
  await expect(page.locator('select[data-neurodesk-example]')).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'dicompare' });
  await expect(nav.getByRole('link', { name: 'Home', exact: true })).toHaveCount(0);
  await nav.getByRole('link', { name: 'Schema Library' }).click();
  await page.waitForURL('**/dicompare/schema');
  await expect(page.getByPlaceholder('Search schemas, acquisitions, tags...')).toBeVisible();
  await nav.getByRole('link', { name: 'Workspace' }).click();
  await page.waitForURL('**/dicompare/workspace');
  await expect(page.getByRole('button', { name: 'From data', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('files handed over from another app open the workspace with the handoff hash preserved', async ({ page }) => {
  await page.goto('./#handoff=missing');
  await page.waitForURL(url => url.pathname.endsWith('/dicompare/workspace') && url.hash === '#handoff=missing');
  await expect(page.getByRole('button', { name: 'From data', exact: true })).toBeVisible();
});
