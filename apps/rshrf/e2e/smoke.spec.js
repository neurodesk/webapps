import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
  createNiftiFromData,
  createNiftiHeaderFromVolume,
} from '@neurodesk/webapp-components/file-io';
import { selectExample } from '../../../test-utils/load-example.mjs';

const examples = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));
const automation = JSON.parse(readFileSync(new URL('../automation.json', import.meta.url), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('../test/golden-v180.json', import.meta.url), 'utf8'));

function makeSyntheticRoiTsv(nobs = 120, tr = 2.0, firstLabel = 'Motor_L') {
  const lines = [`${firstLabel}\tVisual_R\tDefault_DMN`];
  const events = [12, 34, 58, 82, 102];
  for (let t = 0; t < nobs; t++) {
    let h1 = 0;
    let h2 = 0;
    let h3 = 0;
    for (const ev of events) {
      const dt = (t - ev) * tr;
      if (dt > 0 && dt < 24) {
        const g1 = (dt ** 5 * Math.exp(-dt)) / 120;
        const g2 = ((dt * 0.9) ** 5 * Math.exp(-dt * 0.9)) / 120;
        const g3 = ((dt * 1.1) ** 5 * Math.exp(-dt * 1.1)) / 120;
        h1 += g1;
        h2 += g2;
        h3 += g3;
      }
    }
    const v1 = 100 + 30 * h1 + 0.5 * Math.sin(2 * Math.PI * 0.03 * t * tr);
    const v2 = 100 + 25 * h2 + 0.5 * Math.cos(2 * Math.PI * 0.04 * t * tr);
    const v3 = 100 + 20 * h3 + 0.4 * Math.sin(2 * Math.PI * 0.05 * t * tr);
    lines.push(`${v1.toFixed(5)}\t${v2.toFixed(5)}\t${v3.toFixed(5)}`);
  }
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

function makeTinyBoldAndMask() {
  const dims3 = [3, 3, 2];
  const y5 = golden.y5;
  const nobs = y5.length;
  const spatial = dims3[0] * dims3[1] * dims3[2];
  const bold = new Float32Array(spatial * nobs);
  const mask = new Uint8Array(spatial);
  for (let idx = 0; idx < spatial; idx++) {
    for (let t = 0; t < nobs; t++) bold[t * spatial + idx] = y5[t];
  }
  mask[0] = 1;
  mask[1] = 1;
  const hdr = createNiftiHeaderFromVolume({
    hdr: {
      dims: [4, dims3[0], dims3[1], dims3[2], nobs, 1, 1, 1],
      pixDims: [1, 3, 3, 3, 2.0, 1, 1, 1],
      affine: [
        [3, 0, 0, 0],
        [0, 3, 0, 0],
        [0, 0, 3, 0],
        [0, 0, 0, 1],
      ],
    },
  });
  return {
    bold: Buffer.from(createNiftiFromData(bold, hdr, { dims: [...dims3, nobs], clampCalMax: false })),
    mask: Buffer.from(createNiftiFromData(mask, hdr, { dims: dims3, clampCalMax: false })),
    spatial,
  };
}

test('app boots, is cross-origin isolated, and registers NiiVue viewer in WebMCP', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#viewer')).toBeVisible();
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const res = await globalThis.neurodeskAutomation.dispatch('viewers.list');
        const list = Array.isArray(res) ? res : res?.viewers || [];
        return list.map((v) => v.id);
      }),
    )
    .toContain('image');
});

