// Browser tests against the built app (see playwright.config.js): the shell, the example
// through indexing, conversion, the header explorer and dicompare, and their failure,
// cancellation and retry paths.
import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dicomSeries, explicit, localizerFile } from '../../../test-utils/dicom-fixture.mjs';
import { PREFIX_BYTES } from '../src/dicom-index.js';
import { selectExample } from '../../../test-utils/load-example.mjs';

const [example] = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));
const EXAMPLE_SERIES = 'Series 5: anat-T1w · 1 image';

const picker = (page) => page.getByRole('combobox', { name: 'Input', exact: true });
const exampleState = (page) => page.locator('[data-neurodesk-examples]');
const status = (page) => page.locator('#statusText');
const headerRows = (page) => page.locator('#headerRows tr');

function niftiDims(bytes) {
  expect(bytes.readInt32LE(0)).toBe(348);
  return [1, 2, 3].map((axis) => bytes.readInt16LE(40 + 2 * axis));
}

test('the shared app bar owns information actions and the page is cross-origin isolated', async ({ page }) => {
  await page.goto('./');
  await expect(status(page)).toHaveText('Drag and drop files');
  const bar = page.locator('.nd-app-bar:visible');
  await expect(bar).toHaveCount(1);
  await bar.getByRole('button', { name: 'About', exact: true }).click();
  await expect(page.locator('#infoDialog')).toContainText('dcm2niix');
  await page.locator('#infoDialog').getByRole('button', { name: 'Close' }).click();
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
});

test('the example opens as multi-series that converts, downloads and explains its header', async ({ page }) => {
  test.setTimeout(300000);
  await page.goto('./');
  await selectExample(page, example.id);
  await expect(page.locator('#emptyState')).toBeHidden();
  await expect(page.locator('#fileInfo')).toHaveText('6 images · 5 series');
  await expect(status(page)).toHaveText(EXAMPLE_SERIES, { timeout: 120000 });
  await expect(page.locator('#seriesList')).toContainText('5 · anat-T1w · MR · 1 image');
  const background = (selector) => page.locator(selector).first().evaluate((node) => getComputedStyle(node).backgroundColor);
  await expect(page.locator('#seriesList .nd-view-btn.active')).toHaveCount(1);
  expect(await background('#seriesList .nd-view-btn.active')).not.toBe(await background('#seriesList .nd-download-btn'));
  await expect(page.locator('#seriesInfo')).toHaveText('T1 · 256 × 256');
  await expect(page.locator('#imageLabel')).toHaveText(/\.nii$/);

  const downloads = [];
  page.on('download', (download) => downloads.push(download));
  await page.locator('#seriesList .nd-volume-toggle', { hasText: '5 · anat-T1w' }).getByRole('button', { name: 'Download', exact: true }).click();
  await expect.poll(() => downloads.length).toBe(2);
  const [image, sidecar] = downloads;
  for (const download of [image, sidecar]) {
    const name = download.suggestedFilename();
    expect(name, 'no study date or time').not.toMatch(/20200101|0900/);
    expect(name, 'no folder name dcm2niix saw').not.toMatch(/input/i);
  }
  expect([image.suggestedFilename(), sidecar.suggestedFilename()]).toEqual(['series5_anat-T1w.nii', 'series5_anat-T1w.json']);
  expect(niftiDims(readFileSync(await image.path()))).toEqual([192, 256, 256]);
  expect(JSON.parse(readFileSync(await sidecar.path(), 'utf8')).EchoTime).toBe(0.00232);

  await page.locator('[data-view="header"]').click();
  await expect(page.locator('#headerReport')).toBeVisible();
  await expect(page.locator('#headerNote')).toContainText('s05_t1w_0001.dcm');
  expect(await headerRows(page).count()).toBeGreaterThan(150);

  await page.locator('#headerSource').selectOption('sidecar');
  await expect(page.locator('#instanceSlider')).toBeDisabled();
  await page.locator('#headerFilter').fill('EchoTime');
  await expect(headerRows(page).first()).toContainText('0.00232');
  const csv = page.waitForEvent('download');
  await page.locator('#downloadHeader').click();
  const table = await csv;
  expect(table.suggestedFilename()).toBe('series5_sidecar.csv');
  expect(readFileSync(await table.path(), 'utf8')).toContain(',EchoTime,,0.00232,0,false');

  // Switch to the 2-instance BOLD series to exercise instance scrubbing and varying-only filtering.
  await page.locator('[data-view="image"]').click();
  await page.locator('#seriesList .nd-volume-toggle', { hasText: '12 · func-bold_task-smt' }).getByRole('button', { name: 'View', exact: true }).click();
  await expect(status(page)).toHaveText('Series 12: func-bold_task-smt · 1 image', { timeout: 120000 });
  await page.locator('[data-view="header"]').click();
  await page.locator('#headerSource').selectOption('dicom');
  await page.locator('#headerFilter').fill('(0020,0012)');
  await expect(headerRows(page)).toHaveCount(1);
  const first = await headerRows(page).locator('td').nth(3).textContent();
  await page.locator('#instanceSlider').fill('1');
  await expect(page.locator('#instanceLabel')).toHaveText('2 of 2');
  await expect(headerRows(page).locator('td').nth(3)).not.toHaveText(first);
  await page.locator('#headerFilter').fill('');
  await page.locator('#varyingOnly').check();
  await expect(headerRows(page)).toHaveCount(5);
  await expect(page.locator('#headerRows tr:not([data-flag])')).toHaveCount(0);
  await expect(page.locator('#headerRows')).toContainText('AcquisitionNumber');
});

