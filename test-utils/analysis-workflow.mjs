import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

const stage = key => '#resultList [data-stage="' + key + '"] .nd-download-btn';
const picker = 'select[data-neurodesk-example]';

export function verifyExampleTable(id, header, count, statistic, value, verifyRows) {
  return async (page, { download, example }) => {
    await page.locator(picker).selectOption(id);
    await expect(page.locator('nd-example-selector')).toHaveAttribute('data-example-state', 'ready', { timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText('Analysis complete', { timeout: 150000 });
    const csv = await download(stage('table'));
    const lines = Buffer.from(csv.bytes).toString('utf8').trimEnd().split('\n');
    assert.ok(lines[0].split(',').includes(header), lines[0]);
    assert.equal(lines.length, count + 1);
    const { bytes } = await download(stage('summary'));
    const { summary, parameters } = JSON.parse(Buffer.from(bytes).toString('utf8'));
    if (example?.automation?.parameters) {
      assert.equal(example.id, id);
      assert.deepEqual(summary.inputs.map(input => input.name), example.files.map(file => file.name));
      for (const [field, expected] of Object.entries(example.automation.parameters)) {
        assert.deepEqual(parameters[field], expected, field);
      }
    }
    assert.equal(summary.outputRows, count);
    assert.ok(Math.abs(summary[statistic] - value) <= 0.00001, statistic + ' was ' + summary[statistic]);
    verifyRows?.(lines, summary);
    return { filename: csv.filename, bytes: csv.bytes.length };
  };
}

export async function download(page, selector) {
  const pending = page.waitForEvent('download');
  await page.locator(selector).click();
  const file = await pending;
  return { filename: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

export function analysisWorkflowTests(example, verify, { plot, optional }) {
  test('the pinned data produces the reference result and downloadable report', async ({ page }) => {
    test.setTimeout(240000);
    await page.goto('./');
    await expect(page.locator('#runButton')).toBeEnabled({ enabled: optional });
    await verify(page, { example, download: selector => download(page, selector) });
    await expect(page.locator('#report table').last()).toBeVisible();
    if (plot) {
      await expect(page.locator('#chart')).toBeVisible();
      const svg = await download(page, '#outputSection button:text-is("SVG")');
      expect(svg.bytes.toString('utf8')).toContain('<svg');
    }
    await page.locator('#datasetInput').setInputFiles({ name: 'bad.csv', mimeType: 'text/csv', buffer: Buffer.from('a,a\n1,2') });
    await expect(page.locator(stage('table'))).toHaveCount(0);
  });

  exampleRetryTest(example);
}

export function exampleRetryTest(example) {
  test('a cancelled or failed example can be retried', async ({ page }) => {
    await page.goto('./');
    const url = example.files[0].url;
    const menu = page.locator(picker);
    const selector = page.locator('nd-example-selector');
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route(url, async route => {
      await held;
      await route.abort();
    });
    const requested = page.waitForRequest(url);
    await menu.selectOption(example.id);
    await requested;
    await expect(selector).toHaveAttribute('data-example-state', 'loading');
    await expect(selector.getByRole('button', { name: 'Cancel example download' })).toBeHidden();
    await page.locator('#cancelButton').click({ timeout: 10000 });
    release();
    await expect(selector).toHaveAttribute('data-example-state', 'cancelled');
    await page.unroute(url);
    await page.route(url, route => route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } }));
    await menu.selectOption(example.id);
    await expect(selector).toHaveAttribute('data-example-state', 'error');
    await page.unroute(url);
    await menu.selectOption(example.id);
    await expect(selector).toHaveAttribute('data-example-state', 'ready', { timeout: 60000 });
    await expect(page.locator('#runButton')).toBeEnabled();
  });
}
