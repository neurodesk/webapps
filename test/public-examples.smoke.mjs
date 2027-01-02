// Verify the published manifest, process the real case and inspect actual downloads.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { launchChromium } from '../test-utils/browser-launch.mjs';
import { readNifti } from '../packages/components/src/file-io/NiftiUtils.js';
import { exampleMenuOrder } from '../packages/components/src/elements/example-order.js';
import { loadAppExamples } from '../scripts/lib/app-examples.mjs';
import { smokeApps } from '../scripts/lib/smoke-apps.mjs';
import { analysisApps, exampleWorkflow } from '../test-utils/analysis-workflows.mjs';
import { navigateDeployed } from '../test-utils/deployed-navigation.mjs';
import { waitForAppIsolation } from '../test-utils/deployed-isolation.mjs';
import { gpuBrowser } from '../test-utils/hardware-gpu.mjs';
import uploadOnly from '../registry/upload-only.json' with { type: 'json' };
import { verifyUploadPicker } from '../test-utils/upload-only.mjs';
import { publicDentalApps, verifyPublicDental } from '../test-utils/public-dental.mjs';
import { verifyPublicStacks } from '../test-utils/public-nesvor.mjs';
import { verifyThighReconstruction } from '../test-utils/public-limb.mjs';
import { genomicsStudies, verifyGenomicsStudy } from '../test-utils/public-genomics.mjs';
import { penguinResults, studyResults } from '../test-utils/public-tables.mjs';
import { verifyExampleTable } from '../test-utils/analysis-workflow.mjs';
import { selectExample } from '../test-utils/load-example.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { siteUnderTest } from '../test-utils/site-catalog.mjs';

const { apps, siteDir } = await siteUnderTest();
const covered = new Set([
  ...Object.keys(uploadOnly), ...analysisApps, ...publicDentalApps, ...Object.keys(genomicsStudies), ...Object.keys(penguinResults), ...Object.keys(studyResults),
  'agreement-analysis', 'limbstack', 'nesvor', 'seedseg', 'volcano',
]);
const selected = smokeApps(apps).apps.filter(app => covered.has(app.id));
assert.ok(selected.length, 'No real example checks for this catalogue.');
const server = process.env.BASE_URL ? null : await serveSite(siteDir);
const base = (process.env.BASE_URL || server.origin).replace(/\/$/, '') + '/';
const browser = await launchChromium(gpuBrowser.launchOptions);
// The table apps share the same pinned Pyodide runtime and wheels. Give them
// a normal browser cache while keeping each analysis in a fresh page.
const tables = await browser.newContext();

