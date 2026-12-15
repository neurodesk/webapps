import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { penguinResults } from '../../../test-utils/public-tables.mjs';
import { tableWorkflowTests } from '../../../test-utils/table-workflow.mjs';
import { iterationLimitTable } from '../test/iteration-limit.js';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));
const [rows, expected] = penguinResults['k-means'];
tableWorkflowTests(example, {
  expected,
  rows,
  plot: true,
  verifyOffline,
});

test('provisional assignments are marked in the workspace and downloads', async ({ page }) => {
  await page.goto('./');
  await page.locator('#datasetInput').setInputFiles({
    name: 'uniform.csv', mimeType: 'text/csv', buffer: Buffer.from(iterationLimitTable().csv),
  });
  await page.locator('#k').fill('6');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('provisional', { timeout: 20_000 });
  await expect(page.locator('#report')).toContainText('provisional');
  for (const role of ['table', 'summary']) {
    const pending = page.waitForEvent('download');
    await page.locator('#resultList [data-stage="' + role + '"] .nd-download-btn').click();
    const file = await pending;
    expect(file.suggestedFilename()).toContain('_provisional.');
    if (role === 'summary') {
      const report = JSON.parse(readFileSync(await file.path(), 'utf8'));
      expect(report.summary.converged).toBe(false);
    }
  }
});
