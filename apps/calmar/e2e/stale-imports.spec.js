import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const examples = JSON.parse(await readFile(new URL('../examples.json', import.meta.url)));

// A file named `held-*` waits in the read step (where a DICOM series is converted), one named
// `slow-*` in each read of its bytes and one named `late-*` before it is decoded for the viewer;
// with `holdDrawing` set, a seed waits before it is decoded as the drawing (`drawing`).
// A volume named `decoded-*`, or listed in `holdDecoded`, waits after NiiVue decoded it and
// before it is put into the viewer; with `holdDecodedDrawing` set a drawing does (`decoded-drawing`).
// `resume(name)` lets the import go on, `ended(name)` is how it ended and `release(name)` is both.
async function holdImports(page) {
  await page.goto('/');
  await page.waitForFunction(() => globalThis.app?.nv?.canvas, null, { timeout: 60000 });
  const scan = voxels => page.evaluate(async (count) => {
    const { writeNifti1 } = await import('/js/modules/nifti-writer.js');
    const affine = [2, 0, 0, -8, 0, 2, 0, -8, 0, 0, 2, -8, 0, 0, 0, 1];
    const data = new Float32Array(512);
    data.fill(1, 0, count);
    return [...new Uint8Array(writeNifti1(data, { dims: [8, 8, 8], affine }))];
  }, voxels);
  const image = Buffer.from(await scan(512));
  const smallMask = Buffer.from(await scan(3));
  await page.evaluate(() => {
    globalThis.releaseImport = {};
    globalThis.settled = {};
    const held = name => new Promise((resolve) => {
      globalThis.releaseImport[name] = resolve;
    });
    const readScan = app.readScanInput.bind(app);
    app.readScanInput = async (files) => {
      if (files[0].name.startsWith('held-')) await held(files[0].name);
      return readScan(files);
    };
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function arrayBuffer() {
      if (this.name.startsWith('slow-')) await held(this.name);
      return read.call(this);
    };
    const decodeVolume = app.viewerController.decodeVolume.bind(app.viewerController);
    app.viewerController.decodeVolume = async (file, entry) => {
      if (file.name.startsWith('late-')) await held(file.name);
      return decodeVolume(file, entry);
    };
    const loadSeed = app.maskDrawingController.loadSeedFile.bind(app.maskDrawingController);
    app.maskDrawingController.loadSeedFile = async (...args) => {
      if (globalThis.holdDrawing) await held('drawing');
      return loadSeed(...args);
    };
    globalThis.holdDecoded = [];
    const decode = globalThis.niivue.NVImage.loadFromFile;
    globalThis.niivue.NVImage.loadFromFile = async function loadFromFile(options) {
      const image = await decode.call(this, options);
      const name = options.file.name;
      if (name.startsWith('decoded-') || globalThis.holdDecoded.includes(name)) await held(name);
      return image;
    };
    const decodeDrawing = globalThis.niivue.NVImage.loadFromUrl;
    globalThis.niivue.NVImage.loadFromUrl = async function loadFromUrl(options) {
      const image = await decodeDrawing.call(this, options);
      if (globalThis.holdDecodedDrawing) await held('decoded-drawing');
      return image;
    };
    const importInput = app.importInput.bind(app);
    app.importInput = (kind, files, keep) => {
      const name = files[0].name;
      const result = importInput(kind, files, keep);
      globalThis.settled[name] = result.then(() => 'kept', error => error.name);
      return result;
    };
  });
  const choose = (input, name, buffer = image) => page.locator(`#${input}FileInput`).setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
  const waiting = name => page.waitForFunction(held => globalThis.releaseImport[held], name);
  const hold = async (input, name, buffer) => {
    await choose(input, name, buffer);
    await waiting(name);
  };
  const resume = name => page.evaluate((held) => {
    const go = globalThis.releaseImport[held];
    delete globalThis.releaseImport[held];
    go();
  }, name);
  const ended = name => page.evaluate(held => globalThis.settled[held], name);
  const release = async (name) => {
    await resume(name);
    return ended(name);
  };
  const loaded = () => page.evaluate(() => ({
    structural: app.nativeStructuralFile?.name ?? null,
    shown: app.structuralFile?.name ?? null,
    geometry: app.nativeStructuralInfo !== null,
    standIn: app.structuralFromDiffusion !== null,
    dwi: app.deepIslesDwiFile?.name ?? null,
    seed: app.nativeLesionSeedFile !== null,
    base: app.viewerBaseFile?.name ?? null,
    controllerBase: app.viewerController.currentBaseFile?.name ?? null,
    brainmask: app.brainmaskFile !== null || app.nativeBrainmaskFile !== null,
    autoSeed: app.autoLesionSeedFile !== null,
    overlay: app.viewerController.currentOverlayFile?.name ?? null,
    lesion: app.lesionFile?.name ?? null,
    review: app.maskReviewActive,
    maskOrigin: app.maskOrigin,
    drawn: app.nv.drawBitmap ? app.nv.drawBitmap.reduce((count, value) => count + (value ? 1 : 0), 0) : 0,
    viewer: app.nv.volumes.map(volume => volume.name),
  }));
  const log = () => page.evaluate(() => document.getElementById('technicalConsoleOutput').textContent);
  const logLines = () => page.evaluate(() => [...document.querySelectorAll('#technicalConsoleOutput .nd-console-line')].map(line => line.textContent));
  const viewerIdle = () => page.evaluate(() => app._viewerLoad);
  return { choose, hold, waiting, resume, ended, release, loaded, log, logLines, viewerIdle, image, smallMask };
}

const drawTwoVoxels = page => page.evaluate(() => {
  app.nv.drawBitmap[100] = 1;
  app.nv.drawBitmap[101] = 1;
  app.nv.drawAddUndoBitmap();
  app.nv.refreshDrawing(true);
});