test('dicompare fails, cancels and retries, then summarises the example and checks a schema', async ({ page }) => {
  test.setTimeout(900000);
  // Live workers started from blob: URLs: dicompare's, and inlined ones the viewer may start.
  await page.addInitScript(() => {
    const Native = window.Worker;
    window.blobWorkers = new Set();
    window.heldChecks = [];
    window.Worker = class extends Native {
      constructor(url, options) {
        super(url, options);
        if (String(url).startsWith('blob:')) window.blobWorkers.add(this);
      }

      terminate() {
        window.blobWorkers.delete(this);
        super.terminate();
      }

      postMessage(message, transfer) {
        if (message?.type === 'analyzeFiles') {
          const sizes = message.payload.fileContents.map((buffer) => buffer.byteLength);
          window.analyzed = { files: sizes.length, bytes: sizes.reduce((sum, size) => sum + size, 0), transferred: transfer?.length ?? 0 };
        }
        if (message?.type === 'validateAcquisition' && window.holdChecks) {
          window.heldChecks.push(message);
          return;
        }
        if (message?.type === 'validateAcquisition' && window.breakChecks) {
          return super.postMessage({ ...message, payload: { ...message.payload, acquisitionIndex: 99 } }, transfer);
        }
        super.postMessage(message, transfer);
      }
    };
  });
  await page.goto('./');
  await selectExample(page, example.id);
  await expect(status(page)).toHaveText(EXAMPLE_SERIES, { timeout: 180000 });
  await page.locator('#protocolSection > summary').click();
  const button = page.locator('#protocolButton');
  await expect(button).toHaveText('Summarize protocol');

  const workerScript = '**/assets/dicompare-worker-*.js';
  await page.context().route(workerScript, (route) => route.fulfill({ status: 503, body: '' }));
  await button.click();
  await expect(status(page)).toContainText('Failed to load dicompare worker');
  await expect(status(page)).toHaveClass(/error/);
  await page.context().unroute(workerScript);

  // Hold each fetch of the worker script, so the cancel lands while start-up is still
  // fetching and the retry's fetch completes after the cancelled one's.
  const held = [];
  await page.context().route(workerScript, (route) => { held.push(route); });
  const workersBefore = await page.evaluate(() => window.blobWorkers.size);
  await button.click();
  await expect.poll(() => held.length).toBe(1);
  await page.locator('#cancelButton').click();
  await expect(status(page)).toHaveText('Protocol summary cancelled');
  await expect(button).toBeEnabled();
  await button.click();
  await expect.poll(() => held.length).toBe(2);
  await held[0].continue();
  await held[1].continue();
  await page.context().unroute(workerScript);
  await expect(status(page)).toHaveText('5 acquisitions summarised', { timeout: 600000 });
  expect(await page.evaluate(() => window.blobWorkers.size), 'the cancelled start-up created no worker').toBe(workersBefore + 1);
  await expect(page.locator('#protocolReport')).toBeVisible();
  await expect(page.locator('#protocolSummary caption', { hasText: 'acq-anat-t1w · 192 files' })).toBeVisible();
  const analyzed = await page.evaluate(() => window.analyzed);
  expect(analyzed.files).toBe(6);
  expect(analyzed.transferred, 'the buffers move to the worker').toBe(6);
  expect(analyzed.bytes, 'headers only: pixel data excluded').toBeLessThan(12 * 1024 * 1024);

  await page.locator('#schemaSelect').selectOption({ label: 'QSM Consensus Guidelines' });
  await expect(button).toHaveText('Check compliance');
  // Cancelling a check ends the worker; the next check must start a new one.
  await page.evaluate(() => { window.holdChecks = true; });
  const workersBeforeCheck = await page.evaluate(() => window.blobWorkers.size);
  await button.click();
  await expect.poll(() => page.evaluate(() => window.heldChecks.length)).toBe(1);
  await page.locator('#cancelButton').click();
  await expect(status(page)).toHaveText('Protocol summary cancelled');
  expect(await page.evaluate(() => window.blobWorkers.size), 'the cancelled check ended its worker').toBe(workersBeforeCheck - 1);
  await page.evaluate(() => { window.holdChecks = false; });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(status(page)).toHaveText('5 acquisitions checked against QSM Consensus Guidelines', { timeout: 120000 });
  await expect(page.locator('#complianceReport .dicompare-error')).toHaveCount(0);
  // Enhanced MR shared functional groups expose FlipAngle, RepetitionTime and PixelBandwidth,
  // turning four previously missing-field checks into passes and evaluating T1w Ernst angle (8.00°).
  await expect(page.locator('#complianceReport .dicompare-summary')).toContainText('25 Passed');
  await expect(page.locator('#complianceReport')).not.toContainText('Missing fields: FlipAngle, RepetitionTime');
  await expect(page.locator('#complianceReport')).toContainText('Found 8.00°');
  await expect(page.locator('#complianceReport .dicompare-status-fail').first()).toBeVisible();

  await page.evaluate(() => { window.breakChecks = true; });
  await button.click();
  await expect(status(page)).toHaveText(/^5 acquisitions could not be checked against QSM Consensus Guidelines: ValueError: Invalid acquisition index 99\./, { timeout: 120000 });
  await expect(status(page)).toHaveClass(/error/);
});

