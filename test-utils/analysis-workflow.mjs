import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { exampleRetryTest as sharedExampleRetryTest, selectExample } from './load-example.mjs';

const stage = key => '#resultList [data-stage="' + key + '"] .nd-download-btn';

export function verifyExampleTable(id, header, count, statistic, value, verifyRows) {
  return async (page, { download, example }) => {
    await selectExample(page, id);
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

  exampleRetryTest(example, { checkRunDisabled: !optional });
}

export function exampleRetryTest(example, { checkRunDisabled = true } = {}) {
  sharedExampleRetryTest(example, { checkHiddenInlineCancel: true, checkRunDisabled });
}