test.describe('an import that finishes late', () => {
  test.beforeEach(() => {
    test.setTimeout(120000);
  });

  test('a structural image is dropped for a newer one and kept beside a lesion mask', async ({ page }) => {
    const { choose, hold, release, loaded, log } = await holdImports(page);
    await hold('structural', 'held-old-T1.nii');
    await choose('structural', 'new-T1.nii');
    await expect.poll(async () => (await loaded()).structural).toBe('new-T1.nii');
    expect(await release('held-old-T1.nii')).toBe('AbortError');
    const state = await loaded();
    expect(state.structural).toBe('new-T1.nii');
    expect(state.viewer).toEqual(['new-T1.nii']);

    // An import in another input leaves the pending one current.
    await hold('structural', 'held-next-T1.nii');
    await choose('lesion', 'lesion.nii');
    await expect.poll(async () => (await loaded()).lesion).toBe('lesion.nii');
    expect(await release('held-next-T1.nii')).toBe('kept');
    expect((await loaded()).structural).toBe('held-next-T1.nii');
    expect(await log()).not.toContain('input failed');
  });

  test('a lesion mask is dropped for a newer one', async ({ page }) => {
    const { choose, hold, release, loaded, log } = await holdImports(page);
    await hold('lesion', 'held-old-lesion.nii');
    await choose('lesion', 'new-lesion.nii');
    await expect.poll(async () => (await loaded()).lesion).toBe('new-lesion.nii');
    expect(await release('held-old-lesion.nii')).toBe('AbortError');
    const state = await loaded();
    expect(state.lesion).toBe('new-lesion.nii');
    expect(state.viewer).toEqual(['new-lesion.nii']);
    expect(await log()).not.toContain('input failed');
  });

  test('structural and lesion imports are dropped once everything was cleared', async ({ page }) => {
    const { hold, release, loaded } = await holdImports(page);
    await hold('structural', 'held-T1.nii');
    await hold('lesion', 'held-lesion.nii');
    await page.evaluate(() => app.clearResults({ full: true }));
    expect(await release('held-T1.nii')).toBe('AbortError');
    expect(await release('held-lesion.nii')).toBe('AbortError');
    expect(await loaded()).toMatchObject({ structural: null, lesion: null, viewer: [] });
  });

  test('structural and lesion imports are dropped once an example replaced the subject', async ({ page }) => {
    test.setTimeout(240000);
    const { hold, release, loaded, log } = await holdImports(page);
    const selector = page.locator('[data-neurodesk-examples]');
    const example = examples.find(item => item.id === 'stroke-lesion-m2001');
    await hold('structural', 'held-T1.nii');
    await hold('lesion', 'held-lesion.nii');
    // The held imports fired `change`, which is how the selector learns of a replacement; this one must not.
    await page.locator('select[data-neurodesk-example]').selectOption(example.id);
    await expect(selector).toHaveAttribute('data-example-state', 'ready', { timeout: 120000 });
    expect(await release('held-T1.nii')).toBe('AbortError');
    expect(await release('held-lesion.nii')).toBe('AbortError');
    await expect(selector).toHaveAttribute('data-example-id', example.id);
    expect(await loaded()).toMatchObject({ structural: example.files[0].name, lesion: null, viewer: [example.files[0].name] });
    expect(await log()).not.toContain('input failed');
  });

  for (const stage of ['held', 'slow']) {
    test(`an uploaded mask (${stage}) is dropped for a newer one`, async ({ page }) => {
      const { choose, hold, release, loaded, log, smallMask } = await holdImports(page);
      await choose('structural', 'T1.nii');
      await expect.poll(async () => (await loaded()).structural).toBe('T1.nii');
      await hold('manualMask', `${stage}-old-mask.nii`);
      await choose('manualMask', 'new-mask.nii', smallMask);
      await expect.poll(log).toContain('Manual lesion mask ready for editing: new-mask.nii');
      expect(await release(`${stage}-old-mask.nii`)).toBe('AbortError');
      expect(await loaded()).toMatchObject({ review: true, maskOrigin: 'uploaded', drawn: 3 });
      expect(await log()).not.toContain(`ready for editing: ${stage}-old-mask.nii`);
      expect(await log()).not.toContain('input failed');
    });
  }

  test('an uploaded mask is dropped once a blank mask, a new structural image or Clear replaced it', async ({ page }) => {
    const { choose, hold, release, loaded, log } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).structural).toBe('T1.nii');

    await hold('manualMask', 'held-before-blank-mask.nii');
    await page.evaluate(() => app.startLesionMaskReview({ blank: true }));
    expect(await release('held-before-blank-mask.nii')).toBe('AbortError');
    expect(await loaded()).toMatchObject({ review: true, maskOrigin: 'blank', drawn: 0 });

    await hold('manualMask', 'slow-before-clear-mask.nii');
    await page.evaluate(() => app.clearResults({ full: false }));
    expect(await release('slow-before-clear-mask.nii')).toBe('AbortError');
    expect(await loaded()).toMatchObject({ review: false, maskOrigin: null, drawn: 0 });

    await hold('manualMask', 'held-before-T1-mask.nii');
    await choose('structural', 'next-T1.nii');
    await expect.poll(async () => (await loaded()).structural).toBe('next-T1.nii');
    expect(await release('held-before-T1-mask.nii')).toBe('AbortError');
    expect(await loaded()).toMatchObject({ structural: 'next-T1.nii', review: false, maskOrigin: null, drawn: 0 });
    expect(await log()).not.toContain('input failed');
    expect(await log()).not.toContain('ready for editing');
  });

  test('a review reading the old structural image leaves the new one its geometry', async ({ page }) => {
    const { choose, waiting, resume, ended, loaded, smallMask } = await holdImports(page);
    await choose('structural', 'slow-old-T1.nii');
    // Structural import now reads bytes once to check for head CT before loading the viewer.
    await waiting('slow-old-T1.nii');
    await resume('slow-old-T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('slow-old-T1.nii');
    await choose('manualMask', 'mask.nii', smallMask);
    await waiting('slow-old-T1.nii');
    await choose('structural', 'new-T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('new-T1.nii');
    await resume('slow-old-T1.nii');
    expect(await ended('mask.nii')).toBe('AbortError');
    expect(await loaded()).toMatchObject({
      structural: 'new-T1.nii',
      shown: 'new-T1.nii',
      geometry: false,
      review: false,
      drawn: 0,
      viewer: ['new-T1.nii'],
    });
  });

  test('a seed that lands after Clear is closed again', async ({ page }) => {
    const { choose, waiting, resume, ended, loaded, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(() => {
      globalThis.holdDrawing = true;
    });
    await choose('manualMask', 'mask.nii', smallMask);
    await waiting('drawing');
    await page.evaluate(() => app.clearResults({ full: false }));
    await resume('drawing');
    expect(await ended('mask.nii')).toBe('AbortError');
    await page.evaluate(() => app._viewerLoad);
    expect(await loaded()).toMatchObject({
      structural: 'T1.nii',
      review: false,
      maskOrigin: null,
      drawn: 0,
      viewer: ['T1.nii'],
    });
  });

  test('an older lesion overlay that lands late does not stay above the newer one', async ({ page }) => {
    const { choose, hold, release, loaded, log } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await hold('lesion', 'late-old-lesion.nii');
    await choose('lesion', 'new-lesion.nii');
    await expect.poll(async () => (await loaded()).lesion).toBe('new-lesion.nii');
    expect(await release('late-old-lesion.nii')).toBe('AbortError');
    await expect.poll(log).toContain('Lesion mask ready: new-lesion.nii');
    expect(await loaded()).toMatchObject({
      lesion: 'new-lesion.nii',
      overlay: 'new-lesion.nii',
      viewer: ['T1.nii', 'new-lesion.nii'],
    });

    await choose('lesion', 'next-lesion.nii');
    await expect.poll(log).toContain('Lesion mask ready: next-lesion.nii');
    expect(await loaded()).toMatchObject({ overlay: 'next-lesion.nii', viewer: ['T1.nii', 'next-lesion.nii'] });
    expect(await log()).not.toContain('input failed');
  });

  test('a structural image that lands after everything was cleared is taken out again', async ({ page }) => {
    const { choose, hold, release, loaded } = await holdImports(page);
    await hold('structural', 'late-T1.nii');
    await page.evaluate(() => app.clearResults({ full: true }));
    expect(await release('late-T1.nii')).toBe('AbortError');
    expect(await loaded()).toMatchObject({ structural: null, shown: null, base: null, viewer: [] });

    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(() => app.clearResults({ full: true }));
    expect(await loaded()).toMatchObject({ structural: null, base: null, viewer: [] });
  });

  test('a seed still being resampled is not kept once Clear replaced its review', async ({ page }) => {
    const { choose, hold, waiting, resume, release, loaded, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await hold('manualMask', 'slow-mask.nii', smallMask);
    await resume('slow-mask.nii');
    await waiting('slow-mask.nii');
    expect(await loaded()).toMatchObject({ review: true, seed: false });
    await page.evaluate(() => app.clearResults({ full: false }));
    expect(await release('slow-mask.nii')).toBe('AbortError');
    await page.evaluate(() => app._viewerLoad);
    expect(await loaded()).toMatchObject({ review: false, maskOrigin: null, seed: false, drawn: 0, viewer: ['T1.nii'] });
  });

  test('a diffusion stand-in leaves a structural image still being read current', async ({ page }) => {
    const { choose, hold, release, loaded, log } = await holdImports(page);
    await choose('deepIslesDwi', 'dwi.nii');
    await choose('deepIslesAdc', 'adc.nii');
    await expect.poll(log).toContain('DeepISLES ADC input ready: adc.nii');
    await hold('structural', 'held-T1.nii');
    await page.evaluate(() => app.ensureStructuralForDiffusion());
    expect(await loaded()).toMatchObject({ structural: 'dwi.nii', standIn: true, base: 'dwi.nii' });
    expect(await release('held-T1.nii')).toBe('kept');
    expect(await loaded()).toMatchObject({
      structural: 'held-T1.nii',
      shown: 'held-T1.nii',
      standIn: false,
      dwi: 'dwi.nii',
      base: 'held-T1.nii',
      viewer: ['held-T1.nii'],
    });
    expect(await log()).not.toContain('input failed');
  });

  test('a failed DICOM conversion is reported once', async ({ page }) => {
    const { choose, log, logLines } = await holdImports(page);
    await choose('structural', 'scan.dcm', Buffer.from('not a DICOM file'));
    await expect.poll(log, { timeout: 60000 }).toContain('Structural input failed');
    await page.waitForTimeout(500);
    const errors = (await logLines()).filter(line => /fail|error/i.test(line));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Structural input failed');
  });

  test('a worker result for a replaced structural image is not published', async ({ page }) => {
    const { choose, loaded, log, image } = await holdImports(page);
    await choose('deepIslesDwi', 'dwi.nii');
    await choose('deepIslesAdc', 'adc.nii');
    await expect.poll(log).toContain('DeepISLES ADC input ready: adc.nii');
    // The worker is replaced by a recorder; its responses are delivered by hand, late.
    await page.evaluate(() => {
      globalThis.sent = [];
      globalThis.terminated = 0;
      const { executor } = app;
      const send = step => async () => {
        executor.running = true;
        executor.currentRunningStep = step;
        globalThis.sent.push(step);
        return true;
      };
      executor.loadVolume = send('load');
      executor.runSynthStrip = send('brainmask');
      executor.runDeepIslesInference = send('deepisles');
      const terminate = executor.terminateWorker.bind(executor);
      executor.terminateWorker = () => {
        globalThis.terminated += 1;
        terminate();
      };
      globalThis.preparation = app.runLesionPreparation().then(() => 'ended', error => error.name);
    });
    await page.waitForFunction(() => globalThis.sent.includes('brainmask'));
    expect(await loaded()).toMatchObject({ structural: 'dwi.nii', standIn: true });
    await page.evaluate(() => app.executor.handleMessage({ type: 'progress', value: 0.3, text: 'Brain extraction' }));
    await expect(page.locator('#cancelButton')).toBeVisible();

    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    expect(await page.evaluate(() => globalThis.terminated)).toBeGreaterThan(0);
    expect(await page.evaluate(() => globalThis.preparation)).toBe('ended');
    const late = (stage, extra = {}) => page.evaluate(async ({ stage, extra, bytes }) => {
      app.executor.handleMessage({ type: 'progress', value: 0.9, text: 'Late progress' });
      app.executor.handleMessage({ type: 'stageData', stage, niftiData: new Uint8Array(bytes).buffer, ...extra });
      app.executor.handleMessage({ type: 'step-complete', step: stage === 'brainmask' ? 'brainmask' : 'inference' });
      await new Promise(resolve => setTimeout(resolve, 200));
      await app._viewerLoad;
    }, { stage, extra, bytes: [...image] });
    await late('brainmask');
    expect(await loaded()).toMatchObject({ structural: 'T1.nii', brainmask: false, viewer: ['T1.nii'] });
    await expect(page.locator('#downloadBrainMaskButton')).toBeDisabled();
    await expect(page.locator('#statusText')).toHaveText('Cancelled');
    await expect(page.locator('#cancelButton')).toBeHidden();
    await expect(page.locator('#progress')).toHaveJSProperty('value', 0);
    expect(await page.evaluate(() => Boolean(app.progress.timer))).toBe(false);
    expect(await log()).toContain('Analysis stopped: the structural image changed.');
    expect(await log()).not.toContain('Brain mask ready');

    // A DeepISLES seed that arrives for the replaced image does not enter review.
    expect(await loaded()).toMatchObject({ dwi: 'dwi.nii' });
    await page.evaluate(() => document.getElementById('runDeepIslesSegmentationButton').click());
    await page.waitForFunction(() => globalThis.sent.includes('deepisles'));
    await choose('structural', 'next-T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('next-T1.nii');
    await late('segmentation', { taskId: 'lnm-deepisles-seed' });
    expect(await loaded()).toMatchObject({
      structural: 'next-T1.nii',
      autoSeed: false,
      review: false,
      maskOrigin: null,
      viewer: ['next-T1.nii'],
    });
    await expect(page.locator('#downloadLesionMaskButton')).toBeDisabled();
    const text = await log();
    expect(text).not.toContain('DeepISLES lesion seed ready');
    expect(text).not.toMatch(/failed/i);
  });

  test('a cancelled structural example that NiiVue was loading is not kept', async ({ page }) => {
    test.setTimeout(240000);
    const { resume, loaded, viewerIdle } = await holdImports(page);
    const selector = page.locator('[data-neurodesk-examples]');
    const example = examples.find(item => item.id === 'stroke-lesion-m2001');
    const { name } = example.files[0];
    await page.evaluate((held) => {
      globalThis.holdDecoded.push(held);
    }, name);
    await page.locator('select[data-neurodesk-example]').selectOption(example.id);
    await page.waitForFunction(held => globalThis.releaseImport[held], name, { timeout: 180000 });
    await selector.getByRole('button', { name: 'Cancel example download' }).click();
    await expect(selector).toHaveAttribute('data-example-state', 'cancelled');
    await resume(name);
    await viewerIdle();
    await expect(selector).toHaveAttribute('data-example-state', 'cancelled');
    expect(await loaded()).toMatchObject({
      structural: null,
      shown: null,
      base: null,
      controllerBase: null,
      viewer: [],
    });
  });

  test('a structural image replaced by a failed import while NiiVue loaded it is taken out', async ({ page }) => {
    const { choose, hold, release, loaded, log, viewerIdle } = await holdImports(page);
    await hold('structural', 'decoded-T1.nii');
    await choose('structural', 'scan.dcm', Buffer.from('not a DICOM file'));
    await expect.poll(log, { timeout: 60000 }).toContain('Structural input failed');
    expect(await release('decoded-T1.nii')).toBe('AbortError');
    await viewerIdle();
    expect(await loaded()).toMatchObject({
      structural: null,
      shown: null,
      base: null,
      controllerBase: null,
      viewer: [],
    });
  });

  test('a replaced review is not logged as a failure', async ({ page }) => {
    const { choose, waiting, resume, loaded, log, viewerIdle } = await holdImports(page);
    await choose('structural', 'slow-T1.nii');
    // Release the initial CT-detection read so the structural scan finishes loading.
    await waiting('slow-T1.nii');
    await resume('slow-T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('slow-T1.nii');
    const replaceReview = async (start) => {
      await page.evaluate(() => {
        app.nativeStructuralInfo = null;
      });
      await start();
      await waiting('slow-T1.nii');
      await page.evaluate(() => app.clearResults({ full: false }));
      await resume('slow-T1.nii');
      await viewerIdle();
      await page.waitForTimeout(200);
    };
    await replaceReview(() => page.locator('#startManualMaskButton').dispatchEvent('click'));
    await page.evaluate(() => {
      app.runLesionSegmentation = async () => {};
      app.runDeepIslesSegmentation = async () => {};
    });
    await replaceReview(() => page.locator('#runLesionSegmentationButton').dispatchEvent('click'));
    await replaceReview(() => page.locator('#runDeepIslesSegmentationButton').dispatchEvent('click'));
    expect(await loaded()).toMatchObject({ structural: 'slow-T1.nii', review: false, viewer: ['slow-T1.nii'] });
    expect(await log()).not.toMatch(/failed/i);

    // A real error is still reported.
    await page.evaluate(() => {
      app.startLesionMaskReview = async () => {
        throw new Error('no drawing surface');
      };
    });
    await page.locator('#startManualMaskButton').dispatchEvent('click');
    await expect.poll(log).toContain('Manual mask failed: no drawing surface');
  });

  test('a viewer load that never settles does not block the loads after a clear', async ({ page }) => {
    const { choose, hold, release, loaded, log, viewerIdle } = await holdImports(page);
    await hold('structural', 'decoded-stuck-T1.nii');
    await page.evaluate(() => app.clearResults({ full: true }));
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base, { timeout: 15000 }).toBe('T1.nii');
    await choose('lesion', 'lesion.nii');
    await expect.poll(log, { timeout: 15000 }).toContain('Lesion mask ready: lesion.nii');
    expect(await loaded()).toMatchObject({ viewer: ['T1.nii', 'lesion.nii'] });

    // The abandoned load lands beside the newer image and is taken out again.
    expect(await release('decoded-stuck-T1.nii')).toBe('AbortError');
    await viewerIdle();
    await viewerIdle();
    const state = await loaded();
    expect(state).toMatchObject({ structural: 'T1.nii', shown: 'T1.nii', base: 'T1.nii', controllerBase: 'T1.nii', lesion: 'lesion.nii' });
    expect(state.viewer[0]).toBe('T1.nii');
    expect(state.viewer).not.toContain('decoded-stuck-T1.nii');

    // So does a load a new structural image replaced.
    await hold('structural', 'decoded-stuck-next-T1.nii');
    await choose('structural', 'last-T1.nii');
    await expect.poll(async () => (await loaded()).base, { timeout: 15000 }).toBe('last-T1.nii');
    expect(await release('decoded-stuck-next-T1.nii')).toBe('AbortError');
    await viewerIdle();
    await viewerIdle();
    expect(await loaded()).toMatchObject({ structural: 'last-T1.nii', base: 'last-T1.nii', controllerBase: 'last-T1.nii', viewer: ['last-T1.nii'] });
    expect(await log()).not.toContain('input failed');
  });


  test('an abandoned structural image that lands during a review keeps the edits drawn since', async ({ page }) => {
    const { choose, hold, release, loaded, log, viewerIdle, smallMask } = await holdImports(page);
    await hold('structural', 'decoded-old-T1.nii');
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await choose('manualMask', 'mask.nii', smallMask);
    await expect.poll(log).toContain('Manual lesion mask ready for editing: mask.nii');
    expect(await loaded()).toMatchObject({ review: true, drawn: 3 });
    await drawTwoVoxels(page);

    expect(await release('decoded-old-T1.nii')).toBe('AbortError');
    await viewerIdle();
    await viewerIdle();
    await page.waitForTimeout(200);
    await viewerIdle();
    expect(await loaded()).toMatchObject({
      structural: 'T1.nii',
      base: 'T1.nii',
      controllerBase: 'T1.nii',
      review: true,
      seed: true,
      drawn: 5,
      viewer: ['T1.nii'],
    });
    await page.locator('#maskUndoButton').dispatchEvent('click');
    expect(await loaded()).toMatchObject({ review: true, drawn: 3 });
    expect(await log()).not.toMatch(/failed|started again/i);
  });

  test('an abandoned seed that lands during a newer review keeps the edits drawn since', async ({ page }) => {
    const { choose, waiting, resume, ended, loaded, log, viewerIdle, image, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(() => {
      globalThis.holdDecodedDrawing = true;
    });
    await choose('manualMask', 'old-mask.nii', image);
    await waiting('decoded-drawing');
    await page.evaluate(() => {
      globalThis.holdDecodedDrawing = false;
    });
    await choose('structural', 'next-T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('next-T1.nii');
    await choose('manualMask', 'mask.nii', smallMask);
    await expect.poll(log).toContain('Manual lesion mask ready for editing: mask.nii');
    await drawTwoVoxels(page);
    expect(await loaded()).toMatchObject({ review: true, drawn: 5 });

    await resume('decoded-drawing');
    expect(await ended('old-mask.nii')).toBe('AbortError');
    await viewerIdle();
    await page.waitForTimeout(200);
    await viewerIdle();
    expect(await loaded()).toMatchObject({
      structural: 'next-T1.nii',
      base: 'next-T1.nii',
      review: true,
      drawn: 5,
      viewer: ['next-T1.nii'],
    });
    await page.locator('#maskUndoButton').dispatchEvent('click');
    expect(await loaded()).toMatchObject({ review: true, drawn: 3 });
    expect(await log()).not.toMatch(/failed|started again/i);
  });

  test('a brain mask overlay that lands after Clear results is taken out again', async ({ page }) => {
    const { choose, waiting, resume, loaded, log, viewerIdle, image } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(() => {
      globalThis.sent = [];
      const { executor } = app;
      const send = step => async () => {
        executor.running = true;
        executor.currentRunningStep = step;
        globalThis.sent.push(step);
        return true;
      };
      executor.loadVolume = send('load');
      executor.runSynthStrip = send('brainmask');
      globalThis.holdDecoded.push('brainmask.nii');
      globalThis.extraction = app.runBrainExtraction().then(() => 'ended', error => error.name);
    });
    await page.waitForFunction(() => globalThis.sent.includes('brainmask'));
    await page.evaluate((bytes) => {
      app.executor.handleMessage({ type: 'stageData', stage: 'brainmask', niftiData: new Uint8Array(bytes).buffer });
      app.executor.handleMessage({ type: 'step-complete', step: 'brainmask' });
    }, [...image]);
    await waiting('brainmask.nii');
    expect(await loaded()).toMatchObject({ brainmask: true });

    await page.evaluate(() => app.clearResults({ full: false }));
    await resume('brainmask.nii');
    await page.waitForTimeout(200);
    await viewerIdle();
    await viewerIdle();
    expect(await loaded()).toMatchObject({
      structural: 'T1.nii',
      base: 'T1.nii',
      controllerBase: 'T1.nii',
      brainmask: false,
      viewer: ['T1.nii'],
    });
    await expect(page.locator('#layerToggleBrainMask')).not.toBeChecked();
    expect(await log()).not.toMatch(/failed|error/i);
  });
  // The hold is keyed by file name, so a second load of one file waits under the same key.
  const drain = async (page, name) => {
    for (let round = 0; round < 10; round += 1) {
      await page.evaluate((held) => {
        const go = globalThis.releaseImport[held];
        delete globalThis.releaseImport[held];
        go?.();
      }, name);
      await page.waitForTimeout(150);
    }
  };

  const brainMaskFromWorker = async (page, bytes) => {
    await page.evaluate(() => {
      globalThis.sent = [];
      const { executor } = app;
      const send = step => async () => {
        executor.running = true;
        executor.currentRunningStep = step;
        globalThis.sent.push(step);
        return true;
      };
      executor.loadVolume = send('load');
      executor.runSynthStrip = send('brainmask');
      globalThis.extraction = app.runBrainExtraction().then(() => 'ended', error => error.name);
    });
    await page.waitForFunction(() => globalThis.sent.includes('brainmask'));
    await page.evaluate((data) => {
      app.executor.handleMessage({ type: 'stageData', stage: 'brainmask', niftiData: new Uint8Array(data).buffer });
      app.executor.handleMessage({ type: 'step-complete', step: 'brainmask' });
      app.executor.running = false;
    }, [...bytes]);
    await expect.poll(() => page.evaluate(() => app.nv.volumes.map(volume => volume.name))).toEqual(['T1.nii', 'brainmask.nii']);
  };

  const toggleLayer = (page, id, checked) => page.evaluate(({ id, checked }) => {
    const toggle = document.getElementById(id);
    toggle.checked = checked;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
  }, { id, checked });

  test('a registration QC stack that lands late leaves an open review on another grid its base', async ({ page }) => {
    const { choose, hold, waiting, resume, release, loaded, log, viewerIdle, image } = await holdImports(page);
    const onOtherGrid = voxels => page.evaluate(async (count) => {
      const { writeNifti1 } = await import('/js/modules/nifti-writer.js');
      const affine = [0, 2, 0, -8, 0, 0, 2, -8, 2, 0, 0, -8, 0, 0, 0, 1];
      const data = new Float32Array(12 * 14 * 16);
      data.fill(1, 0, count);
      return [...new Uint8Array(writeNifti1(data, { dims: [12, 14, 16], affine }))];
    }, voxels);
    const otherImage = Buffer.from(await onOtherGrid(2688));
    const otherMask = Buffer.from(await onOtherGrid(3));

    await choose('structural', 'A.nii');
    await expect.poll(async () => (await loaded()).base).toBe('A.nii');
    await page.evaluate((bytes) => {
      const scan = name => new File([new Uint8Array(bytes)], name);
      app.registrationTemplateFile = scan('decoded-template.nii');
      app.registeredT1MniFile = scan('registered.nii');
      app.hasRegistrationDisplacement = true;
      globalThis.qc = app.showRegistrationQc('mni').then(() => 'shown', error => error.name);
    }, [...image]);
    await waiting('decoded-template.nii');
    await hold('structural', 'decoded-B.nii');
    await choose('structural', 'C.nii', otherImage);
    await expect.poll(async () => (await loaded()).base).toBe('C.nii');
    await choose('manualMask', 'mask.nii', otherMask);
    await expect.poll(log).toContain('Manual lesion mask ready for editing: mask.nii');
    await drawTwoVoxels(page);
    expect(await loaded()).toMatchObject({ review: true, drawn: 5 });

    await resume('decoded-template.nii');
    expect(await page.evaluate(() => globalThis.qc)).toBe('AbortError');
    await viewerIdle();
    expect(await release('decoded-B.nii')).toBe('AbortError');
    await viewerIdle();
    await page.waitForTimeout(300);
    await viewerIdle();
    expect(await loaded()).toMatchObject({
      structural: 'C.nii',
      base: 'C.nii',
      controllerBase: 'C.nii',
      review: true,
      drawn: 5,
      viewer: ['C.nii'],
    });
    const grid = await page.evaluate(() => ({
      base: app.nv.back.dims.slice(1, 4).reduce((voxels, size) => voxels * size, 1),
      drawing: app.nv.drawBitmap.length,
      exported: app.exportActiveNativeDrawingFile('edited.nii')?.size > 0,
    }));
    expect(grid).toEqual({ base: 2688, drawing: 2688, exported: true });
    expect(await log()).not.toMatch(/failed/i);
  });

  test('a review brain mask overlay that lands after Clear results is taken out again', async ({ page }) => {
    const { choose, waiting, resume, loaded, log, viewerIdle, image } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await brainMaskFromWorker(page, image);
    await page.evaluate(() => {
      const restrict = app.maskDrawingController.loadBrainMaskFile.bind(app.maskDrawingController);
      app.maskDrawingController.loadBrainMaskFile = async (...args) => {
        await new Promise((resolve) => {
          globalThis.releaseImport.wand = resolve;
        });
        return restrict(...args);
      };
    });
    await page.locator('#startManualMaskButton').dispatchEvent('click');
    await waiting('wand');
    await page.evaluate(() => {
      globalThis.holdDecoded.push('brainmask.nii');
    });
    await toggleLayer(page, 'layerToggleBrainMask', true);
    await resume('wand');
    await waiting('brainmask.nii');
    await page.waitForTimeout(300);

    await page.evaluate(() => app.clearResults({ full: false }));
    await drain(page, 'brainmask.nii');
    await viewerIdle();
    await viewerIdle();
    expect(await loaded()).toMatchObject({
      structural: 'T1.nii',
      base: 'T1.nii',
      brainmask: false,
      review: false,
      viewer: ['T1.nii'],
    });
    expect(await log()).not.toMatch(/failed|render warning/i);
  });

  const layers = [
    { id: 'layerToggleBrainMask', name: 'layer-brainmask.nii', field: 'brainmaskFile' },
    { id: 'layerToggleLesionMask', name: 'layer-lesion.nii', field: 'lesionFile' },
    { id: 'layerToggleThresholdMap', name: 'layer-threshold.nii', field: 'patientThresholdedMaskFile' },
    { id: 'layerToggleAtlasQc', name: 'layer-atlas.nii', field: 'patientAtlasFile' },
  ];

  const layerResult = (page, layer, bytes) => page.evaluate(({ layer, bytes }) => {
    const file = new File([new Uint8Array(bytes)], layer.name);
    app.tagFileSpace(file, { space: app.structuralSpace(), role: 'overlay', sourceStage: 'test' });
    app[layer.field] = file;
    app.refreshViewerLayerControls();
    globalThis.holdDecoded.push(layer.name);
  }, { layer, bytes: [...bytes] });

  for (const layer of layers) {
    test(`a layer toggled on, off and on while it loads has one overlay: ${layer.name}`, async ({ page }) => {
      const { choose, waiting, loaded, viewerIdle, image } = await holdImports(page);
      await choose('structural', 'T1.nii');
      await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
      await layerResult(page, layer, image);
      await toggleLayer(page, layer.id, true);
      await waiting(layer.name);
      await toggleLayer(page, layer.id, false);
      await toggleLayer(page, layer.id, true);
      await drain(page, layer.name);
      await viewerIdle();
      expect((await loaded()).viewer).toEqual(['T1.nii', layer.name]);

      await toggleLayer(page, layer.id, false);
      const shown = await page.evaluate(() => app.nv.volumes.slice(1).filter(volume => volume.opacity > 0).map(volume => volume.name));
      expect(shown).toEqual([]);
      await expect(page.locator(`#${layer.id}`)).not.toBeChecked();
    });
  }

  test('a layer overlay that lands after Clear results is taken out again', async ({ page }) => {
    const { choose, waiting, loaded, log, viewerIdle, image } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await layerResult(page, layers[2], image);
    await toggleLayer(page, layers[2].id, true);
    await waiting(layers[2].name);
    await page.evaluate(() => app.clearResults({ full: false }));
    await drain(page, layers[2].name);
    await viewerIdle();
    await viewerIdle();
    expect(await loaded()).toMatchObject({ base: 'T1.nii', viewer: ['T1.nii'] });
    await expect(page.locator(`#${layers[2].id}`)).not.toBeChecked();
    expect(await log()).not.toMatch(/failed/i);
  });

  test('a prealign brain mask and a confirmed lesion that land after Clear results are taken out again', async ({ page }) => {
    test.setTimeout(300000);
    const { choose, waiting, loaded, log, viewerIdle, image } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await brainMaskFromWorker(page, image);
    await page.evaluate(() => {
      globalThis.holdDecoded.push('lnm-prealign-brainmask.nii');
      globalThis.prealign = app.prealignToMni160().then(() => 'ended', error => error.name);
    });
    await page.waitForFunction(() => globalThis.releaseImport['lnm-prealign-brainmask.nii'], null, { timeout: 240000 });
    await page.evaluate(() => app.clearResults({ full: false }));
    await drain(page, 'lnm-prealign-brainmask.nii');
    expect(await page.evaluate(() => globalThis.prealign)).toBe('AbortError');
    await viewerIdle();
    await viewerIdle();
    expect(await loaded()).toMatchObject({ brainmask: false, viewer: ['lnm-prealign-t1.nii'] });
    expect(await log()).not.toMatch(/failed|re-render warning/i);

    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await brainMaskFromWorker(page, image);
    await page.locator('#startManualMaskButton').dispatchEvent('click');
    await expect.poll(log).toContain('Review/edit the lesion mask');
    await drawTwoVoxels(page);
    await page.evaluate(() => {
      globalThis.holdDecoded = ['lnm-lesion-edited-native.nii'];
      globalThis.confirmed = app.confirmLesionDrawing().then(() => 'ended', error => error.name);
    });
    await waiting('lnm-lesion-edited-native.nii');
    await page.evaluate(() => app.clearResults({ full: false }));
    await drain(page, 'lnm-lesion-edited-native.nii');
    expect(await page.evaluate(() => globalThis.confirmed)).toBe('AbortError');
    await viewerIdle();
    await viewerIdle();
    const state = await loaded();
    expect(state).toMatchObject({ review: false, drawn: 0 });
    expect(state.viewer).toHaveLength(1);
    expect(state.viewer).not.toContain('lnm-lesion-edited-native.nii');
    expect(await log()).not.toMatch(/failed/i);
  });
  test('a threshold preview that lands after a newer one leaves one tracked overlay', async ({ page }) => {
    const { choose, waiting, loaded, viewerIdle, image } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    const preview = name => page.evaluate(({ name, bytes }) => {
      const file = new File([new Uint8Array(bytes)], name);
      app.tagFileSpace(file, { space: app.structuralSpace(), role: 'threshold', sourceStage: 'test' });
      app.thresholdedMaskFile = file;
      app.scheduleThresholdPreviewOverlay();
    }, { name, bytes: [...image] });
    const previewIdle = async () => {
      await page.waitForTimeout(200);
      await page.evaluate(() => app._thresholdPreviewRenderPromise);
      await viewerIdle();
    };
    const shown = () => page.evaluate(() => app.nv.volumes.slice(1).filter(volume => volume.opacity > 0).map(volume => volume.name));
    await page.evaluate(() => {
      globalThis.holdDecoded.push('preview-A.nii');
    });
    await preview('preview-A.nii');
    await waiting('preview-A.nii');
    await preview('preview-B.nii');
    await toggleLayer(page, 'layerToggleThresholdMap', false);
    await toggleLayer(page, 'layerToggleThresholdMap', true);
    await page.waitForTimeout(300);
    await drain(page, 'preview-A.nii');
    await previewIdle();
    expect((await loaded()).viewer).toEqual(['T1.nii', 'preview-B.nii']);

    await preview('preview-C.nii');
    await previewIdle();
    expect((await loaded()).viewer).toEqual(['T1.nii', 'preview-C.nii']);
    await toggleLayer(page, 'layerToggleThresholdMap', false);
    expect(await shown()).toEqual([]);
    await expect(page.locator('#layerToggleThresholdMap')).not.toBeChecked();
  });

  test('a registration QC stack that never lands does not block a review after Start over', async ({ page }) => {
    const { choose, waiting, resume, loaded, log, viewerIdle, image, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate((bytes) => {
      const scan = name => new File([new Uint8Array(bytes)], name);
      app.registrationTemplateFile = scan('decoded-template.nii');
      app.registeredT1MniFile = scan('registered.nii');
      app.hasRegistrationDisplacement = true;
      globalThis.qc = app.showRegistrationQc('mni').then(() => 'shown', error => error.name);
    }, [...image]);
    await waiting('decoded-template.nii');

    await page.locator('#clearResultsButton').dispatchEvent('click');
    await expect.poll(async () => (await loaded()).viewer, { timeout: 15000 }).toEqual(['T1.nii']);
    await page.locator('#startManualMaskButton').dispatchEvent('click');
    await expect.poll(log, { timeout: 15000 }).toContain('Review/edit the lesion mask');
    expect(await loaded()).toMatchObject({ review: true, base: 'T1.nii', maskOrigin: 'blank', viewer: ['T1.nii'] });
    expect(await page.evaluate(() => app.nv.drawBitmap?.length)).toBe(512);

    await page.locator('#clearResultsButton').dispatchEvent('click');
    await choose('manualMask', 'mask.nii', smallMask);
    await expect.poll(log, { timeout: 15000 }).toContain('Manual lesion mask ready for editing: mask.nii');
    await drawTwoVoxels(page);
    expect(await loaded()).toMatchObject({ review: true, base: 'T1.nii', drawn: 5, viewer: ['T1.nii'] });
    expect(await page.evaluate(() => Boolean(globalThis.releaseImport['decoded-template.nii']))).toBe(true);

    // When the stale stack does land, the review keeps its base and its edits.
    await resume('decoded-template.nii');
    expect(await page.evaluate(() => globalThis.qc)).toBe('AbortError');
    await viewerIdle();
    await page.waitForTimeout(300);
    await viewerIdle();
    expect(await loaded()).toMatchObject({
      structural: 'T1.nii',
      base: 'T1.nii',
      controllerBase: 'T1.nii',
      review: true,
      drawn: 5,
      viewer: ['T1.nii'],
    });
    expect(await log()).not.toMatch(/failed/i);
  });
  test('a structural image still loading when the results are cleared is kept', async ({ page }) => {
    const { choose, ended, loaded, log, viewerIdle } = await holdImports(page);
    await page.evaluate(() => {
      const decode = app.viewerController.decodeVolume;
      let first = true;
      app.viewerController.decodeVolume = async (file, entry) => {
        if (first) {
          first = false;
          await new Promise((resolve) => {
            globalThis.releaseImport.first = resolve;
          });
        }
        return decode(file, entry);
      };
    });
    await choose('structural', 'T1.nii');
    await page.waitForFunction(() => globalThis.releaseImport.first);
    await page.locator('#clearResultsButton').dispatchEvent('click');
    await expect.poll(async () => (await loaded()).viewer).toEqual(['T1.nii']);
    await page.evaluate(() => globalThis.releaseImport.first());
    expect(await ended('T1.nii')).toBe('kept');
    await viewerIdle();
    await viewerIdle();
    expect(await loaded()).toMatchObject({
      structural: 'T1.nii',
      shown: 'T1.nii',
      base: 'T1.nii',
      controllerBase: 'T1.nii',
      viewer: ['T1.nii'],
    });
    expect(await log()).toContain('Structural image ready: T1.nii');
    expect(await log()).not.toMatch(/failed/i);
  });
  const otherGrid = page => page.evaluate(async () => {
    const { writeNifti1 } = await import('/js/modules/nifti-writer.js');
    const affine = [0, 2, 0, -8, 0, 0, 2, -8, 2, 0, 0, -8, 0, 0, 0, 1];
    return [...new Uint8Array(writeNifti1(new Float32Array(2688).fill(1), { dims: [12, 14, 16], affine }))];
  });

  for (const blank of [true, false]) {
    test(`a stale QC stack on another grid never reaches a ${blank ? 'blank' : 'seeded'} review's drawing`, async ({ page }) => {
      const { choose, waiting, resume, loaded, log, viewerIdle, image, smallMask } = await holdImports(page);
      await choose('structural', 'T1.nii');
      await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
      await page.evaluate(({ template, registered }) => {
        app.registrationTemplateFile = new File([new Uint8Array(template)], 'decoded-template.nii');
        app.registeredT1MniFile = new File([new Uint8Array(registered)], 'registered.nii');
        app.hasRegistrationDisplacement = true;
        globalThis.holdDecoded.push('registered.nii');
        globalThis.qc = app.showRegistrationQc('mni').then(() => 'shown', error => error.name);
      }, { template: await otherGrid(page), registered: [...image] });
      await waiting('decoded-template.nii');
      await page.locator('#clearResultsButton').dispatchEvent('click');
      await expect.poll(async () => (await loaded()).viewer).toEqual(['T1.nii']);
      await page.evaluate(() => {
        globalThis.holdDecoded.push('T1.nii');
      });
      if (blank) await page.locator('#startManualMaskButton').dispatchEvent('click');
      else await choose('manualMask', 'mask.nii', smallMask);
      await waiting('T1.nii');
      await resume('decoded-template.nii');
      await waiting('registered.nii');
      await page.evaluate(() => {
        globalThis.holdDecoded = [];
      });
      await resume('T1.nii');
      await expect.poll(log, { timeout: 15000 }).toContain(blank ? 'Review/edit the lesion mask' : 'Manual lesion mask ready for editing: mask.nii');
      await resume('registered.nii');
      expect(await page.evaluate(() => globalThis.qc)).toBe('AbortError');
      await viewerIdle();
      await page.waitForTimeout(300);
      await viewerIdle();
      const grid = await page.evaluate(() => {
        let exported;
        try {
          exported = app.exportActiveNativeDrawingFile('edited.nii')?.size > 0;
        } catch (error) {
          exported = error.message;
        }
        return { drawing: app.nv.drawBitmap?.length, base: app.nv.volumes[0]?.hdr.dims.slice(1, 4), exported };
      });
      expect(grid).toEqual({ drawing: 512, base: [8, 8, 8], exported: true });
      expect(await loaded()).toMatchObject({ review: true, base: 'T1.nii', drawn: blank ? 0 : 3, viewer: ['T1.nii'] });
      expect(await log()).not.toMatch(/failed/i);
    });
  }

  for (const cleared of [false, true]) {
    test(`a structural image replaced twice does not return after ${cleared ? 'a full clear' : 'the newest image'}`, async ({ page }) => {
      const { choose, hold, release, loaded, viewerIdle } = await holdImports(page);
      await hold('structural', 'decoded-old.nii');
      await choose('structural', 'A.nii');
      await expect.poll(async () => (await loaded()).base).toBe('A.nii');
      await page.evaluate(() => {
        globalThis.holdDecoded.push('A.nii');
      });
      expect(await release('decoded-old.nii')).toBe('AbortError');
      await page.waitForTimeout(300);
      if (cleared) {
        await page.evaluate(() => app.clearResults({ full: true }));
      } else {
        await choose('structural', 'B.nii', Buffer.from(await otherGrid(page)));
        await expect.poll(async () => (await loaded()).base).toBe('B.nii');
      }
      await page.evaluate(() => {
        globalThis.holdDecoded = [];
      });
      await drain(page, 'A.nii');
      await viewerIdle();
      await viewerIdle();
      expect(await loaded()).toMatchObject(cleared
        ? { structural: null, base: null, controllerBase: null, viewer: [] }
        : { structural: 'B.nii', base: 'B.nii', controllerBase: 'B.nii', viewer: ['B.nii'] });
    });
  }

  test('Start over shows a lesion mask loaded on its own as its layer was left', async ({ page }) => {
    const { choose, loaded, viewerIdle, smallMask } = await holdImports(page);
    await choose('lesion', 'input.nii', smallMask);
    await expect.poll(async () => (await loaded()).base).toBe('input.nii');
    const lesionLayer = () => page.evaluate(() => ({
      opacity: app.nv.volumes[0].opacity,
      checked: document.getElementById('layerToggleLesionMask').checked,
      flag: app.viewerLayerVisibility.lesion,
      stage: app.viewerController.isStageVisible('lesion'),
    }));
    await page.locator('#clearResultsButton').dispatchEvent('click');
    await viewerIdle();
    expect(await loaded()).toMatchObject({ lesion: 'input.nii', base: 'input.nii', viewer: ['input.nii'] });
    expect(await lesionLayer()).toMatchObject({ opacity: 1, checked: true, stage: true });

    await toggleLayer(page, 'layerToggleLesionMask', false);
    expect(await lesionLayer()).toMatchObject({ opacity: 0, checked: false, flag: false, stage: false });
    await page.locator('#clearResultsButton').dispatchEvent('click');
    await viewerIdle();
    expect(await loaded()).toMatchObject({ lesion: 'input.nii', base: 'input.nii', viewer: ['input.nii'] });
    expect(await lesionLayer()).toMatchObject({ opacity: 0, checked: false, flag: false, stage: false });
  });
  test('a review whose image is not the viewer base ends without a drawing and can be started again', async ({ page }) => {
    const { choose, hold, waiting, resume, loaded, log, viewerIdle, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await hold('manualMask', 'slow-mask.nii', smallMask);
    await resume('slow-mask.nii');
    await waiting('slow-mask.nii');
    expect(await loaded()).toMatchObject({ review: true, base: 'T1.nii' });

    // The app refuses to replace a review's base, so another image is put under
    // the review past the app, while its seed is still being resampled.
    const other = await otherGrid(page);
    await page.evaluate(bytes => app.viewerController.loadBaseVolume(new File([new Uint8Array(bytes)], 'other.nii'), { stage: 'structural' }), other);
    expect(await loaded()).toMatchObject({ base: 'T1.nii', controllerBase: 'other.nii', viewer: ['other.nii'] });
    await resume('slow-mask.nii');
    await expect.poll(log).toContain('The viewer does not show the image under review.');
    await viewerIdle();
    expect(await loaded()).toMatchObject({ review: false, drawn: 0 });
    expect(await page.evaluate(() => app.nv.drawBitmap)).toBeNull();

    await page.locator('#startManualMaskButton').dispatchEvent('click');
    await expect.poll(log).toContain('Review/edit the lesion mask');
    expect(await loaded()).toMatchObject({ review: true, base: 'T1.nii', viewer: ['T1.nii'] });
    expect(await page.evaluate(() => app.nv.drawBitmap.length)).toBe(512);
  });
  test('a replaced structural image whose decode fails leaves the newer one its file', async ({ page }) => {
    const { choose, hold, waiting, resume, ended, loaded, log, viewerIdle } = await holdImports(page);
    await page.evaluate(() => {
      const decode = globalThis.niivue.NVImage.loadFromFile;
      globalThis.niivue.NVImage.loadFromFile = async function loadFromFile(options) {
        const image = await decode.call(this, options);
        if (options.file.name === 'decoded-A.nii') throw new Error('the old decoder failed');
        return image;
      };
      globalThis.holdDecoded.push('B.nii');
    });
    await hold('structural', 'decoded-A.nii');
    await hold('structural', 'B.nii');
    await resume('decoded-A.nii');
    expect(await ended('decoded-A.nii')).toBe('AbortError');
    await resume('B.nii');
    expect(await ended('B.nii')).toBe('kept');
    await viewerIdle();
    expect(await loaded()).toMatchObject({ structural: 'B.nii', base: 'B.nii', controllerBase: 'B.nii', viewer: ['B.nii'] });
    const text = await log();
    expect(text).toContain('Structural image ready: B.nii');
    expect(text).not.toMatch(/Error loading|failed/i);
  });

  test('a layer handler of a replaced subject does not switch off the newer subject\'s layer', async ({ page }) => {
    const { choose, waiting, resume, loaded, log, viewerIdle, smallMask } = await holdImports(page);
    const brainMask = name => page.evaluate(({ bytes, name }) => {
      const file = new File([new Uint8Array(bytes)], name);
      app.tagFileSpace(file, { space: app.structuralSpace(), role: 'brain-mask', sourceStage: 'test' });
      app.nativeBrainmaskFile = file;
      app.refreshViewerLayerControls();
    }, { bytes: [...smallMask], name });
    const reviews = async () => (await log()).split('Review/edit the lesion mask, then confirm it to continue analysis.').length - 1;
    await choose('structural', 'A.nii');
    await expect.poll(async () => (await loaded()).base).toBe('A.nii');
    await brainMask('decoded-A-brain.nii');
    await page.locator('#startManualMaskButton').dispatchEvent('click');
    await expect.poll(reviews).toBe(1);
    await toggleLayer(page, 'layerToggleBrainMask', true);
    await waiting('decoded-A-brain.nii');

    await choose('structural', 'B.nii');
    await expect.poll(async () => (await loaded()).base).toBe('B.nii');
    await brainMask('B-brain.nii');
    await page.locator('#startManualMaskButton').dispatchEvent('click');
    await expect.poll(reviews).toBe(2);
    await toggleLayer(page, 'layerToggleBrainMask', true);
    await expect.poll(async () => (await loaded()).viewer).toEqual(['B.nii', 'B-brain.nii']);
    await expect(page.locator('#layerToggleBrainMask')).toBeChecked();

    await resume('decoded-A-brain.nii');
    await page.waitForTimeout(300);
    await viewerIdle();
    expect(await loaded()).toMatchObject({ base: 'B.nii', review: true, viewer: ['B.nii', 'B-brain.nii'] });
    const layer = await page.evaluate(() => ({
      checked: document.getElementById('layerToggleBrainMask').checked,
      flag: app.viewerLayerVisibility.brainmask,
      stage: app.viewerController.isStageVisible('brainmask'),
      opacity: app.nv.volumes[1].opacity,
    }));
    expect(layer).toEqual({ checked: true, flag: true, stage: true, opacity: 0.4 });
    expect(await log()).not.toMatch(/Could not show|failed/i);
  });

  test('an open mask review keeps its image as the base against registration QC', async ({ page }) => {
    const { choose, loaded, log, viewerIdle, image } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(({ template, registered }) => {
      app.registrationTemplateFile = new File([new Uint8Array(template)], 'template.nii');
      app.registeredT1MniFile = new File([new Uint8Array(registered)], 'registered.nii');
      app.hasRegistrationDisplacement = true;
      app.lesionFile = new File([new Uint8Array(registered)], 'lesion.nii');
      app.tagFileSpace(app.lesionFile, { space: app.structuralSpace(), role: 'lesion', sourceStage: 'test' });
      app.refreshViewerLayerControls();
    }, { template: await otherGrid(page), registered: [...image] });
    const qcControls = ['#checkAtlasAlignmentButton', '#showSubjectAtlasButton', '#registrationQcMode', '#registrationBlendValue'];
    for (const control of qcControls) await expect(page.locator(control)).toBeEnabled();

    await page.locator('#startManualMaskButton').dispatchEvent('click');
    await expect.poll(log).toContain('Review/edit the lesion mask');
    await drawTwoVoxels(page);
    for (const control of qcControls) await expect(page.locator(control)).toBeDisabled();

    // The viewer refuses the stack even when something asks for it past the disabled controls.
    const refusals = await page.evaluate(async () => {
      const outcome = load => load.then(() => 'loaded', error => error.message);
      return [
        await outcome(app.showRegistrationQc('mni')),
        await outcome(app.showScanConfirmation()),
        await outcome(app.loadViewerBaseVolume(app.registrationTemplateFile, { stage: 'structural' })),
        await outcome(app.prealignToMni160()),
      ];
    });
    expect(refusals).toEqual(Array(4).fill('Confirm the lesion mask or start over before changing the view.'));
    await viewerIdle();
    expect(await loaded()).toMatchObject({ review: true, base: 'T1.nii', controllerBase: 'T1.nii', drawn: 2, viewer: ['T1.nii'] });
    const grid = await page.evaluate(() => ({
      drawing: app.nv.drawBitmap.length,
      base: app.nv.volumes[0].hdr.dims.slice(1, 4),
      exported: app.exportActiveNativeDrawingFile('edited.nii')?.size > 0,
    }));
    expect(grid).toEqual({ drawing: 512, base: [8, 8, 8], exported: true });
    await page.locator('#maskUndoButton').dispatchEvent('click');
    expect(await loaded()).toMatchObject({ review: true, drawn: 0 });
  });
  test('a threshold projection of a replaced subject that fails leaves the newer subject its map', async ({ page }) => {
    const { choose, loaded, log, viewerIdle, image } = await holdImports(page);
    await choose('structural', 'A.nii');
    await expect.poll(async () => (await loaded()).base).toBe('A.nii');
    await page.evaluate((bytes) => {
      const threshold = new File([new Uint8Array(bytes)], 'old-threshold.nii');
      app.tagFileSpace(threshold, { space: 'mni160', role: 'threshold-map' });
      app.tagFileSpace(app.structuralFile, { space: 'mni160', role: 'structural' });
      app.networkMapFile = threshold;
      app.thresholdedMaskFile = threshold;
      app.networkMapAffine = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      app.hasRegistrationDisplacement = true;
      threshold.arrayBuffer = () => new Promise((resolve, reject) => {
        globalThis.failOldThreshold = reject;
      });
      globalThis.oldThresholdRender = app.renderThresholdPreviewOverlay();
    }, [...image]);
    await page.waitForFunction(() => globalThis.failOldThreshold);

    await choose('structural', 'B.nii');
    await expect.poll(async () => (await loaded()).base).toBe('B.nii');
    await page.evaluate(async (bytes) => {
      const file = new File([new Uint8Array(bytes)], 'B-threshold.nii');
      app.tagFileSpace(file, { space: app.structuralSpace(), role: 'threshold-map' });
      app.patientThresholdedMaskFile = file;
      app.thresholdedMaskFile = file;
      await app.loadViewerOverlay(file, 'red', 0.65, { stage: 'threshold-preview', visible: true });
      app.refreshViewerLayerControls();
    }, [...image]);
    await page.evaluate(async () => {
      globalThis.failOldThreshold(new Error('the old threshold could not be read'));
      await globalThis.oldThresholdRender;
    });
    await viewerIdle();
    expect(await page.evaluate(() => app.patientThresholdedMaskFile?.name)).toBe('B-threshold.nii');
    expect((await loaded()).viewer).toEqual(['B.nii', 'B-threshold.nii']);
    await expect(page.locator('#layerToggleThresholdMap')).toBeChecked();
    expect(await log()).not.toMatch(/the old threshold could not be read|failed/i);
  });

  for (const blank of [true, false]) {
    test(`a ${blank ? 'blank' : 'seeded'} review cleared just after its drawing commits stays cleared`, async ({ page }) => {
      const { choose, loaded, log, smallMask } = await holdImports(page);
      await choose('structural', 'T1.nii');
      await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
      const outcome = await page.evaluate(async ({ blank, bytes }) => {
        const method = blank ? 'createEmptyDrawing' : 'loadDrawing';
        const commit = app.nv[method].bind(app.nv);
        app.nv[method] = (...args) => {
          const result = commit(...args);
          app.nv[method] = commit;
          // Another completed action clears the subject after this synchronous
          // commit, before the review resumes from awaiting the drawing.
          queueMicrotask(() => app.clearResults({ full: true }));
          return result;
        };
        const seedFile = new File([new Uint8Array(bytes)], 'seed.nii');
        return app.startLesionMaskReview({ blank, seedFile }).then(() => 'completed', error => error.name);
      }, { blank, bytes: [...smallMask] });
      expect(outcome).toBe('AbortError');
      expect(await loaded()).toMatchObject({ review: false, structural: null, base: null, viewer: [] });
      expect(await page.evaluate(() => app.nv.drawBitmap)).toBeNull();
      expect(await log()).not.toContain('Review/edit the lesion mask');
    });
  }

  test('confirming an older drawing cannot accept and close its replacement review', async ({ page }) => {
    const { choose, loaded, log, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(() => app.startLesionMaskReview({ blank: true }));
    await drawTwoVoxels(page);
    await page.evaluate(() => {
      // Use the native grid as the fixed grid so only the confirmation's
      // asynchronous read is held, with no model or atlas download.
      app.prealignSamplingAffine = app.nativeStructuralInfo.affine;
      app.fixedMni160Info = app.nativeStructuralInfo;
      const fixed = app.ensureFixedMni160Info.bind(app);
      app.ensureFixedMni160Info = async (...args) => {
        const info = await fixed(...args);
        app.ensureFixedMni160Info = fixed;
        await new Promise(resolve => { globalThis.resumeConfirmation = resolve; });
        return info;
      };
      globalThis.confirmed = app.confirmLesionDrawing().then(() => 'completed', error => error.name);
    });
    await page.waitForFunction(() => globalThis.resumeConfirmation);
    await page.evaluate(bytes => app.startLesionMaskReview({ seedFile: new File([new Uint8Array(bytes)], 'replacement.nii') }), [...smallMask]);
    await drawTwoVoxels(page);
    await page.evaluate(() => globalThis.resumeConfirmation());
    expect(await page.evaluate(() => globalThis.confirmed)).toBe('AbortError');
    expect(await loaded()).toMatchObject({ review: true, drawn: 5 });
    expect(await page.evaluate(() => ({ accepted: app.lesionMaskConfirmed, native: app.confirmedNativeLesionFile }))).toEqual({ accepted: false, native: null });
    await page.locator('#maskUndoButton').dispatchEvent('click');
    expect((await loaded()).drawn).toBe(3);
    expect(await log()).not.toContain('Edited lesion mask confirmed');
  });

  test('an uploaded review cleared before its caller resumes does not report readiness', async ({ page }) => {
    const { choose, loaded, log, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    const outcome = await page.evaluate(async bytes => {
      const start = app.startLesionMaskReview.bind(app);
      app.startLesionMaskReview = async (...args) => {
        const seed = await start(...args);
        queueMicrotask(() => app.clearResults({ full: true }));
        return seed;
      };
      return app.startUploadedLesionMaskReview(new File([new Uint8Array(bytes)], 'cleared-mask.nii'))
        .then(() => 'completed', error => error.name);
    }, [...smallMask]);
    expect(outcome).toBe('AbortError');
    expect(await loaded()).toMatchObject({ review: false, base: null, viewer: [] });
    expect(await log()).not.toContain('Manual lesion mask ready for editing: cleared-mask.nii');
  });

  test('a review cleared after its base commits does not start a wand restriction load', async ({ page }) => {
    const { choose, loaded } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    const result = await page.evaluate(async () => {
      let loads = 0;
      const load = app.maskDrawingController.loadBrainMaskFile.bind(app.maskDrawingController);
      app.maskDrawingController.loadBrainMaskFile = (...args) => {
        loads += 1;
        return load(...args);
      };
      const commit = app.commitViewerBase.bind(app);
      app.commitViewerBase = (...args) => {
        commit(...args);
        app.commitViewerBase = commit;
        queueMicrotask(() => app.clearResults({ full: true }));
      };
      const outcome = await app.startLesionMaskReview({ blank: true }).then(() => 'completed', error => error.name);
      return { loads, outcome };
    });
    expect(result).toEqual({ loads: 0, outcome: 'AbortError' });
    expect(await loaded()).toMatchObject({ review: false, base: null, viewer: [] });
  });

  test('a replaced review whose drawing fails does not report a stale error', async ({ page }) => {
    const { choose, loaded, log, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(() => app.startLesionMaskReview({ blank: true }));
    await page.evaluate(() => {
      const blank = app.maskDrawingController.startBlank.bind(app.maskDrawingController);
      app.maskDrawingController.startBlank = () => {
        app.maskDrawingController.startBlank = blank;
        return new Promise((resolve, reject) => { globalThis.failOldDrawing = () => reject(new Error('old drawing failed')); });
      };
    });
    await page.locator('#maskBlankButton').dispatchEvent('click');
    await page.waitForFunction(() => globalThis.failOldDrawing);
    await page.evaluate(async bytes => {
      const replacement = app.startLesionMaskReview({ seedFile: new File([new Uint8Array(bytes)], 'replacement.nii') });
      globalThis.failOldDrawing();
      await replacement;
    }, [...smallMask]);
    expect(await loaded()).toMatchObject({ review: true, drawn: 3 });
    expect(await log()).not.toContain('old drawing failed');
  });

  test('replacing a review settles its pending preparation worker', async ({ page }) => {
    const { choose, loaded, smallMask, log } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(async () => {
      await app.startLesionMaskReview({ blank: true });
      app.ensureManifest = async () => ({ modelAssets: [{
        id: 'lnm-synthstrip', supportStatus: 'supported', sourceUrl: 'https://example.test/model.onnx'
      }] });
      app.executor.loadVolume = async () => true;
      app.executor.runSynthStrip = async () => {
        app.executor.running = true;
        globalThis.reviewWorkerStarted = true;
        return true;
      };
      app.beginStatus('Preparing review');
      globalThis.reviewWork = app.runBrainExtraction(app.owner('pipeline', 'mask'))
        .then(() => 'completed', error => error.name);
    });
    await page.waitForFunction(() => globalThis.reviewWorkerStarted);
    await page.evaluate(bytes => app.startLesionMaskReview({ seedFile: new File([new Uint8Array(bytes)], 'replacement.nii') }), [...smallMask]);
    expect(await page.evaluate(() => globalThis.reviewWork)).toBe('AbortError');
    await drawTwoVoxels(page);
    expect(await loaded()).toMatchObject({ review: true, drawn: 5 });
    expect(await page.evaluate(() => ({ running: app._pipelineRunning, waits: app._stageDataResolvers.size + app._stepCompleteResolvers.size })))
      .toEqual({ running: false, waits: 0 });
    await page.locator('#maskUndoButton').dispatchEvent('click');
    expect((await loaded()).drawn).toBe(3);
    expect(await log()).not.toMatch(/failed/i);
  });

  test('a seed-preparation failure ends the review and permits a retry', async ({ page }) => {
    const { choose, loaded, log, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(() => {
      const resample = app.resampleSeedMaskToNative.bind(app);
      app.resampleSeedMaskToNative = async () => {
        app.resampleSeedMaskToNative = resample;
        throw new Error('seed preparation failed');
      };
    });
    await choose('manualMask', 'mask.nii', smallMask);
    await expect.poll(log).toContain('seed preparation failed');
    expect(await loaded()).toMatchObject({ review: false, drawn: 0 });
    expect(await page.evaluate(() => app.nv.drawBitmap)).toBeNull();
    await page.evaluate(() => app.startLesionMaskReview({ blank: true }));
    await drawTwoVoxels(page);
    expect(await loaded()).toMatchObject({ review: true, drawn: 2 });
  });

  test('a threshold changed during a review that fails is drawn when the review ends', async ({ page }) => {
    const { choose, waiting, resume, loaded, log, viewerIdle, image, smallMask } = await holdImports(page);
    await choose('structural', 'T1.nii');
    await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
    await page.evaluate(() => {
      globalThis.holdDecodedDrawing = true;
    });
    await choose('manualMask', 'mask.nii', smallMask);
    await waiting('decoded-drawing');
    await page.evaluate((bytes) => {
      const threshold = new File([new Uint8Array(bytes)], 'threshold.nii');
      app.tagFileSpace(threshold, { space: app.structuralSpace(), role: 'threshold-map' });
      app.thresholdedMaskFile = threshold;
      app.scheduleThresholdPreviewOverlay();
    }, [...image]);
    await page.waitForTimeout(250);
    expect(await loaded()).toMatchObject({ review: true, viewer: ['T1.nii'] });

    await page.evaluate(() => {
      app.nv.loadDrawing = () => {
        throw new Error('the drawing could not be made');
      };
    });
    await resume('decoded-drawing');
    await expect.poll(log).toContain('the drawing could not be made');
    await expect.poll(async () => (await loaded()).viewer).toEqual(['T1.nii', 'threshold.nii']);
    await viewerIdle();
    expect(await loaded()).toMatchObject({ review: false });
    await expect(page.locator('#layerToggleThresholdMap')).toBeChecked();
  });
});

test('cancelling abandoned automation preserves the replacement review worker', async ({ page }) => {
  const { image } = await holdImports(page);
  await page.locator('#neurodesk-input-transfer').setInputFiles({ name: 'automation-T1.nii', mimeType: 'application/octet-stream', buffer: image });
  await page.evaluate(async () => {
    await neurodeskAutomation.dispatch('adopt', { role: 'structural' });
    app.runBrainExtraction = () => new Promise(resolve => { globalThis.releaseAutomationBrain = resolve; });
    app.prealignToMni160 = async () => { globalThis.stalePrealign = true; };
    await neurodeskAutomation.dispatch('start', { operation: 'prepare-lesion' });
  });
  await page.waitForFunction(() => globalThis.releaseAutomationBrain);
  await page.evaluate(async () => {
    app.beginImport('mask');
    app._workerRun = app.owner('pipeline', 'mask');
    app.executor.running = true;
    app.executor.cancel = () => { globalThis.replacementWorkerCancelled = true; };
    globalThis.replacementStatus = app.beginStatus('Replacement review');
    app.automationProgress = globalThis.replacementProgress = () => {};
    await neurodeskAutomation.dispatch('cancel');
    globalThis.releaseAutomationBrain();
  });
  await page.waitForFunction(() => !app.ownsStatus(null));
  // Drain the abandoned preparation's continuation and finally block.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
  expect(await page.evaluate(() => ({
    cancelled: !!globalThis.replacementWorkerCancelled,
    prealigned: !!globalThis.stalePrealign,
    ownsStatus: app.ownsStatus(globalThis.replacementStatus),
    ownsProgress: app.automationProgress === globalThis.replacementProgress,
    running: app.executor.running,
  }))).toEqual({ cancelled: false, prealigned: false, ownsStatus: true, ownsProgress: true, running: true });
});

test('a failed replacement upload releases an unfinished review base lock', async ({ page }) => {
  const { choose, loaded, log } = await holdImports(page);
  await choose('structural', 'T1.nii');
  await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
  await page.evaluate(() => {
    app.resampleSeedMaskToNative = () => new Promise(resolve => { globalThis.releaseOldReviewSeed = resolve; });
    globalThis.oldReviewOutcome = app.startLesionMaskReview({ seedFile: new File([], 'seed.nii') })
      .then(() => 'completed', error => error.name);
  });
  await page.waitForFunction(() => globalThis.releaseOldReviewSeed && app.maskReviewActive);
  await choose('manualMask', 'invalid-mask.nii', Buffer.from('invalid nifti'));
  await expect.poll(log).toContain('Manual mask input failed');
  expect((await loaded()).review).toBe(false);
  expect(await page.evaluate(() => app.nv.drawBitmap)).toBeNull();
  await page.evaluate(() => globalThis.releaseOldReviewSeed(null));
  expect(await page.evaluate(() => globalThis.oldReviewOutcome)).toBe('AbortError');
  await page.evaluate(() => app.startLesionMaskReview({ blank: true }));
  expect((await loaded()).review).toBe(true);
});

test('cancelling unfinished review preparation releases its locks and viewer queue', async ({ page }) => {
  const { choose, loaded } = await holdImports(page);
  await choose('structural', 'T1.nii');
  await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
  await page.evaluate(() => {
    app.resampleSeedMaskToNative = () => new Promise(resolve => { globalThis.releaseCancelledSeed = resolve; });
    app.beginStatus('Preparing lesion review');
    app.progress.setCancellable(true);
    globalThis.cancelledReview = app.startLesionMaskReview({ seedFile: new File([], 'seed.nii') })
      .then(() => 'completed', error => error.name);
  });
  await page.waitForFunction(() => globalThis.releaseCancelledSeed && app.maskReviewActive);
  await page.locator('#cancelButton').click();
  expect((await loaded()).review).toBe(false);
  await expect(page.locator('#statusText')).toHaveText('Cancelled');
  await expect(page.locator('#cancelButton')).toBeHidden();
  await page.evaluate(() => app.startLesionMaskReview({ blank: true }));
  await drawTwoVoxels(page);
  const drawn = (await loaded()).drawn;
  await page.evaluate(() => globalThis.releaseCancelledSeed(null));
  expect(await page.evaluate(() => globalThis.cancelledReview)).toBe('AbortError');
  expect((await loaded()).drawn).toBe(drawn);
  expect(await page.evaluate(() => [...app.nv.mediaUrlMap.keys()].every(image => app.nv.volumes.includes(image)))).toBe(true);
});

test('a drawing decode that never settles cannot block its replacement review', async ({ page }) => {
  const { choose, waiting, resume, ended, loaded, smallMask } = await holdImports(page);
  await choose('structural', 'T1.nii');
  await expect.poll(async () => (await loaded()).base).toBe('T1.nii');
  await page.evaluate(() => { globalThis.holdDecodedDrawing = true; });
  await choose('manualMask', 'held-drawing-mask.nii', smallMask);
  // The read helper reserves the held-* prefix, so release that read first.
  await waiting('held-drawing-mask.nii');
  await resume('held-drawing-mask.nii');
  await waiting('decoded-drawing');
  await page.evaluate(() => {
    globalThis.holdDecodedDrawing = false;
    globalThis.replacementReview = app.startLesionMaskReview({ blank: true })
      .then(() => { globalThis.replacementReviewReady = true; }, error => error.name);
  });
  await expect.poll(() => page.evaluate(() => !!globalThis.replacementReviewReady), { timeout: 5000 }).toBe(true);
  expect((await loaded()).review).toBe(true);
  await drawTwoVoxels(page);
  const drawn = (await loaded()).drawn;
  await resume('decoded-drawing');
  expect(await ended('held-drawing-mask.nii')).toBe('AbortError');
  expect((await loaded()).drawn).toBe(drawn);
});