test('shared app bar owns information actions and theme', async ({ page }) => {
  await page.goto('/');
  const bar = page.locator('.nd-app-bar:visible');
  await expect(bar).toHaveCount(1);
  await expect(page.locator('#controls > #aboutBtn')).toBeHidden();
  await bar.getByRole('button', { name: 'About', exact: true }).click();
  await expect(page.locator('#infoDialog')).toBeVisible();
  await expect(page.locator('#infoDialog').getByRole('heading', { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await page.locator('#infoDialog').getByRole('button', { name: 'Close' }).click();
  await bar.locator('[data-neurodesk-theme-toggle]').click();
  await expect(page.locator('html')).toHaveAttribute('data-neurodesk-theme', 'light');
});

test('ROI time-series TSV runs HRF estimation, escapes untrusted HTML labels, and downloads TSV', async ({ page }) => {
  await page.goto('/');
  const xssLabel = '<img src=x onerror="window.__rshrfXss=1">';
  const tsv = makeSyntheticRoiTsv(120, 2.0, xssLabel);
  await page.locator('#imageInput').setInputFiles({
    name: 'resting_rois.tsv',
    mimeType: 'text/tab-separated-values',
    buffer: tsv,
  });
  await expect(page.locator('#fileInfo')).toContainText('resting_rois.tsv');
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#estimation').selectOption('gamma');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('HRF estimated for 3 ROIs (gamma)', { timeout: 60000 });

  await expect(page.locator('#curvesReport')).toBeVisible();
  await expect(page.locator('#curvesReport svg.rshrf-svg')).toHaveCount(2);
  await expect(page.locator('#curvesReport table.nd-data-table tbody tr')).toHaveCount(3);
  await expect(page.locator('#curvesReport img')).toHaveCount(0);
  await expect(page.locator('#curvesReport table.nd-data-table tbody tr').first().locator('td').first()).toHaveText(xssLabel);
  expect(await page.evaluate(() => Boolean(window.__rshrfXss))).toBe(false);

  // Clicking another ROI row updates the displayed trace.
  await page.locator('#curvesReport table.nd-data-table tbody tr').nth(1).click();
  await expect(page.locator('#curvesReport .rshrf-card-title').first()).toContainText('Visual_R');

  const downloadPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="parameters"] .nd-download-btn').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('resting_rois_hrf_parameters.tsv');
  const outText = readFileSync(await download.path(), 'utf8');
  expect(outText).toContain('region\theight\ttime_to_peak_s\tfwhm_s');
});

test('WebMCP automation isolates mask state and estimates ROI time-series cleanly', async ({ page }) => {
  await page.goto('/');
  const { bold, mask, spatial } = makeTinyBoldAndMask();

  // Verify unrelated JSON sidecar is rejected instead of silently overriding TR.
  await page.locator('#imageInput').setInputFiles([
    { name: 'first_bold.nii', mimeType: 'application/octet-stream', buffer: bold },
    { name: 'unrelated.json', mimeType: 'application/json', buffer: Buffer.from('{"RepetitionTime":0.8}') },
  ]);
  await expect(page.locator('#statusText')).toContainText('does not match first_bold.nii');

  // First load a masked 4D scan in the interactive page UI.
  await page.locator('#imageInput').setInputFiles({ name: 'page_bold.nii', mimeType: 'application/octet-stream', buffer: bold });
  await expect(page.locator('#fileInfo')).toContainText('page_bold.nii');
  await page.locator('#maskInput').setInputFiles({ name: 'page_mask.nii', mimeType: 'application/octet-stream', buffer: mask });
  await expect(page.locator('#maskInfo')).toContainText('page_mask.nii');

  // Now run WebMCP estimate-hrf WITHOUT passing a mask: must NOT inherit page_mask.nii!
  await page.locator('#neurodesk-input-transfer').setInputFiles({
    name: 'agent_bold.nii',
    mimeType: 'application/octet-stream',
    buffer: bold,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch('adopt', { role: 'bold' });
    await globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'estimate-hrf',
      parameters: { tr: 2.0, estimation: 'canon2dd' },
    });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).state), { timeout: 60000 })
    .toBe('succeeded');
  const hrfReport = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).report);
  expect(hrfReport.provenance.masked).toBe(false);
  expect(hrfReport.provenance.activeVoxels).toBe(spatial);

  // Verify initial selected voxel in HRF & Curves matches the synced NiiVue crosshair location.
  await page.getByRole('button', { name: 'HRF & Curves', exact: true }).click();
  const locText = await page.locator('#location').textContent();
  const curvesTitle = await page.locator('#curvesReport .rshrf-card-title').first().textContent();
  const voxMatch = locText?.match(/\((\d+, \d+, \d+)\)/);
  expect(voxMatch).toBeTruthy();
  expect(curvesTitle).toContain(voxMatch[1]);

  // Also test WebMCP ROI time-series operation with sFIR and verify viewer state resets cleanly.
  const tsv = makeSyntheticRoiTsv(100, 2.0);
  await page.locator('#neurodesk-input-transfer').setInputFiles({
    name: 'webmcp_rois.tsv',
    mimeType: 'text/tab-separated-values',
    buffer: tsv,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch('adopt', { role: 'timeseries' });
    await globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'estimate-timeseries',
      parameters: { tr: 2.0, estimation: 'sFIR' },
    });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).state), { timeout: 60000 })
    .toBe('succeeded');
  const tsReport = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).report);
  expect(tsReport.provenance.method).toBe('sFIR');
  expect(tsReport.provenance.activeRois).toBe(3);

  const viewerStateAfterRoi = await page.evaluate(async () => ({
    state: await globalThis.neurodeskAutomation.dispatch('viewers.state', { viewerId: 'image' }),
    volumes: await globalThis.neurodeskAutomation.dispatch('viewers.volumes', { viewerId: 'image' }),
  }));
  expect(viewerStateAfterRoi.volumes).toEqual([]);
  expect(viewerStateAfterRoi.state.location).toBeNull();
  expect(viewerStateAfterRoi.state.position).toBeNull();

  const downloadPromise = page.waitForEvent('download');
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('download', { artifactId: 'parameters' }));
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('webmcp_rois_hrf_parameters.tsv');

  // Verify preflight validation errors surface visibly in #statusText on Run click.
  const shortTsv = makeSyntheticRoiTsv(13, 2.0);
  await page.locator('#imageInput').setInputFiles({ name: 'short_rois.tsv', mimeType: 'text/tab-separated-values', buffer: shortTsv });
  await expect(page.locator('#fileInfo')).toContainText('short_rois.tsv');
  await page.getByText('Advanced settings', { exact: true }).click();
  await page.locator('#arLag').fill('5');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Too few timepoints');
  await expect(page.locator('#statusText')).toHaveClass(/error/);
});

