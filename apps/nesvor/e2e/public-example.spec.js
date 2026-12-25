import { test, expect } from '@playwright/test';
import { gpuBrowser } from '../../../test-utils/hardware-gpu.mjs';
import { verifyPublicStacks } from '../../../test-utils/public-nesvor.mjs';
import examples from '../examples.json' with { type: 'json' };
import { selectExample } from '../../../test-utils/load-example.mjs';

test.use(gpuBrowser);

test('inspect all four published PVR stacks locally with editable thickness estimates', async ({ page }) => {
  test.setTimeout(300000);
  await page.goto('./');
  const uploads = [];
  page.on('request', request => {
    if (['POST', 'PUT', 'PATCH'].includes(request.method())) uploads.push(request.url());
  });
  const [example] = examples;
  await selectExample(page, example.id);
  await verifyPublicStacks(page, example);
  expect(uploads).toEqual([]);
});
