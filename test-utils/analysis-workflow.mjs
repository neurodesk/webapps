import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

const stage = key => '#resultList [data-stage="' + key + '"] .nd-download-btn';
const picker = 'select[data-neurodesk-example]';

async function loadTableExample(page, id) {
  const selector = page.locator('nd-example-selector');
  const menu = page.locator(picker);
  // A transient host blip or dropped connection can fail all immediate retries within a second.
  // Retry network-level failures with backoff, while surfacing HTTP, checksum and import errors directly.
  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await menu.selectOption(id);
    await expect(selector).toHaveAttribute('data-example-state', /^(ready|error)$/, { timeout: 60000 });
    const state = await selector.getAttribute('data-example-state');
    if (state === 'ready') return;
    const message = await page.locator('#statusText').innerText();
    if (attempt === maxAttempts - 1 || !message.startsWith('Failed to fetch')) throw new Error(`${id}: ${message}`);
    await page.waitForTimeout(1000 * 2 ** attempt);
  }
}

export function verifyExampleTable(id, header, count, statistic, value, verifyRows) {
  return async (page, { download, example }) => {
    await loadTableExample(page, id);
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
    // A sibling request can fail before Cancel is clicked. Control the whole
    // bundle during the two fault cases, then load every file from its host.
    const menu = page.locator(picker);
    const selector = page.locator('nd-example-selector');
    const held = Promise.withResolvers();
    const intercepted = Promise.withResolvers();
    let fail = false;
    for (const { url } of example.files) {
      await page.route(url, async route => {
        if (fail) return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } });
        intercepted.resolve();
        await held.promise;
        await route.abort();
      });
    }
    try {
      await menu.selectOption(example.id);
      await intercepted.promise;
      await expect(selector).toHaveAttribute('data-example-state', 'loading');
      await expect(selector.getByRole('button', { name: 'Cancel example download' })).toBeHidden();
      await page.locator('#cancelButton').click({ timeout: 10000 });
      await expect(selector).toHaveAttribute('data-example-state', 'cancelled');

      fail = true;
      held.resolve();
      await menu.selectOption(example.id);
      await expect(selector).toHaveAttribute('data-example-state', 'error');
    } finally {
      held.resolve();
      // Drain the held routes before Playwright can resume them on removal.
      await page.unrouteAll({ behavior: 'wait' });
    }
    await loadTableExample(page, example.id);
    await expect(page.locator('#runButton')).toBeEnabled();
  });
}
