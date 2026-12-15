import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { gpuBrowser, hardwareGpu } from '../../../test-utils/hardware-gpu.mjs';
import { diffusion } from './diffusion.mjs';

test.use(gpuBrowser);

test('explicit roles fit a known tensor through the real CPU worker and download measured FA', async ({ page }) => {
  test.setTimeout(180_000);
  // Exercise the documented unmasked fallback without running a full neural model on SwiftShader.
  await page.context().route('**/brainchop/**', (route) => route.fulfill({ status: 503, body: 'Model unavailable for fallback check' }));
  await page.goto('/');
  for (const [role, file] of Object.entries(diffusion())) {
    await page.locator('#neurodesk-input-transfer').setInputFiles({ ...file, mimeType: 'application/octet-stream' });
    await page.evaluate((role) => globalThis.neurodeskAutomation.dispatch('adopt', { role }), role);
  }
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('start', { operation: 'fit' }));
  await expect.poll(async () => (await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot'))).state, { timeout: 120_000 }).not.toBe('running');
  const snapshot = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot'));
  expect(snapshot.state, snapshot.error?.message).toBe('succeeded');
  const { report } = snapshot;
  expect(report.provenance.tensor.masked).toBe(false);
  expect(report.provenance.tensor.maskFailure).toBeTruthy();
  expect(report.inputs.bvec[0].filename).toBe('directions.bvec');
  const [artifactId, artifact] = Object.entries(report.artifacts).find(([, artifact]) => artifact.role === 'fa');
  const downloading = page.waitForEvent('download');
  await page.evaluate((artifactId) => globalThis.neurodeskAutomation.dispatch('download', { artifactId }), artifactId);
  const bytes = await readFile(await (await downloading).path());
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(artifact.sha256);
  const fa = gunzipSync(bytes);
  expect(fa.readInt16LE(70)).toBe(16);
  expect(fa.readFloatLE(fa.readFloatLE(108) + 256 * 4)).toBeCloseTo(Math.sqrt(1 / 2.75), 3);
});

async function receiveInTractStudio(page, send) {
  // Resolve the shipped module before navigation. The standalone preview
  // and the full catalogue mount the shell at different paths.
  const receiver = await page.locator('script[data-neurodesk-app-shell]').evaluate(script => {
    const components = new URL(script.dataset.componentsHref || 'shell-adapters/components/', script.src);
    return new URL('handoff/index.js', components).href;
  });
  await page.context().route('**/tractstudio/', route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Receive tracts</title>' }));
  await send(receiver);
  await page.waitForURL('**/tractstudio/#handoff=*');
  return page.evaluate(async url => {
    const { takeHandoff } = await import(url);
    const { source, files } = await takeHandoff();
    const payload = await Promise.all(files.map(async file => {
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      return { name: file.name, sha256 };
    }));
    return { app: source.app, payload, consumed: await takeHandoff() === null };
  }, receiver);
}

// Exercise the same receiver and navigation without a GPU or reference acquisition.
test('the standalone preview can claim results at the TractStudio path', async ({ page }) => {
  await page.goto('/');
  const received = await receiveInTractStudio(page, receiver => page.evaluate(async url => {
    const { sendHandoff } = await import(url);
    await sendHandoff({
      source: { app: 'dwi2trx', title: 'dwi2trx' },
      target: 'tractstudio',
      files: [new File(['tracks'], 'scan.trx'), new File(['map'], 'scan_FA.nii.gz')],
    });
  }, receiver));
  expect(received).toEqual({
    app: 'dwi2trx',
    payload: [
      { name: 'scan.trx', sha256: createHash('sha256').update('tracks').digest('hex') },
      { name: 'scan_FA.nii.gz', sha256: createHash('sha256').update('map').digest('hex') },
    ],
    consumed: true,
  });
});

test('hardware tractography returns tensor maps and a hashed TRX for the reference DWI', async ({ page }) => {
  test.skip(!hardwareGpu || !process.env.DWI2TRX_FIXTURE_DIR, 'Requires hardware WebGPU with subgroups and DWI2TRX_FIXTURE_DIR.');
  test.setTimeout(600_000);
  await page.goto('/');
  for (const [role, extension] of [['image','nii.gz'],['bval','bval'],['bvec','bvec']]) {
    await page.locator('#neurodesk-input-transfer').setInputFiles(`${process.env.DWI2TRX_FIXTURE_DIR}/dwi.${extension}`);
    await page.evaluate((role) => globalThis.neurodeskAutomation.dispatch('adopt', { role }), role);
  }
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('start', { operation: 'tractography' }));
  await expect.poll(async () => (await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot'))).state, { timeout: 540_000 }).not.toBe('running');
  const snapshot = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot'));
  expect(snapshot.state, snapshot.error?.message).toBe('succeeded');
  expect(snapshot.report.measurements.streamlines).toBeGreaterThan(0);
  await expect(page.locator('#openTractStudio')).toBeVisible();
  await expect(page.locator('#openTractStudio')).toBeEnabled();
  expect(snapshot.report.provenance.tracking.parameters.maxPts).toBe('unbounded');
  expect(snapshot.report.provenance.tracking.maxLengthMm).toBe(250);
  const reportDownload = page.waitForEvent('download');
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('download', { artifactId: 'report' }));
  const downloadedReport = JSON.parse(await readFile(await (await reportDownload).path(), 'utf8'));
  expect(downloadedReport).toEqual(snapshot.report);
  expect(Object.values(snapshot.report.artifacts).map(({ role }) => role).sort()).toEqual(['fa','l1','l2','l3','md','mo','s0','tensor','tracts','v1','v2','v3']);
  // Chromium stops a tab's scripted downloads after ten; the other maps are checked by the fit tests.
  for (const [artifactId, artifact] of Object.entries(snapshot.report.artifacts).filter(([, artifact]) => ['fa', 'v1', 'tracts'].includes(artifact.role))) {
    const downloading = page.waitForEvent('download');
    await page.evaluate((artifactId) => globalThis.neurodeskAutomation.dispatch('download', { artifactId }), artifactId);
    const bytes = await readFile(await (await downloading).path());
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(artifact.sha256);
  }

  const received = await receiveInTractStudio(page, () => page.locator('#openTractStudio').click());
  const digestFor = role => Object.values(snapshot.report.artifacts).find(artifact => artifact.role === role).sha256;
  expect(received).toEqual({
    app: 'dwi2trx',
    payload: [
      { name: expect.stringMatching(/\.trx$/), sha256: digestFor('tracts') },
      { name: expect.stringMatching(/_FA\.nii\.gz$/), sha256: digestFor('fa') },
    ],
    consumed: true,
  });
});

test('a tensor fit failure started from the button reaches the status bar once, without a page error', async ({ page }) => {
  test.setTimeout(120_000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto('/');
  const { image, bval, bvec } = diffusion();
  const files = [[image, 'dwi.nii'], [bval, 'dwi.bval'], [bvec, 'dwi.bvec']].map(([file, name]) => ({ ...file, name, mimeType: 'application/octet-stream' }));
  await page.locator('#filePicker').setInputFiles(files);
  await expect(page.locator('#statusText')).toContainText('7 volumes', { timeout: 60_000 });
  await page.context().route('**/tensor-worker*.js', (route) => route.fulfill({ status: 503, body: 'Worker unavailable for failure check' }));
  await page.locator('#maskFitBtn').click();
  await expect(page.locator('#statusText')).toContainText('Tensor fit failed');
  await expect(page.locator('#statusText')).toHaveClass(/error/);
  await expect(page.locator('#maskFitBtn')).toBeEnabled();
  // The fit reported its own failure; the click handler must not add a second, generic one.
  await expect(page.locator('#consoleOutput')).toContainText('Tensor fit failed');
  expect((await page.locator('#consoleOutput').innerText()).match(/Tensor fit failed/g)).toHaveLength(1);
  expect(pageErrors).toEqual([]);
});
