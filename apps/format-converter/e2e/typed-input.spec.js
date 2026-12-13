import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, expect } from '@playwright/test';
import ExcelJS from 'exceljs';
import duckdb from '@duckdb/duckdb-wasm/blocking';

async function toCsv(page, name, buffer) {
  await page.goto('./');
  await page.locator('#datasetInput').setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
  await page.locator('#format').selectOption('CSV');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toHaveText('Analysis complete', { timeout: 60000 });
  const pending = page.waitForEvent('download');
  await page.locator('#resultList [data-stage="table"] .nd-download-btn').click();
  return readFile(await (await pending).path(), 'utf8');
}

test('Parquet timestamps, dates, times and decimals retain readable values', async ({ page }) => {
  test.setTimeout(180000);
  const require = createRequire(import.meta.url);
  const bundles = {
    mvp: { mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm'), mainWorker: null },
    eh: { mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'), mainWorker: null },
  };
  const db = await duckdb.createDuckDB(bundles, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
  await db.instantiate(() => {});
  const connection = db.connect();
  const directory = await mkdtemp(join(tmpdir(), 'typed-parquet-'));
  const path = join(directory, 'typed.parquet');
  try {
    connection.query("COPY (SELECT TIMESTAMP '2024-03-05 14:30:00' AS stamp, DATE '2024-03-05' AS day_value, " +
      "TIME '14:30:00' AS clock_value, CAST(12.50 AS DECIMAL(10,2)) AS price) TO '" +
      path.replaceAll("'", "''") + "' (FORMAT PARQUET)");
    const buffer = await readFile(path);
    expect(await toCsv(page, 'typed.parquet', buffer)).toBe(
      'stamp,day_value,clock_value,price\n2024-03-05 14:30:00,2024-03-05,14:30:00,12.50\n');
  } finally {
    connection.close();
    db.reset();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Excel links, formatted text and cached errors become plain cell values', async ({ page }) => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Data');
  sheet.addRow(['source', 'note', 'missing', 'result']);
  sheet.addRow([
    { text: 'Study', hyperlink: 'https://example.org/' },
    { richText: [{ text: 'Sample ' }, { text: '01', font: { bold: true } }] },
    { error: '#N/A' }, { formula: '1/0', result: { error: '#DIV/0!' } },
  ]);
  expect(await toCsv(page, 'formatted.xlsx', await book.xlsx.writeBuffer())).toBe(
    'source,note,missing,result\nStudy,Sample 01,#N/A,#DIV/0!\n');
});

test('large CSV input rejects duplicate headers before DuckDB can rename them', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('./');
  const buffer = Buffer.from('sample,sample\n' + 'A,42\n'.repeat(100001));
  await page.locator('#datasetInput').setInputFiles({ name: 'duplicate.csv', mimeType: 'text/csv', buffer });
  await expect(page.locator('#statusText')).toContainText('unique', { timeout: 120000 });
  await expect(page.locator('#runButton')).toBeDisabled();
});
