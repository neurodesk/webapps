import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { omopWorkflowTests } from '../../../test-utils/omop-workflow.mjs';
import { verifyOffline } from '../test/offline.mjs';
import { selectExample } from '../../../test-utils/load-example.mjs';

const [gibleed, syntheaParquet] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url)));

omopWorkflowTests(gibleed, {
  expected: /person,clinical,2694,2694/,
  minRows: 37,
  verifyOffline,
});

test('loads OMOP CDM v5.4 Parquet archive via DuckDB-WASM and inspects exact table counts', async ({ page }) => {
  await page.goto('./');
  await selectExample(page, syntheaParquet.id);
  await expect(page.locator('#fileInfo')).toHaveText(syntheaParquet.files[0].name, { timeout: 90_000 });
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toHaveText('Analysis complete', { timeout: 90_000 });
  await expect(page.locator('#report')).toContainText('v5.4');

  const pending = page.waitForEvent('download');
  await page.locator('#resultList [data-stage="table"] .nd-download-btn').click();
  const csv = await readFile(await (await pending).path(), 'utf8');
  expect(csv).toMatch(/person,clinical,28,28/);
  expect(csv).toMatch(/measurement,clinical,10040,28/);
  expect(csv).toMatch(/death,clinical,3,3/);

  // Re-run with small-cell suppression via cached worker (without reloading DuckDB/Parquet)
  await page.locator('#minCellCount').fill('5');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toHaveText('Analysis complete', { timeout: 30_000 });
  const pending2 = page.waitForEvent('download');
  await page.locator('#resultList [data-stage="table"] .nd-download-btn').click();
  const suppressedCsv = await readFile(await (await pending2).path(), 'utf8');
  expect(suppressedCsv).toMatch(/death,clinical,<5,<5/);
});