for (const failure of ['download', 'corrupt download']) {
  test(`a failed example (${failure}) can be retried`, async ({ page }) => {
    const fixtures = dicomSeries({ series: 7, slices: 4 });
    const files = fixtures.map(({ buffer }, index) => ({
      ...example.files[index],
      sha256: createHash('sha256').update(buffer).digest('hex'),
      bytes: buffer.length,
    }));
    const bodies = new Map(files.map((file, index) => [file.url, fixtures[index].buffer]));
    let failing = true;
    await page.context().route(url => bodies.has(url.href), route => {
      const url = route.request().url();
      if (failing && failure === 'corrupt download') return route.fulfill({ body: 'not a DICOM file' });
      if (failing && url === files[0].url) return route.fulfill({ status: 503, body: '' });
      return route.fulfill({ body: bodies.get(url), contentType: 'application/dicom' });
    });
    await page.goto('./');
    await exampleState(page).evaluate((selector, files) => {
      selector.examples = [{ ...selector.examples[0], label: 'Synthetic retry fixture', files }];
    }, files);
    await picker(page).selectOption(example.id);
    await expect(exampleState(page)).toHaveAttribute('data-example-state', 'error', { timeout: 60000 });
    await expect(status(page)).toContainText(failure === 'download' ? 'HTTP 503' : 'size mismatch');
    await expect(page.locator('#protocolButton')).toBeDisabled();
    await expect(picker(page)).toBeEnabled();
    failing = false;
    await selectExample(page, example.id);
    await expect(page.locator('#fileInfo')).toHaveText('4 images · 1 series');
    await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  });
}