test('Undo restores paired mask during active runs, cancelled Undo never leaks mask, and mask clear restores input preview', async ({ page }) => {
  await page.goto('/');
  const { bold, mask, spatial } = makeTinyBoldAndMask();

  // 1. Load scan A + mask A, run masked estimation (2 voxels), then clear mask and verify raw input preview returns.
  await page.locator('#imageInput').setInputFiles({ name: 'scan_a.nii', mimeType: 'application/octet-stream', buffer: bold });
  await expect(page.locator('#fileInfo')).toContainText('scan_a.nii');
  await page.locator('#maskInput').setInputFiles({ name: 'mask_a.nii', mimeType: 'application/octet-stream', buffer: mask });
  await expect(page.locator('#maskInfo')).toContainText('mask_a.nii');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('HRF estimated across 2 voxels', { timeout: 60000 });
  await expect(page.locator('#imageLabel')).toContainText('Time-to-Peak');

  await page.locator('#clearMaskButton').click();
  await expect(page.locator('#maskInfo')).toBeHidden();
  await expect(page.locator('#imageLabel')).toContainText('scan_a.nii (4D BOLD)');
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const vols = await globalThis.neurodeskAutomation.dispatch('viewers.volumes', { viewerId: 'image' });
        return vols.map((v) => v.name);
      }),
    )
    .toEqual(['scan_a.nii']);

  // 2. Re-attach mask A, load scan B, start estimation on B, and trigger Undo mid-run -> restores A + mask A atomically.
  await page.locator('#maskInput').setInputFiles({ name: 'mask_a.nii', mimeType: 'application/octet-stream', buffer: mask });
  await expect(page.locator('#maskInfo')).toContainText('mask_a.nii');
  await page.locator('#imageInput').setInputFiles({ name: 'scan_b.nii', mimeType: 'application/octet-stream', buffer: bold });
  await expect(page.locator('#fileInfo')).toContainText('scan_b.nii');
  await expect(page.locator('#maskInfo')).toBeHidden();

  await page.evaluate(
    async ({ boldBytes, maskBytes }) => {
      const scanA = new File([new Uint8Array(boldBytes)], 'scan_a.nii', { type: 'application/octet-stream' });
      const maskA = new File([new Uint8Array(maskBytes)], 'mask_a.nii', { type: 'application/octet-stream' });
      document.getElementById('runButton').click();

      const imgInput = document.getElementById('imageInput');
      const maskInput = document.getElementById('maskInput');
      const dtImg = new DataTransfer();
      dtImg.items.add(scanA);
      const dtMask = new DataTransfer();
      dtMask.items.add(maskA);

      imgInput.dispatchEvent(new CustomEvent('nd-replace', { bubbles: true, detail: { undo: true } }));
      imgInput.files = dtImg.files;
      imgInput.dispatchEvent(new Event('change', { bubbles: true }));

      maskInput.dispatchEvent(new CustomEvent('nd-replace', { bubbles: true, detail: { undo: true } }));
      maskInput.files = dtMask.files;
      maskInput.dispatchEvent(new Event('change', { bubbles: true }));
    },
    { boldBytes: Array.from(bold), maskBytes: Array.from(mask) },
  );

  await expect(page.locator('#fileInfo')).toContainText('scan_a.nii', { timeout: 15000 });
  await expect(page.locator('#maskInfo')).toContainText('mask_a.nii', { timeout: 15000 });
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('HRF estimated across 2 voxels', { timeout: 60000 });

  // 3. Trigger an Undo with an invalid sidecar (forcing failure), verify shell nd-files resyncs to committed
  // state (scan_a.nii + mask_a.nii), and verify subsequent unmasked WebMCP run is uncontaminated.
  const syncedFiles = await page.evaluate(
    async ({ boldBytes, maskBytes }) => {
      const seen = { image: null, mask: null };
      const imgInput = document.getElementById('imageInput');
      const maskInput = document.getElementById('maskInput');
      const onImg = (e) => { seen.image = (e.detail?.files || []).map((f) => f.name); };
      const onMask = (e) => { seen.mask = (e.detail?.files || []).map((f) => f.name); };
      imgInput.addEventListener('nd-files', onImg);
      maskInput.addEventListener('nd-files', onMask);

      const scanA = new File([new Uint8Array(boldBytes)], 'scan_a.nii', { type: 'application/octet-stream' });
      const badJson = new File(['{not-json'], 'scan_a.json', { type: 'application/json' });
      const maskA = new File([new Uint8Array(maskBytes)], 'mask_a.nii', { type: 'application/octet-stream' });

      const dtImg = new DataTransfer();
      dtImg.items.add(scanA);
      dtImg.items.add(badJson);
      const dtMask = new DataTransfer();
      dtMask.items.add(maskA);

      imgInput.dispatchEvent(new CustomEvent('nd-replace', { bubbles: true, detail: { undo: true } }));
      imgInput.files = dtImg.files;
      imgInput.dispatchEvent(new Event('change', { bubbles: true }));

      maskInput.dispatchEvent(new CustomEvent('nd-replace', { bubbles: true, detail: { undo: true } }));
      maskInput.files = dtMask.files;
      maskInput.dispatchEvent(new Event('change', { bubbles: true }));

      await new Promise((r) => setTimeout(r, 300));
      imgInput.removeEventListener('nd-files', onImg);
      maskInput.removeEventListener('nd-files', onMask);
      return seen;
    },
    { boldBytes: Array.from(bold), maskBytes: Array.from(mask) },
  );
  await expect(page.locator('#statusText')).toContainText('Invalid JSON sidecar');
  expect(syncedFiles).toEqual({ image: ['scan_a.nii'], mask: ['mask_a.nii'] });

  // 4. Cancelling an Undo to ROI while clearViewerVolumes() is pending (after ROI text read & parse)
  // preserves masked scan A, mask A, prior outputs, and live viewer volume.
  const roiTsv = makeSyntheticRoiTsv(40, 2.0);
  await page.evaluate(
    async ({ roiBytes }) => {
      const origText = File.prototype.text;
      File.prototype.text = function patchedText() {
        const p = origText.call(this);
        if (this.name === 'undo_rois.tsv') {
          File.prototype.text = origText;
          return p.then((txt) => {
            // Two microtasks ensure loadInputs() resumes past await file.text(), parses ROI text,
            // and enters await clearViewerVolumes() before Cancel fires.
            queueMicrotask(() => queueMicrotask(() => document.getElementById('cancelButton').click()));
            return txt;
          });
        }
        return p;
      };
      const imgInput = document.getElementById('imageInput');
      const dtRoi = new DataTransfer();
      dtRoi.items.add(new File([new Uint8Array(roiBytes)], 'undo_rois.tsv', { type: 'text/tab-separated-values' }));
      imgInput.dispatchEvent(new CustomEvent('nd-replace', { bubbles: true, detail: { undo: true } }));
      imgInput.files = dtRoi.files;
      imgInput.dispatchEvent(new Event('change', { bubbles: true }));
    },
    { roiBytes: Array.from(roiTsv) },
  );
  await expect(page.locator('#statusText')).toContainText('Loading cancelled');
  await expect(page.locator('#fileInfo')).toContainText('scan_a.nii');
  await expect(page.locator('#maskInfo')).toContainText('mask_a.nii');
  await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(7);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const vols = await globalThis.neurodeskAutomation.dispatch('viewers.volumes', { viewerId: 'image' });
        return vols.length;
      }),
    )
    .toBeGreaterThan(0);

  await page.locator('#neurodesk-input-transfer').setInputFiles({
    name: 'scan_c.nii',
    mimeType: 'application/octet-stream',
    buffer: bold,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch('adopt', { role: 'bold' });
    await globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'estimate-hrf',
      parameters: { tr: 2.0, estimation: 'canon2dd' },
    });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).state), { timeout: 60000 })
    .toBe('succeeded');
  const cReport = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).report);
  expect(cReport.provenance.masked).toBe(false);
  expect(cReport.provenance.activeVoxels).toBe(spatial);
});

