import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { penguinResults } from '../../../test-utils/public-tables.mjs';
import { tableWorkflowTests } from '../../../test-utils/table-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));
const [rows, expected] = penguinResults['table-cleaner'];
tableWorkflowTests(example, {
  expected,
  rows,
  plot: false,
  verifyOffline,
});

test('signed decimals round trip while spreadsheet formulas stay escaped', async ({ page }) => {
  await page.goto('./');
  await page.locator('#datasetInput').setInputFiles({
    name: 'signed.csv', mimeType: 'text/csv', buffer: Buffer.from('id,delta\r\nA,-.5\nB,+2\rC,-1.\nD,+2+3'),
  });
  await page.locator('#runButton').click();
  const pending = page.waitForEvent('download');
  await page.locator('#resultList [data-stage="table"] .nd-download-btn').click();
  const csv = readFileSync(await (await pending).path(), 'utf8');
  expect(csv).toBe("id,delta\nA,-.5\nB,+2\nC,-1.\nD,'+2+3\n");
});