test('cancelling while headers are read commits nothing and permits a retry', async ({ page }) => {
  const fixtures = dicomSeries({ series: 7, slices: 4 }).map(({ buffer }) =>
    Buffer.concat([buffer, explicit(0xfffc, 0xfffc, 'OB', Buffer.alloc(PREFIX_BYTES))]));
  const files = fixtures.map((buffer, index) => ({
    ...example.files[index],
    sha256: createHash('sha256').update(buffer).digest('hex'),
    bytes: buffer.length,
  }));
  const bodies = new Map(files.map((file, index) => [file.url, fixtures[index]]));
  await page.context().route(url => bodies.has(url.href), route => route.fulfill({
    body: bodies.get(route.request().url()),
    contentType: 'application/dicom',
  }));
  await page.goto('./');
  await exampleState(page).evaluate((selector, files) => {
    selector.examples = [{ ...selector.examples[0], label: 'Synthetic header cancellation fixture', files }];
  }, files);
  await page.evaluate((prefixBytes) => {
    const read = Blob.prototype.arrayBuffer;
    // Only a header read: the example's checksum reads take whole files.
    Blob.prototype.arrayBuffer = function () {
      if (this.size !== prefixBytes) return read.call(this);
      // Pause one header only so releasing it lets the entire cancelled import settle.
      Blob.prototype.arrayBuffer = read;
      const blob = this;
      return new Promise((resolve, reject) => {
        window.finishRead = () => read.call(blob).then(resolve, reject);
      });
    };
  }, PREFIX_BYTES);
  await picker(page).selectOption(example.id);
  await page.waitForFunction(() => typeof window.finishRead === 'function', null, { timeout: 60000 });
  await page.getByRole('button', { name: 'Cancel example download', exact: true }).click();
  await page.evaluate(() => window.finishRead());
  await expect(exampleState(page)).toHaveAttribute('data-example-state', 'cancelled');
  await expect(status(page)).toHaveText('Reading DICOM headers cancelled');
  await expect(page.locator('#fileInfo')).toBeHidden();
  await expect(page.locator('#seriesList .nd-volume-toggle')).toHaveCount(0);
  await selectExample(page, example.id);
  await expect(page.locator('#fileInfo')).toHaveText('4 images · 1 series');
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
});

test('chosen files list every series, skip what is not DICOM, and switch series on View', async ({ page }) => {
  await page.goto('./');
  const files = [...dicomSeries({ series: 7, slices: 4 }), ...dicomSeries({ series: 3, slices: 4 })]
    .map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer }));
  files.push({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') });
  await page.locator('#dicomInput').setInputFiles(files);
  await expect(page.locator('#fileInfo')).toHaveText('8 images · 2 series · 1 skipped');
  await expect(status(page)).toHaveText('Series 3: test_scan_3 · 1 image', { timeout: 60000 });
  await page.locator('#seriesList .nd-volume-toggle', { hasText: 'test_scan_7' }).getByRole('button', { name: 'View' }).click();
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  await expect(page.locator('#seriesInfo')).toContainText('16 × 16 · TR 2000 ms · TE 20 ms');
  await expect(page.locator('#technicalLog')).toContainText('Skipped notes.txt: not a DICOM file');
});

test('a downloaded sidecar leaves out the patient\'s name and birth date', async ({ page }) => {
  await page.goto('./');
  const files = dicomSeries({ series: 7, slices: 4, patient: { birthDate: '19800101', studyDate: '20240102' } })
    .map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer }));
  await page.locator('#dicomInput').setInputFiles(files);
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  const downloads = [];
  page.on('download', (download) => downloads.push(download));
  await page.locator('#seriesList').getByRole('button', { name: 'Download', exact: true }).click();
  await expect.poll(() => downloads.length).toBe(2);
  const sidecar = JSON.parse(readFileSync(await downloads[1].path(), 'utf8'));
  expect(sidecar.SeriesDescription).toBe('test_scan_7');
  expect(sidecar).not.toHaveProperty('PatientName');
  expect(sidecar).not.toHaveProperty('PatientBirthDate');
});

test('cancelling while the image loads keeps it off screen, and View loads it again', async ({ page }) => {
  await page.goto('./');
  // NiiVue hands each image file to its loader worker; holding that message holds the load.
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    const held = [];
    window.heldImageReads = () => held.length;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (!(message?.url instanceof File)) return post.call(this, message, ...rest);
      held.push(() => post.call(this, message, ...rest));
    };
    window.releaseImageReads = () => {
      Worker.prototype.postMessage = post;
      for (const release of held) release();
    };
  });
  const files = dicomSeries({ series: 7, slices: 4 }).map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer }));
  await page.locator('#dicomInput').setInputFiles(files);
  await page.waitForFunction(() => window.heldImageReads() > 0, null, { timeout: 60000 });
  await page.locator('#cancelButton').click();
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · conversion cancelled');
  await page.evaluate(() => window.releaseImageReads());
  await page.waitForTimeout(1000);
  await expect(page.locator('#emptyState')).toBeVisible();
  await expect(page.locator('#imageLabel')).toHaveText('');
  await page.locator('#seriesList .nd-volume-toggle').getByRole('button', { name: 'View' }).click();
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  await expect(page.locator('#emptyState')).toBeHidden();
  await expect(page.locator('#imageLabel')).toHaveText(/\.nii$/);
});

