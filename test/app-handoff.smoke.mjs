#!/usr/bin/env node
// Check single-file results and DICOM View transfers on the built composite site.
// DICOM View sends its image to White matter lesions with and without isolation
// headers, so the latter also covers the isolation worker's first-visit reload.
// Carotid Flow receives the unconverted series. Pass engine names to limit the run.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect as baseExpect, firefox, webkit } from '@playwright/test';
import { biasedSeries, tissueMask } from '../apps/n4/e2e/fixtures.mjs';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import { isEntrypoint, SWIFTSHADER_WEBGL_ARGS } from '../test-utils/browser-launch.mjs';
import { dicomSeries } from '../test-utils/dicom-fixture.mjs';
import { firstVisit } from '../test-utils/first-visit.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';

const siteDir = process.env.HANDOFF_SITE_DIR ?? join(repoRoot, 'dist');
const launchArgs = { chromium: [...SWIFTSHADER_WEBGL_ARGS] };
const LOADED = 'Loaded series7_test_scan_7.nii from DICOM View';
// As patient as the page's own 60 s timeout: conversion and the isolation reloads take time.
const expect = baseExpect.configure({ timeout: 60000 });

async function acquireSite(sharedSite, isolationHeaders = true) {
  if (sharedSite) {
    sharedSite.setIsolationHeaders(isolationHeaders);
    return { site: sharedSite, owned: false };
  }
  return { site: await serveSite(siteDir, { isolationHeaders }), owned: true };
}

// WebKit can reload even with isolation headers. A file chosen in the
// first document disappears when the service worker replaces that page.
async function waitForApp(page) {
  await page.waitForFunction(() => typeof window.neurodeskAutomation?.dispatch === 'function'
    && (window.crossOriginIsolated || !document.querySelector('script[src*="coi-serviceworker.js"]')));
}

async function handoff(engine, isolationHeaders, sharedSite) {
  const { site, owned } = await acquireSite(sharedSite, isolationHeaders);
  const profile = await mkdtemp(join(tmpdir(), `handoff-${engine}-`));
  // A profile on disk: WebKit's ephemeral sessions refuse Blobs in IndexedDB.
  const context = await { chromium, firefox, webkit }[engine].launchPersistentContext(profile, { args: launchArgs[engine] ?? [] });
  const page = context.pages()[0] ?? await context.newPage();
  const diagnostics = [];
  page.on('pageerror', (error) => diagnostics.push(error.message));
  page.on('requestfailed', (request) => diagnostics.push(`${request.url()}: ${request.failure()?.errorText}`));
  page.on('console', (message) => {
    if (message.type() === 'error') diagnostics.push(message.text());
  });
  try {
    await context.addInitScript(() => {
      if (!location.pathname.includes('/white-matter-lesions/')) return;
      sessionStorage.setItem('receiverLoads', String(Number(sessionStorage.getItem('receiverLoads') ?? 0) + 1));
      const Native = window.Worker;
      window.startedWorkers = [];
      window.Worker = class extends Native {
        constructor(url, options) {
          super(url, options);
          window.startedWorkers.push(String(url));
        }
      };
    });
    page.setDefaultTimeout(60000);
    await firstVisit(page, `${site.origin}/dicomview/`);
    await waitForApp(page);
    await page.locator('#dicomInput').setInputFiles(dicomSeries({ series: 7, slices: 12 }).map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer })));
    const menu = page.getByRole('combobox', { name: 'Open in another webapp', exact: true });
    await expect(menu.locator('option[value="white-matter-lesions"]')).toBeEnabled();
    await menu.selectOption('white-matter-lesions');
    await page.waitForURL(/\/white-matter-lesions\//);
    await expect(page.locator('#statusText')).toHaveText(LOADED);
    await expect(page.locator('#fileInfo')).toHaveText('series7_test_scan_7.nii · 16 × 16 × 12 voxels');
    await expect(page.locator('#runButton')).toBeEnabled();
    await page.waitForTimeout(1500);
    await expect(page.locator('#statusText'), 'nothing started after the load').toHaveText(LOADED);
    await expect(page.locator('#cancelButton')).toBeHidden();
    const after = await page.evaluate(async () => {
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open('neurodesk-handoff');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const keys = await new Promise((resolve) => {
        database.transaction('entries').objectStore('entries').getAllKeys().onsuccess = ({ target }) => resolve(target.result);
      });
      database.close();
      return {
        hash: location.hash,
        keys,
        secrets: Object.keys(sessionStorage).filter((key) => key.startsWith('neurodesk-handoff:')),
        loads: Number(sessionStorage.getItem('receiverLoads')),
        segmentation: window.startedWorkers.filter((url) => /\/worker-[^/]*\.js/.test(url)),
        isolated: window.crossOriginIsolated,
      };
    });
    assert.equal(after.hash, '');
    assert.deepEqual(after.keys, [], 'the entry is deleted');
    assert.deepEqual(after.secrets, [], 'the secret is used up');
    assert.deepEqual(after.segmentation, [], 'no segmentation worker started');
    assert.equal(after.isolated, true);
    if (!isolationHeaders) assert.ok(after.loads >= 2, `the receiving page reloaded for isolation (${after.loads} load)`);
    return after.loads;
  } catch (error) {
    const state = await page.evaluate(() => ({
      url: location.href,
      isolated: window.crossOriginIsolated,
      ready: typeof window.neurodeskAutomation?.dispatch === 'function',
      files: document.getElementById('dicomInput')?.files.length,
      messages: Object.fromEntries(['statusText', 'fileInfo', 'handoffNote'].map((id) => [id, document.getElementById(id)?.textContent])),
    })).catch((diagnosticError) => ({ error: diagnosticError.message }));
    console.error('Handoff failure diagnostics:', JSON.stringify({ state, errors: diagnostics }));
    throw error;
  } finally {
    await context.close();
    if (owned) await site.close();
    await rm(profile, { recursive: true, force: true });
  }
}

