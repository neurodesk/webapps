import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { vitePreviewPlaywrightConfig } from './playwright-vite-preview.mjs';

export function tableBrowserConfig(id, port) {
  return vitePreviewPlaywrightConfig({
    host: '127.0.0.1', port, basePath: '/' + id + '/',
    use: { serviceWorkers: 'block' }, timeout: 90_000,
  });
}

const tableDownload = '#resultList [data-stage="table"] .nd-download-btn';
const upload = {
  name: 'records.csv', mimeType: 'text/csv',
  buffer: Buffer.from('rowId,groupName,x,y\nrow1,A,1,3\nrow2,A,2,5\nrow3,B,3,7\nrow4,B,4,9\nrow5,C,5,11\n'),
};

export function offlineTableWorkflow(expected) {
  return async function verifyOffline(page, { download }) {
    await page.locator('#datasetInput').setInputFiles(upload);
    await page.locator('#runButton').click();
    const csv = await download(tableDownload);
    assert.ok(csv.bytes.toString('utf8').includes(expected), 'Unexpected CSV for the five-row example');
    return { filename: csv.filename };
  };
}

export function tableWorkflowTests(example, { expected, rows, plot, selectColumn, verifyOffline }) {
  test('automation analyzes a local table and publishes both outputs', async ({ page }) => {
    await page.goto('./');
    await page.locator('#neurodesk-input-transfer').setInputFiles(upload);
    const run = await page.evaluate(async () => {
      const { dispatch } = globalThis.neurodeskAutomation;
      await dispatch('adopt', { role: 'dataset' });
      return dispatch('start', { parameters: {} });
    });
    await expect.poll(() => page.evaluate(
      runId => globalThis.neurodeskAutomation.dispatch('snapshot', { runId }), run.runId,
    )).toMatchObject({
      state: 'succeeded',
      report: {
        artifacts: { table: { mediaType: 'text/csv' }, summary: { mediaType: 'application/json' } },
        provenance: { inputName: upload.name, summary: { inputRows: 5 } },
      },
    });
  });

  test('loads the pinned example, runs the method and downloads results', async ({ page }) => {
    await page.goto('./');
    await expect(page.locator('#statusText')).toHaveText('Drag and drop files');
    await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
    await expect(page.locator('#runButton')).toBeDisabled();
    await page.locator('select[data-neurodesk-example]').selectOption(example.id);
    await expect(page.locator('#fileInfo')).toHaveText(example.files[0].name, { timeout: 60_000 });
    if (selectColumn) {
      await page.locator('#column').selectOption(selectColumn);
      await page.locator('#taskSection summary').first().click();
      await page.locator('#taskSection summary').first().click();
      await expect(page.locator('#column')).toHaveValue(selectColumn);
    }
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText('Analysis complete');
    await expect(page.locator('#report table').last()).toBeVisible();
    if (plot) {
      await expect(page.locator('#chart')).toBeVisible();
      const pending = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Download plot as PNG' }).click();
      const bytes = await readFile(await (await pending).path());
      expect(bytes.subarray(1, 4).toString()).toBe('PNG');
    }
    const pending = page.waitForEvent('download');
    await page.locator(tableDownload).click();
    const csv = await readFile(await (await pending).path(), 'utf8');
    expect(csv).toMatch(expected);
    expect(csv.trimEnd().split('\n')).toHaveLength(rows + 1);
    await page.locator('[data-view="summary"]').click();
    await expect(page.locator('#report')).toContainText('"outputRows": ' + rows);
    await page.locator('#datasetInput').setInputFiles(upload);
    await expect(page.locator('#fileInfo')).toHaveText(upload.name);
    await expect(page.locator(tableDownload)).toHaveCount(0);
  });

  test('example download can be cancelled, fail and retry', async ({ page }) => {
    const url = example.files[0].url;
    await page.goto('./');
    const picker = page.locator('select[data-neurodesk-example]');
    const control = page.locator('nd-example-selector');
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route(url, async route => {
      await held;
      await route.abort();
    });
    const request = page.waitForRequest(url);
    await picker.selectOption(example.id);
    await request;
    await page.locator('#cancelButton').click();
    release();
    await expect(control).toHaveAttribute('data-example-state', 'cancelled');
    await expect(page.locator('#runButton')).toBeDisabled();
    await page.unroute(url);
    await page.route(url, route => route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } }));
    await picker.selectOption(example.id);
    await expect(control).toHaveAttribute('data-example-state', 'error');
    await page.unroute(url);
    await picker.selectOption(example.id);
    await expect(control).toHaveAttribute('data-example-state', 'ready', { timeout: 60_000 });
    await expect(page.locator('#runButton')).toBeEnabled();
  });

  test('offline workflow gives expected values and a bad replacement clears output', async ({ page }) => {
    await page.goto('./');
    await page.route(/^https:\/\//, route => route.abort());
    await verifyOffline(page, {
      download: async selector => {
        const pending = page.waitForEvent('download');
        await page.locator(selector).click();
        const file = await pending;
        return { filename: file.suggestedFilename(), bytes: await readFile(await file.path()) };
      },
    });
    await page.locator('#datasetInput').setInputFiles({ ...upload, buffer: Buffer.from('a,a\n1,2') });
    await expect(page.locator('#statusText')).toContainText('must be unique');
    await expect(page.locator('#runButton')).toBeDisabled();
    await expect(page.locator(tableDownload)).toHaveCount(0);
  });
}
