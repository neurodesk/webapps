import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';

const source = 'id,reading,description\n007,-.5,"Smith, A"\n008,+2,plain\n';

for (const format of ['XLSX', 'JSON', 'TSV', 'Parquet']) {
  test('round-trip identifiers and signed numbers through ' + format, async ({ page }) => {
    test.setTimeout(180000);
    await page.goto('./');
    const input = page.locator('#datasetInput');
    async function convert(format, stage) {
      await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
      await page.locator('#format').selectOption(format);
      await page.locator('#runButton').click();
      await expect(page.locator('#statusText')).toHaveText('Analysis complete', { timeout: 60000 });
      const pending = page.waitForEvent('download');
      await page.locator('#resultList [data-stage="' + stage + '"] .nd-download-btn').click();
      return readFile(await (await pending).path());
    }
    await input.setInputFiles({ name: 'sample.csv', mimeType: 'text/csv', buffer: Buffer.from(source) });
    const buffer = await convert(format, 'converted');
    await input.setInputFiles({ name: 'sample.' + format.toLowerCase(), mimeType: 'application/octet-stream', buffer });
    expect((await convert('CSV', 'table')).toString('utf8')).toBe(source);
  });
}
