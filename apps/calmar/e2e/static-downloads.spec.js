import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { serveSite } from '../../../test-utils/serve-site.mjs';

// The normal test server handles POST and GET itself. Exercise a static host
// where only the controlling service worker can supply an attachment.
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
let site;

test.beforeAll(async () => {
  site = await serveSite(dist, { isolationHeaders: false });
});

test.afterAll(async () => {
  await site?.close();
});

test.beforeEach(async ({ page }) => {
  test.setTimeout(120000);
  await page.goto(site.origin);
  await page.waitForFunction(() => crossOriginIsolated && navigator.serviceWorker.controller && globalThis.app?.triggerBrowserDownload);
});

test('static hosting saves the complete mask and HTML report without leaving the workspace', async ({ page }) => {
  const size = 9_000_000;
  const maskDownload = page.waitForEvent('download');
  await page.evaluate(async length => {
    const bytes = new Uint8Array(length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    app.confirmedNativeLesionFile = new File([bytes], 'mask.nii');
    await app.downloadEditedLesionMask();
  }, size);
  const mask = await maskDownload;
  expect(mask.suggestedFilename()).toBe('lnm-lesion-edited-native.nii');
  const saved = await readFile(await mask.path());
  expect(saved.length).toBe(size);
  expect(saved.every((byte, i) => byte === i % 251)).toBe(true);

  const reportDownload = page.waitForEvent('download');
  const html = await page.evaluate(async () => {
    app.overlapResult = { atlasOption: app.getAtlasOption(), summary: { networks: [] } };
    for (const box of document.querySelectorAll('[data-report-part]')) box.checked = box.dataset.reportPart === 'method';
    return app.exportReport('html');
  });
  const report = await reportDownload;
  expect(report.suggestedFilename()).toMatch(/^calmar-report-\d{4}-\d{2}-\d{2}\.html$/);
  expect(html).toContain('data-part="method"');
  expect(await readFile(await report.path(), 'utf8')).toBe(html);
  expect(page.url()).toBe(`${site.origin}/`);
});

for (const failure of ['eviction', 'quota']) {
  test(`static hosting recovers the original bytes after cache ${failure}`, async ({ page }) => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.evaluate(async reason => {
      const put = Cache.prototype.put;
      Cache.prototype.put = async function (key, response) {
        if (reason === 'quota') throw new DOMException('Storage full', 'QuotaExceededError');
        await put.call(this, key, response);
        await this.delete(key);
      };
      await app.triggerBrowserDownload(new File(['report contents'], 'report.html'), 'report.html');
    }, failure)]);
    expect(download.suggestedFilename()).toBe('report.html');
    expect(await readFile(await download.path(), 'utf8')).toBe('report contents');
    expect(page.url()).toBe(`${site.origin}/`);
  });
}
