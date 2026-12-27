import { expect, test } from '@playwright/test';

test('the workspace starts when no other host answers', async ({ page }) => {
  const errors = [];
  const refused = [];
  page.on('pageerror', error => errors.push(error.message));
  const origin = new URL(test.info().project.use.baseURL).origin;
  await page.route(url => url.origin !== origin, route => {
    refused.push(route.request().url());
    return route.abort('connectionrefused');
  });
  await page.goto('/');
  await page.waitForFunction(() => Boolean(globalThis.neurodeskAutomation));
  expect(await page.evaluate(() => typeof globalThis.niivue.Niivue)).toBe('function');
  expect(errors).toEqual([]);
  expect(refused.filter(url => /niivue/i.test(url))).toEqual([]);
});

test('the staged disconnectome worker loads and reports a truncated gzip atlas', async ({ page }) => {
  await page.goto('/harness.html');
  const reply = await page.evaluate(async () => {
    const worker = new Worker('/js/disconnectome-worker.js', { type: 'module' });
    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = event => reject(new Error(event.message || 'Disconnectome worker failed to load'));
        worker.onmessage = event => resolve(event.data);
        const atlas = new Uint8Array([0x1f, 0x8b, 8, 0]).buffer;
        worker.postMessage({ id: 1, type: 'query', atlas });
      });
    } finally {
      worker.terminate();
    }
  });
  expect(reply).toMatchObject({ id: 1, type: 'error', message: expect.stringMatching(/truncated|damaged/i) });
});