for (const example of examples) {
  test(`example ${example.id} runs 4D BOLD HRF estimation and downloads NIfTI + TSV outputs`, async ({ page }) => {
    test.setTimeout(180000);
    await page.goto('/');
    await selectExample(page, example.id);
    await expect(page.locator('#fileInfo')).toContainText(example.files[0].name, { timeout: 120000 });
    await expect(page.locator('#maskInfo')).toContainText(example.files[1].name, { timeout: 60000 });
    await expect(page.locator('#runButton')).toBeEnabled();

    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('HRF estimated across 60,121 voxels', { timeout: 150000 });
    await expect(page.locator('#summary')).toContainText('60,121 active voxels');

    await page.getByRole('button', { name: 'HRF & Curves', exact: true }).click();
    await expect(page.locator('#curvesReport')).toBeVisible();
    await expect(page.locator('#curvesReport svg.rshrf-svg')).toHaveCount(2);

    const downloadPromise = page.waitForEvent('download');
    await page.locator('#resultList .nd-volume-toggle[data-stage="t2p"] .nd-download-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('motor-bold_T2P.nii');
    const outBytes = readFileSync(await download.path());
    expect(outBytes.readInt32LE(0)).toBe(348);
  });
}

for (const failure of ['download', 'empty image']) {
  test(`a failed ${failure} can retry the same example`, async ({ page }) => {
    test.setTimeout(120000);
    const example = examples[0];
    let attempts = 0;
    await page.route(example.files[0].url, (route) => {
      attempts++;
      return attempts === 1
        ? route.fulfill({ status: failure === 'download' ? 503 : 200, body: '' })
        : route.continue();
    });
    await page.goto('/');
    const picker = page.getByRole('combobox', { name: 'Input', exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'error');
    await expect(page.locator('#runButton')).toBeDisabled();
    await expect(picker).toBeEnabled();
    await selectExample(page, example.id);
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 90000 });
    expect(attempts).toBe(2);
  });
}

test('cancelling during example download prevents late commit and permits retry', async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  let holdFirst = true;
  let releasePending;
  const pending = new Promise((resolve) => {
    releasePending = resolve;
  });
  await page.route(example.files[0].url, async (route) => {
    if (holdFirst) {
      holdFirst = false;
      await pending;
      await route.abort().catch(() => {});
      return;
    }
    await route.continue();
  });
  await page.goto('/');
  const picker = page.getByRole('combobox', { name: 'Input', exact: true });
  await picker.selectOption(example.id);
  const cancelBtn = page.getByRole('button', { name: 'Cancel example download', exact: true });
  await expect(cancelBtn).toBeVisible({ timeout: 10000 });
  await cancelBtn.click();
  releasePending();
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'cancelled');
  await expect(page.locator('#fileInfo')).toBeHidden();
  await expect(page.locator('#runButton')).toBeDisabled();
  await expect(picker).toBeEnabled();
  await selectExample(page, example.id);
  await expect(page.locator('#runButton')).toBeEnabled({ timeout: 90000 });
});
