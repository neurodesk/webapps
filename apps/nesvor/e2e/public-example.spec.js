import { test, expect } from '@playwright/test';
import { gpuBrowser } from '../../../test-utils/hardware-gpu.mjs';
import { verifyPublicStacks } from '../../../test-utils/public-nesvor.mjs';
import examples from '../examples.json' with { type: 'json' };

test.use(gpuBrowser);

test('inspect all four published PVR stacks locally with editable thickness estimates', async ({ page }) => {
  test.setTimeout(300000);
  await page.goto('./');
  const uploads = [];
  page.on('request', request => {
    if (['POST', 'PUT', 'PATCH'].includes(request.method())) uploads.push(request.url());
  });
  const [example] = examples;
  await page.locator('select[data-neurodesk-example]').selectOption(example.id);
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 180000 });
  await verifyPublicStacks(page, example);
  expect(uploads).toEqual([]);
});