// Carotid Flow binds its input in its first module, which the build places before the shell's:
// the shell must deliver the handoff to that input as soon as the page is up, not after its 60 s
// fallback. Timed at delivery: headless Firefox in CI has no WebGL2, and an app that needs a
// viewer to load keeps its input disabled there; Carotid Flow takes the series without one.
async function shellHandoff(engine, sharedSite) {
  const { site, owned } = await acquireSite(sharedSite, true);
  const profile = await mkdtemp(join(tmpdir(), `handoff-shell-${engine}-`));
  const context = await { chromium, firefox, webkit }[engine].launchPersistentContext(profile, { args: launchArgs[engine] ?? [] });
  try {
    await context.addInitScript(() => {
      if (!location.pathname.includes('/carotid-flow/')) return;
      window.addEventListener('change', (event) => {
        const input = event.target;
        if (input.id === 'imageInput' && input.files?.length) window.delivered ??= { at: performance.now(), names: [...input.files].map((file) => file.name) };
      }, true);
    });
    const page = context.pages()[0] ?? await context.newPage();
    page.setDefaultTimeout(60000);
    await firstVisit(page, `${site.origin}/dicomview/`);
    await page.waitForFunction(() => window.crossOriginIsolated && document.getElementById('dicomInput'));
    const series = dicomSeries({ series: 7, slices: 12 });
    await page.locator('#dicomInput').setInputFiles(series.map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer })));
    const menu = page.getByRole('combobox', { name: 'Open in another webapp', exact: true });
    await expect(menu.locator('option[value="carotid-flow"]')).toBeEnabled();
    await menu.selectOption('carotid-flow');
    await page.waitForURL(/\/carotid-flow\//);
    const delivered = await (await page.waitForFunction(() => window.delivered, null, { timeout: 60000 })).jsonValue();
    assert.deepEqual(delivered.names.sort(), series.map(({ name }) => name).sort(), 'the series\' DICOM files');
    assert.ok(delivered.at < 20000, `delivered ${(delivered.at / 1000).toFixed(1)} s after the page started`);
    return delivered.at / 1000;
  } finally {
    await context.close();
    if (owned) await site.close();
    await rm(profile, { recursive: true, force: true });
  }
}

