import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import * as nifti from 'nifti-reader-js';
import { selectExample } from '../../../test-utils/load-example.mjs';
import { serveSite } from '../../../test-utils/serve-site.mjs';

const deployedUrl = process.env.VESSELBOOST_URL;
// Serve the app's own production build; the composite site is not assembled in per-app CI jobs.
const site = deployedUrl ? null : await serveSite(new URL('../dist/', import.meta.url).pathname, { isolationHeaders: false });
const browser = await chromium.launch({ args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'] });
const artifacts = join(process.env.TMPDIR || process.env.RUNNER_TEMP || 'test-results', 'vesselboost-example');
await mkdir(artifacts, { recursive: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(60000);
  page.on('pageerror', error => console.error(error));
  page.on('console', message => {
    if (message.type() === 'error') console.error(message.text());
  });
  await page.context().route(/googletagmanager\.com|google-analytics\.com/, route => route.fulfill({ body: '' }));
  await page.goto(deployedUrl || `${site.origin}/`);
  await page.waitForFunction(() => crossOriginIsolated && navigator.serviceWorker.controller !== null);
  const openSection = async id => {
    const toggle = page.locator(`#${id} [data-disclosure-toggle]`);
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  };
  await selectExample(page, 'lausanne-tof-cow');
  console.log('Example loaded');
  await expect(page.locator('#skipDownsampleBtn')).toBeEnabled({ timeout: 60000 });
  await expect(page.locator('#modelSelect')).toHaveValue('manual');
  await page.screenshot({ path: join(artifacts, 'desktop-tof.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(artifacts, 'phone-tof.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSection('stepDownsampleSection');
  await page.locator('#downsampleFactor').selectOption('4');
  await page.locator('#runDownsampleBtn').click();
  await expect(page.locator('#skipN4Btn')).toBeEnabled({ timeout: 180000 });
  await openSection('stepN4Section');
  await page.locator('#skipN4Btn').click();
  await expect(page.locator('#skipDenoiseBtn')).toBeEnabled({ timeout: 60000 });
  await openSection('stepDenoiseSection');
  await page.locator('#skipDenoiseBtn').click();
  await expect(page.locator('#runSegmentation')).toBeEnabled({ timeout: 60000 });
  await page.locator('#runSegmentation').click();
  await page.waitForFunction(() => !!window.app.inferenceExecutor.getResult('segmentation'), null, { timeout: 600000 });
  const downloadEvent = page.waitForEvent('download');
  await page.evaluate(() => window.app.inferenceExecutor.downloadStage('segmentation'));
  const download = await downloadEvent;
  const path = join(artifacts, download.suggestedFilename());
  await download.saveAs(path);
  const bytes = await readFile(path);
  let buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  if (nifti.isCompressed(buffer)) buffer = nifti.decompress(buffer);
  const header = nifti.readHeader(buffer);
  assert.equal(header.datatypeCode, 2, 'Expected uint8 vessel labels');
  const labels = new Uint8Array(nifti.readImage(header, buffer));
  const vessels = labels.reduce((count, label) => count + (label > 0 ? 1 : 0), 0);
  assert.ok(vessels > 0 && vessels < labels.length / 2, 'Expected sparse, nonempty vessel segmentation');
  await page.screenshot({ path: join(artifacts, 'segmentation.png'), fullPage: true });
  console.log(`Example loaded, segmented at 4x downsampling, and downloaded: ${path} (${vessels} vessel voxels)`);
} catch (error) {
  // Pipeline state and the technical log explain a step that never enabled.
  const page = browser.contexts()[0]?.pages()[0];
  const state = await page?.evaluate(() => ({
    stepStatus: window.app?.inferenceExecutor?.stepStatus,
    running: window.app?.inferenceExecutor?.isRunning(),
    log: document.getElementById('consoleOutput')?.innerText,
  })).catch(() => null);
  console.error('Pipeline state at failure:', JSON.stringify(state, null, 2));
  throw error;
} finally {
  await browser.close();
  await site?.close();
}