test('an image still loading when another series is chosen is cleared before that one loads', async ({ page }) => {
  await page.goto('./');
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    const held = [];
    window.heldImageReads = () => held.length;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (!(message?.url instanceof File)) return post.call(this, message, ...rest);
      held.push(() => post.call(this, message, ...rest));
    };
    window.releaseImageRead = (index) => held[index]();
  });
  const files = [...dicomSeries({ series: 7, slices: 4 }), ...dicomSeries({ series: 3, slices: 4 })]
    .map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer }));
  await page.locator('#dicomInput').setInputFiles(files);
  await page.waitForFunction(() => window.heldImageReads() === 1, null, { timeout: 60000 });
  await page.locator('#seriesList .nd-volume-toggle', { hasText: 'test_scan_7' }).getByRole('button', { name: 'View' }).click();
  await expect(page.locator('#imageLabel')).toContainText('test_scan_7', { timeout: 60000 });
  await page.evaluate(() => window.releaseImageRead(0));
  await page.waitForFunction(() => window.heldImageReads() === 2, null, { timeout: 60000 });
  await expect(page.locator('#emptyState'), 'series 3 left the viewer while series 7 still loads').toBeVisible();
  await page.evaluate(() => window.releaseImageRead(1));
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  await expect(page.locator('#emptyState')).toBeHidden();
});

test('protocol actions wait while a replacement folder is read', async ({ page }) => {
  await page.goto('./');
  const files = (series) => dicomSeries({ series, slices: 2 }).map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer }));
  await page.locator('#dicomInput').setInputFiles(files(1));
  await expect(page.locator('#fileInfo')).toHaveText('2 images · 1 series');
  await page.locator('#protocolSection > summary').click();
  const button = page.locator('#protocolButton');
  await expect(button).toBeEnabled();
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    const pending = [];
    window.pendingReads = () => pending.length;
    Blob.prototype.arrayBuffer = function () {
      return new Promise((resolve, reject) => pending.push(() => read.call(this).then(resolve, reject)));
    };
    window.finishRead = () => {
      Blob.prototype.arrayBuffer = read;
      for (const release of pending) release();
    };
  });
  await page.locator('#dicomInput').setInputFiles(files(2));
  await page.waitForFunction(() => window.pendingReads() > 0);
  await expect(button).toBeDisabled();
  await page.evaluate(() => window.finishRead());
  await expect(page.locator('#seriesList')).toContainText('test_scan_2');
  await expect(button).toBeEnabled();
});

test('a folder whose series fails to convert never keeps the previous folder\'s image', async ({ page }) => {
  await page.goto('./');
  const valid = dicomSeries({ series: 7, slices: 4 }).map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer }));
  await page.locator('#dicomInput').setInputFiles(valid);
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  await expect(page.locator('#emptyState')).toBeHidden();
  const pixelData = 12 + 16 * 16 * 2;
  const headersOnly = dicomSeries({ series: 3, slices: 4 })
    .map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer: buffer.subarray(0, buffer.length - pixelData) }));
  await page.locator('#dicomInput').setInputFiles(headersOnly);
  await expect(page.locator('#fileInfo')).toHaveText('4 images · 1 series');
  await expect(page.locator('#statusText')).not.toContainText('converting', { timeout: 60000 });
  await expect(page.locator('#emptyState')).toBeVisible();
  await expect(page.locator('#imageLabel')).toHaveText('');
});

test('Load folder reads every series through the File System Access picker', async ({ page }) => {
  const tree = [4, 9].flatMap((series) => dicomSeries({ series, slices: 3 })
    .map(({ name, buffer }) => ({ dir: `series-${series}`, name, bytes: buffer.toString('base64') })));
  await page.goto('./');
  // A real directory handle: the files go into the origin's private file system,
  // and the picker the menu calls returns that folder.
  await page.evaluate(async (entries) => {
    const storage = await navigator.storage.getDirectory();
    const root = await storage.getDirectoryHandle('session', { create: true });
    for (const { dir, name, bytes } of entries) {
      const folder = await root.getDirectoryHandle(dir, { create: true });
      const writable = await (await folder.getFileHandle(name, { create: true })).createWritable();
      await writable.write(Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)));
      await writable.close();
    }
    globalThis.pickerCalls = [];
    globalThis.showDirectoryPicker = async (options) => {
      globalThis.pickerCalls.push(options);
      return root;
    };
  }, tree);
  let chooserOpened = false;
  page.on('filechooser', () => { chooserOpened = true; });
  await picker(page).selectOption({ label: 'Load folder…' });
  await expect(page.locator('#fileInfo')).toHaveText('6 images · 2 series');
  await expect(page.locator('#seriesList .nd-volume-toggle')).toHaveCount(2);
  expect(await page.evaluate(() => globalThis.pickerCalls)).toEqual([{ mode: 'read' }]);
  expect(chooserOpened).toBe(false);
});