// Real output bytes travel through the shared result list, the tab's
// one-use handoff and the destination's normal input handler.
async function resultHandoff(engine, sharedSite) {
  const { site, owned } = await acquireSite(sharedSite, true);
  const profile = await mkdtemp(join(tmpdir(), `handoff-result-${engine}-`));
  let context;
  try {
    context = await { chromium, firefox, webkit }[engine].launchPersistentContext(profile, { args: launchArgs[engine] ?? [] });
    const page = context.pages()[0] ?? await context.newPage();
    page.setDefaultTimeout(60000);
    const panel = page.locator('#resultList .nd-result-handoff');
    const summary = panel.locator('summary');
    const app = panel.getByRole('combobox', { name: 'App', exact: true });
    const open = panel.getByRole('button', { name: 'Open in this tab' });
    await firstVisit(page, `${site.origin}/table-cleaner/`);
    await waitForApp(page);
    await page.locator('#datasetInput').setInputFiles({
      name: 'sample.csv', mimeType: 'text/csv', buffer: Buffer.from('id,value\nA,1\nA,1\n+/-,2\n'),
    });
    await page.locator('#runButton').click();
    await summary.press('Enter');
    await expect(panel.locator('select')).toHaveCount(1);
    await expect(app.locator('option[value="table-cleaner"]')).toHaveCount(0);
    await expect(open).toBeDisabled();
    // A spreadsheet-safe download escapes the label. A neighbouring app must
    // receive the original cell text, with no extra apostrophe.
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#resultList [data-stage="table"] .nd-download-btn').click(),
    ]);
    assert.equal(await readFile(await download.path(), 'utf8'), "id,value\nA,1\n'+/-,2\n");
    await app.selectOption('table-profile');
    await summary.click();
    await summary.click();
    await expect(app).toHaveValue('table-profile');
    assert.equal(page.url(), `${site.origin}/table-cleaner/`);
    await open.click();
    await page.waitForURL(`${site.origin}/table-profile/`);
    await expect(page.locator('#fileInfo')).toHaveText('sample_table-cleaner.csv');
    await expect(page.locator('#runButton')).toBeEnabled();
    await expect(page.locator('#resultList [data-stage]')).toHaveCount(0);
    assert.deepEqual(await page.evaluate(async () => {
      const { source, files } = window[Symbol.for('neurodesk.handoff')];
      return {
        app: source.app, files: await Promise.all(files.map(file => file.text())),
        secrets: Object.keys(sessionStorage).filter(key => key.startsWith('neurodesk-handoff:')),
      };
    }), { app: 'table-cleaner', files: ['"id","value"\n"A","1"\n"+/-","2"\n'], secrets: [] });

    // Both N4 and NiiMath need WebGL2. Exercise a non-default row and a
    // failed preflight without losing the original or the grouped download.
    if (engine !== 'chromium') return;
    await page.goto(`${site.origin}/n4/`);
    await waitForApp(page);
    const series = biasedSeries({ frames: 1, bvals: [0] });
    await page.locator('#imageInput').setInputFiles(series.files[0]);
    await expect(page.locator('#runButton')).toBeEnabled();
    await page.locator('#advancedSettings > summary').click();
    await page.locator('#maskInput').setInputFiles(tissueMask());
    await expect(page.locator('#maskInfo')).toContainText('voxels');
    await page.locator('#runButton').click();
    await summary.click();
    const result = panel.getByRole('combobox', { name: 'Result' });
    assert.deepEqual(await result.locator('option').evaluateAll(options => options.map(o => o.value)), ['image', 'bias', 'mask']);
    await result.selectOption('bias');
    await app.selectOption('niimath');
    // The isolation service worker can handle the HEAD before Playwright's
    // page routes see it. Fail just that request and leave navigation real.
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = (url, options) => {
        if (options?.method === 'HEAD' && new URL(url, location.href).pathname === '/niimath/') {
          window.fetch = original;
          return Promise.resolve(new Response(null, { status: 503 }));
        }
        return original(url, options);
      };
    });
    await open.click();
    await expect(panel.locator('.nd-field-error')).toContainText('Try again');
    await expect(page.locator('[data-stage="input"] .nd-download-btn')).toBeEnabled();
    await expect(page.locator('.nd-result-archive')).toBeEnabled();
    await open.click();
    await page.waitForURL(`${site.origin}/niimath/`);
    await expect(page.locator('#fileInfo')).toHaveText('sub-01_desc-n4_biasfield.nii.gz');
    await expect(page.locator('#processButton')).toBeEnabled();
    assert.equal(await page.evaluate(() => window[Symbol.for('neurodesk.handoff')].files.length), 1);
  } finally {
    await context?.close();
    if (owned) await site.close();
    await rm(profile, { recursive: true, force: true });
  }
}

export async function runAppHandoff({ site, engines = ['chromium', 'firefox', 'webkit'] } = {}) {
  const failures = [];
  try {
    for (const engine of engines) {
      try {
        await resultHandoff(engine, site);
        console.log(`PASS ${engine}, opening selected results in another app`);
      } catch (error) {
        failures.push(`${engine}, result handoff: ${error.message}`);
        console.error(`FAIL ${engine}, result handoff: ${error.message}`);
      }
      for (const isolationHeaders of [true, false]) {
        const label = `${engine}, ${isolationHeaders ? 'isolation headers' : 'isolation service worker'}`;
        try {
          const loads = await handoff(engine, isolationHeaders, site);
          console.log(`PASS ${label}: image loaded from DICOM View (${loads} receiving page load${loads === 1 ? '' : 's'})`);
        } catch (error) {
          failures.push(`${label}: ${error.message}`);
          console.error(`FAIL ${label}: ${error.message}`);
        }
      }
      try {
        const seconds = await shellHandoff(engine, site);
        console.log(`PASS ${engine}, shell receiver: Carotid Flow received the series ${seconds.toFixed(1)} s after its page started`);
      } catch (error) {
        failures.push(`${engine}, shell receiver: ${error.message}`);
        console.error(`FAIL ${engine}, shell receiver: ${error.message}`);
      }
    }
  } finally {
    site?.setIsolationHeaders(true);
  }
  if (failures.length) {
    throw new Error(`${failures.length} handoff check(s) failed:\n${failures.join('\n')}`);
  }
}

if (isEntrypoint(import.meta.url)) {
  const engines = process.argv.slice(2).length ? process.argv.slice(2) : ['chromium', 'firefox', 'webkit'];
  await runAppHandoff({ engines });
}