async function verify({ id, path, ...app }) {
  const page = studyResults[id] ? await tables.newPage() : await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(60000);
  async function download(selector) {
    const [file] = await Promise.all([page.waitForEvent('download'), page.locator(selector).click()]);
    const bytes = await readFile(await file.path());
    assert.ok(bytes.length, file.suggestedFilename());
    return { bytes, filename: file.suggestedFilename() };
  }
  try {
    const url = new URL(path + '/', base).href;
    const manifest = await loadAppExamples({ id, path, ...app });
    if (!server) {
      const published = await page.request.get(url + 'examples.json');
      assert.equal(published.status(), 200);
      assert.deepEqual(exampleMenuOrder(await published.json()), manifest, 'Stale deployed example manifest');
    }
    const [example] = manifest;
    await navigateDeployed(page, url);
    await waitForAppIsolation(page, id, url, { optional: true });
    assert.equal(new URL(page.url()).origin, new URL(url).origin);
    if (Object.hasOwn(uploadOnly, id)) {
      assert.equal(manifest.length, 0);
      await verifyUploadPicker(page);
      assert.deepEqual(errors, []);
      console.log('PASS', url, 'upload-only');
      return;
    }
    assert.ok(!example.id.startsWith('synthetic-'), id);
    const picker = page.locator('select[data-neurodesk-example]');
    await expect(picker.locator('option').nth(1)).toHaveAttribute('value', example.id, { timeout: 60000 });
    if (studyResults[id]) {
      await verifyExampleTable(...studyResults[id])(page, { example, download });
    } else if (genomicsStudies[id]) {
      await verifyGenomicsStudy(id)(page, { download });
    } else if (publicDentalApps.includes(id)) {
      await verifyPublicDental(page, example);
    } else if (analysisApps.includes(id)) {
      await exampleWorkflow(page, id, download);
      const provenance = await download('#resultList [data-stage="provenance"] .nd-download-btn');
      const settings = JSON.parse(provenance.bytes);
      for (const asset of example.files) {
        assert.ok(settings.sources[asset.role].some(item => item.sha256 === asset.sha256), asset.name);
      }
      for (const [key, value] of Object.entries(example.automation?.parameters ?? {})) {
        assert.equal(settings.parameters[key], value, key);
      }
    } else {
      await selectExample(page, example.id);
      if (id === 'nesvor') {
        await verifyPublicStacks(page, example);
      } else if (id === 'limbstack') {
        await verifyThighReconstruction(page, download);
      } else if (id === 'seedseg') {
        const digest = await page.evaluate(async () => {
          const bytes = await window.app.fileIOController.getActiveFile().arrayBuffer();
          const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
          return Array.from(hash, x => x.toString(16).padStart(2, '0')).join('');
        });
        assert.equal(digest, example.files[0].sha256);
        await expect(page.locator('#legacyModel')).not.toBeChecked();
        await page.locator('#runSegmentation').click();
        await expect(page.locator('#stage-item-markers')).toBeVisible({ timeout: 480000 });
        const scores = await readNifti((await download('#stage-item-probability .download-btn')).bytes);
        const mask = await readNifti((await download('#stage-item-markers .download-btn')).bytes);
        for (const volume of [scores, mask]) {
          assert.deepEqual(volume.dims, [96, 104, 16]);
          assert.equal(volume.data.length, 96 * 104 * 16);
        }
        assert.ok(scores.data.every(v => Number.isFinite(v) && v >= 0 && v <= 1));
        assert.ok(scores.data.some(v => v > 0));
        // PROSTATEx has no verified implant coordinates. An empty mask is valid.
        assert.ok(mask.data.every(v => Number.isInteger(v) && v >= 0 && v <= 3));
      } else if (id === 'agreement-analysis') {
        await expect(page.locator('#x')).toHaveValue('oscillometric_mmHg');
        await expect(page.locator('#y')).toHaveValue('auscultatory_mmHg');
        await page.locator('#runButton').click();
        const csv = await download('#resultList [data-stage="table"] .nd-download-btn');
        const rows = csv.bytes.toString().trimEnd().split('\n');
        assert.equal(rows.shift(), 'record,mean,difference,lower_limit,bias,upper_limit');
        assert.equal(rows.length, 247);
        const { summary } = JSON.parse((await download('#resultList [data-stage="summary"] .nd-download-btn')).bytes);
        assert.equal(summary.Pairs, 247);
        assert.ok(Math.abs(summary.Bias - 2.6194332) < 1e-6);
        assert.ok(Math.abs(summary.Lower + 9.3981670) < 1e-6);
        assert.ok(Math.abs(summary.Upper - 14.6370334) < 1e-6);
      } else if (id === 'volcano') {
        await page.locator('#runButton').click();
        await expect(page.locator('#statusText')).toContainText('53 up · 13 down', { timeout: 60000 });
        const csv = await download('#resultList .nd-volume-toggle:has-text("Significant hits (CSV)") .nd-download-btn');
        assert.equal(csv.bytes.toString().trimEnd().split('\n').length, 67);
      } else {
        const [rows, expected] = penguinResults[id];
        await page.locator('#runButton').click();
        const csv = await download('#resultList [data-stage="table"] .nd-download-btn');
        assert.ok(csv.bytes.toString().includes(expected), expected);
        assert.equal(csv.bytes.toString().trimEnd().split('\n').length, rows + 1);
        const summary = JSON.parse((await download('#resultList [data-stage="summary"] .nd-download-btn')).bytes);
        assert.equal(summary.inputName, example.files[0].name);
        assert.equal(summary.summary.inputRows, 344);
        assert.equal(summary.summary.outputRows, rows);
      }
    }
    assert.deepEqual(errors, []);
    console.log('PASS', url, example.id);
  } finally {
    await page.close();
  }
}

try {
  const failures = [];
  for (const app of selected) {
    try {
      await verify(app);
    } catch (error) {
      console.error(app.id, error);
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Published example checks failed');
} finally {
  await tables.close();
  await browser.close();
  await server?.close();
}