test('Load folder falls back to the folder input without File System Access', async ({ page }, testInfo) => {
  const root = testInfo.outputPath('session');
  for (const series of [4, 9]) {
    const dir = path.join(root, `series-${series}`);
    mkdirSync(dir, { recursive: true });
    for (const { name, buffer } of dicomSeries({ series, slices: 3 })) writeFileSync(path.join(dir, name), buffer);
  }
  await page.addInitScript(() => {
    delete globalThis.showDirectoryPicker;
    delete globalThis.showOpenFilePicker;
  });
  await page.goto('./');
  await expect(page.locator('[data-neurodesk-input][webkitdirectory]')).toHaveCount(0);
  const chooser = page.waitForEvent('filechooser');
  await picker(page).selectOption({ label: 'Load folder…' });
  await (await chooser).setFiles(root);
  await expect(page.locator('#fileInfo')).toHaveText('6 images · 2 series');
  await expect(page.locator('#seriesList .nd-volume-toggle')).toHaveCount(2);
});

test('the automation operation returns the series index and the converted image', async ({ page }) => {
  await page.goto('./');
  const files = [...dicomSeries({ series: 5, slices: 4 }), ...dicomSeries({ series: 6, slices: 4 })]
    .map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer }));
  await page.locator('#neurodesk-input-transfer').setInputFiles(files);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch('adopt', { role: 'dicom' });
    await globalThis.neurodeskAutomation.dispatch('start', {});
  });
  await expect.poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).state), { timeout: 60000 }).toBe('succeeded');
  const report = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).report);
  expect(Object.keys(report.artifacts).sort()).toEqual(['image', 'series']);
  const download = page.waitForEvent('download');
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('download', { artifactId: 'series' }));
  const series = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
  expect(series.map((entry) => [entry.number, entry.images, entry.rows, entry.cols])).toEqual([[5, 4, 16, 16], [6, 4, 16, 16]]);
});

// Every handoff entry in this origin's store, without its file bytes; none when there is no store.
function storedHandoffs(page) {
  return page.evaluate(async () => {
    if (!(await indexedDB.databases()).some(({ name }) => name === 'neurodesk-handoff')) return [];
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('neurodesk-handoff');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const all = await new Promise((resolve) => {
      database.transaction('entries').objectStore('entries').getAll().onsuccess = ({ target }) => resolve(target.result);
    });
    database.close();
    return all.map((entry) => ({
      id: entry.id,
      target: entry.target,
      source: entry.source,
      files: entry.files.map(({ name, blob }) => ({ name, size: blob.size })),
    }));
  });
}

const fixtureFiles = (options) => dicomSeries(options).map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer }));
const handoffMenu = (page) => page.getByRole('combobox', { name: 'Open in another webapp', exact: true });
const lesionsOption = (page) => handoffMenu(page).locator('option[value="white-matter-lesions"]');
const sendTo = (page, path = 'white-matter-lesions') => handoffMenu(page).selectOption(path);

