import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { serveSite } from '../../../test-utils/serve-site.mjs';

let site;
test.beforeAll(async () => {
  site = await serveSite(fileURLToPath(new URL('../dist/', import.meta.url)));
});
test.afterAll(async () => {
  await site?.close();
});

test('the app starts and its echo-time tags work when unpkg.com cannot be reached', async ({ page }) => {
  const errors = [];
  const cdnRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.context().route(url => url.hostname === 'unpkg.com', route => {
    cdnRequests.push(route.request().url());
    return route.abort('connectionrefused');
  });
  await page.goto(site.origin);
  // The app enables its file input as the last step of starting.
  await expect(page.locator('#unifiedFiles')).toBeEnabled({ timeout: 20000 });
  expect(errors).toEqual([]);

  await page.locator('#paramsSection [data-disclosure-toggle]').click();
  const field = page.locator('#echoTimesGroup');
  await field.locator('.tagify__input').click();
  await page.keyboard.type('4,12.5,');
  const tags = field.locator('.tagify__tag');
  await expect(tags).toHaveText(['4.00', '12.50']);
  // Only Tagify's own stylesheet makes a tag a flex box.
  await expect(tags.first()).toHaveCSS('display', 'flex');
  expect(await page.evaluate(() => window.app.getEchoTimesFromInputs())).toEqual([4, 12.5]);

  await tags.first().locator('.tagify__tag__removeBtn').click();
  await expect(tags).toHaveText(['12.50']);
  expect(await page.evaluate(() => window.app.getEchoTimesFromInputs())).toEqual([12.5]);
  expect(errors).toEqual([]);
  expect(cdnRequests).toEqual([]);
});