test('a converted 3D image goes to White matter lesions alone, under its download name', async ({ page }) => {
  // The standalone preview serves dicomview alone; stand in for the receiving app on the same origin.
  await page.context().route('**/white-matter-lesions/', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>receiver</title>' }));
  await page.goto('./');
  await expect(handoffMenu(page)).toBeDisabled();
  await page.locator('#dicomInput').setInputFiles(fixtureFiles({ series: 7, slices: 4, patient: { birthDate: '19800101', studyDate: '20240102' } }));
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  await expect(handoffMenu(page)).toBeEnabled();
  await expect(lesionsOption(page)).toBeEnabled();
  await expect(page.locator('#handoffNote')).toBeHidden();
  await sendTo(page);
  await page.waitForURL(/\/white-matter-lesions\/#handoff=[0-9a-f-]{36}$/);
  const entries = await storedHandoffs(page);
  expect(entries).toHaveLength(1);
  const [entry] = entries;
  expect(page.url()).toContain(`#handoff=${entry.id}`);
  expect(entry.target).toBe('white-matter-lesions');
  expect(entry.source).toEqual({ app: 'dicomview', title: 'DICOM View' });
  expect(entry.files.map(({ name }) => name)).toEqual(['series7_test_scan_7.nii']);
  expect(entry.files[0].size, 'the converted image, not a copy of the header').toBeGreaterThan(352 + 16 * 16 * 4);
  expect(await page.evaluate((id) => sessionStorage.getItem(`neurodesk-handoff:${id}`), entry.id), 'the tab holds the secret').toMatch(/^[0-9a-f]{64}$/);
});

// Loads two series and starts a send of series 3 whose check of the target waits for release().
async function heldSend(page) {
  let release;
  const checked = new Promise((resolve) => {
    page.context().route('**/white-matter-lesions/', async (route) => {
      resolve();
      await new Promise((go) => { release = go; });
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>receiver</title>' }).catch(() => {});
    });
  });
  await page.goto('./');
  await page.locator('#dicomInput').setInputFiles([...fixtureFiles({ series: 7, slices: 4 }), ...fixtureFiles({ series: 3, slices: 4 })]);
  await expect(status(page)).toHaveText('Series 3: test_scan_3 · 1 image', { timeout: 60000 });
  const before = page.url();
  await sendTo(page);
  await checked;
  await expect(handoffMenu(page), 'disabled while the send is in flight').toBeDisabled();
  return { before, release: () => release() };
}

async function expectStayed(page, before) {
  await page.waitForTimeout(1000);
  expect(page.url()).toBe(before);
  expect(await storedHandoffs(page)).toEqual([]);
}

test('choosing another series while a send checks its target cancels the send', async ({ page }) => {
  const { before, release } = await heldSend(page);
  await page.locator('#seriesList .nd-volume-toggle', { hasText: 'test_scan_7' }).getByRole('button', { name: 'View' }).click();
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  release();
  await expect(handoffMenu(page)).toBeEnabled();
  await expectStayed(page, before);
});

test('new files dropped while a send checks its target cancel the send before they are read', async ({ page }) => {
  const { before, release } = await heldSend(page);
  // The new files' headers are held too, so the send's check completes while they are read.
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    const pending = [];
    window.pendingReads = () => pending.length;
    Blob.prototype.arrayBuffer = function () {
      return new Promise((resolve, reject) => pending.push(() => read.call(this).then(resolve, reject)));
    };
    window.finishReads = () => {
      Blob.prototype.arrayBuffer = read;
      for (const finish of pending) finish();
    };
  });
  await page.locator('#dicomInput').setInputFiles(fixtureFiles({ series: 5, slices: 4 }));
  await page.waitForFunction(() => window.pendingReads() > 0);
  release();
  await expectStayed(page, before);
  await page.evaluate(() => window.finishReads());
  await expect(status(page)).toHaveText('Series 5: test_scan_5 · 1 image', { timeout: 60000 });
  await expectStayed(page, before);
});

test('a page restored from the back-forward cache after a send can send again', async ({ page }) => {
  // A 204 answer cancels the navigation, so the page stays as if Back had restored it.
  await page.context().route('**/white-matter-lesions/', (route) => route.fulfill({ status: 204 }));
  await page.goto('./');
  await page.locator('#dicomInput').setInputFiles(fixtureFiles({ series: 7, slices: 4 }));
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  await sendTo(page);
  await expect.poll(async () => (await storedHandoffs(page)).length, 'the send completed').toBe(1);
  // Locators wait for the cancelled navigation to finish, which it never does; read the page directly.
  const shown = () => page.evaluate(() => ({ disabled: document.getElementById('handoffSelect').disabled, status: document.getElementById('statusText').textContent }));
  expect((await shown()).disabled, 'disabled while the page navigates away').toBe(true);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect.poll(shown).toEqual({ disabled: false, status: 'Sent series7_test_scan_7.nii to White matter lesions' });
});

test('the footer × cancels a send while it checks its target', async ({ page }) => {
  const { before, release } = await heldSend(page);
  await expect(page.locator('#cancelButton')).toBeVisible();
  await page.locator('#cancelButton').click();
  await expect(status(page)).toHaveText('Opening series3_test_scan_3.nii in White matter lesions cancelled');
  await expect(status(page)).not.toHaveClass(/error/);
  release();
  await expect(handoffMenu(page)).toBeEnabled();
  await expectStayed(page, before);
});

test('a time series cannot be sent to White matter lesions, and says why', async ({ page }) => {
  await page.goto('./');
  await page.locator('#dicomInput').setInputFiles(fixtureFiles({ series: 8, slices: 4, volumes: 3 }));
  await expect(status(page)).toHaveText('Series 8: test_scan_8 · 1 image', { timeout: 60000 });
  await expect(page.locator('#handoffNote')).toHaveText('White matter lesions takes one 3D image; this one has 3 volumes.');
  await expect(lesionsOption(page)).toBeDisabled();
  await expect(handoffMenu(page), 'other apps still take it').toBeEnabled();
});

test('sending from the standalone app, where White matter lesions is not served, stays put and says so', async ({ page }) => {
  await page.goto('./');
  await page.locator('#dicomInput').setInputFiles(fixtureFiles({ series: 7, slices: 4 }));
  await expect(status(page)).toHaveText('Series 7: test_scan_7 · 1 image', { timeout: 60000 });
  const before = page.url();
  await sendTo(page);
  await expect(status(page)).toHaveText('/white-matter-lesions/ is not served beside this app. Download the image instead.');
  await expect(status(page)).toHaveClass(/error/);
  expect(page.url()).toBe(before);
  await expect(handoffMenu(page)).toBeEnabled();
  expect(await page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name))).not.toContain('neurodesk-handoff');
});

test('the menu lists every app of the site that takes a series, from the registry', async ({ page }) => {
  const { loadAppsRegistry } = await import('../../../scripts/lib/apps-registry.mjs');
  const registry = await loadAppsRegistry();
  const expected = registry.apps
    .filter((app) => app.id !== 'dicomview' && app.support_status !== 'retired' && app.handoff !== 'none')
    .map((app) => app.title)
    .sort((a, b) => a.localeCompare(b));
  await page.goto('./');
  const titles = await handoffMenu(page).locator('option').evaluateAll((options) => options.slice(1).map((option) => option.textContent));
  expect(titles).toEqual(expected);
  await expect(handoffMenu(page).locator('option').first()).toHaveText('Open in another webapp…');
});

test('an app that reads DICOM receives the series files, before any conversion', async ({ page }) => {
  await page.context().route('**/dicompare/', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>receiver</title>' }));
  await page.goto('./');
  const files = fixtureFiles({ series: 7, slices: 4 });
  await page.locator('#dicomInput').setInputFiles(files);
  await expect(handoffMenu(page).locator('option[value="dicompare"]')).toBeEnabled();
  await sendTo(page, 'dicompare');
  await page.waitForURL(/\/dicompare\/#handoff=[0-9a-f-]{36}$/);
  const [entry] = await storedHandoffs(page);
  expect(entry.target).toBe('dicompare');
  expect(entry.files.map(({ name }) => name).sort()).toEqual(files.map(({ name }) => name).sort());
});

test('a DICOM send survives its series finishing conversion meanwhile', async ({ page }) => {
  let releaseTarget;
  const checked = new Promise((resolve) => {
    page.context().route('**/dicompare/', async (route) => {
      // Only the check of the target waits; the navigation that follows does not.
      if (!releaseTarget) {
        resolve();
        await new Promise((go) => { releaseTarget = go; });
      }
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>receiver</title>' }).catch(() => {});
    });
  });
  // Hold dcm2niix's worker, so the conversion finishes only once the send is under way.
  const heldWorkers = [];
  await page.context().route('**/assets/worker.jpeg-*.js', (route) => { heldWorkers.push(route); });
  await page.goto('./');
  await page.locator('#dicomInput').setInputFiles(fixtureFiles({ series: 7, slices: 4 }));
  await expect(handoffMenu(page).locator('option[value="dicompare"]')).toBeEnabled();
  await sendTo(page, 'dicompare');
  await checked;
  await expect.poll(() => heldWorkers.length).toBeGreaterThan(0);
  await page.context().unroute('**/assets/worker.jpeg-*.js');
  for (const route of heldWorkers) await route.continue();
  await expect(page.locator('#outputSelect option')).toHaveCount(1, { timeout: 60000 });
  releaseTarget();
  await page.waitForURL(/\/dicompare\/#handoff=[0-9a-f-]{36}$/);
});

test('a localizer whose frames lie in different planes shows each frame', async ({ page }) => {
  await page.goto('./');
  const { name, mimeType, buffer } = localizerFile();
  await page.locator('#dicomInput').setInputFiles([{ name, mimeType, buffer }]);
  await expect(status(page)).toHaveText('Series 9: localizer_9 · 3 images', { timeout: 60000 });
  await expect(page.locator('#outputSelect option')).toHaveText(['frame1.nii', 'frame2.nii', 'frame3.nii']);
  await expect(page.locator('#technicalLog')).toContainText('each of its 3 frames is shown as its own slice');
});
