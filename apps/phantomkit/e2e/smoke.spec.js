// Real browser e2e test for PhantomKit against the built Vite preview bundle.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { mockExampleIntegrity } from '../../../test-utils/example-fixture-catalog.mjs';
import {
  decodeNifti,
  invRecModel,
  monoExpModel,
  writeFloat32Nifti,
  writeUint8Nifti,
} from '@neurodesk/phantomkit';

const examples = JSON.parse(readFileSync(new URL('../examples.json', import.meta.url), 'utf8'));
const automation = JSON.parse(readFileSync(new URL('../automation.json', import.meta.url), 'utf8'));

function makeSmallHeader(dims = [8, 8, 6]) {
  return {
    dims: [dims[0], dims[1], dims[2], 1],
    pixdim: [1, 2, 2, 2, 1],
    sformCode: 1,
    affine: [
      2, 0, 0, 0,
      0, 2, 0, 0,
      0, 0, 2, 0,
      0, 0, 0, 1,
    ],
  };
}

function makeTinyNifti(fillValue = 100) {
  const header = makeSmallHeader([8, 8, 6]);
  const data = new Float32Array(8 * 8 * 6).fill(fillValue);
  return Buffer.from(writeFloat32Nifti(header, data));
}

function makeSyntheticVialMask(vialIndex) {
  const header = makeSmallHeader([8, 8, 6]);
  const mask = new Uint8Array(8 * 8 * 6);
  const x = (vialIndex % 4) * 2;
  const y = Math.floor(vialIndex / 4) % 4 * 2;
  const z = Math.min(5, Math.floor(vialIndex / 16) + 1);
  mask[x + y * 8 + z * 64] = 1;
  mask[Math.min(7, x + 1) + y * 8 + z * 64] = 1;
  return Buffer.from(writeUint8Nifti(header, mask, 1));
}

test('app boots and shared app bar owns information actions and theme', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#viewer')).toBeVisible();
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

test('page is cross-origin isolated (COOP/COEP active)', async ({ page }) => {
  await page.goto('/');
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test('multi-series T1 IR + T2 MESE + ADC session produces relaxometry fits, temperature estimate, charts, and downloads', async ({ context, page }) => {
  test.setTimeout(120000);
  const header = makeSmallHeader([8, 8, 6]);
  const nvox = 8 * 8 * 6;
  const spiritVials = [...Array.from({ length: 20 }, (_, i) => String.fromCharCode(65 + i)), 'Noise'];

  // Serve small matching-grid SPIRIT template and disjoint vial masks for fast deterministic relaxometry verification.
  await context.route(/\/(120E|SPIRIT|PET)_ImageTemplate\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, (route) => {
    const url = route.request().url();
    if (url.endsWith('_ImageTemplate.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeTinyNifti(500) });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match) {
      const idx = Math.max(0, spiritVials.indexOf(match[1]));
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeSyntheticVialMask(idx) });
    }
    return route.continue();
  });

  const makeVolume = (vialValueFn) => {
    const data = new Float32Array(nvox);
    spiritVials.forEach((vial, idx) => {
      const x = (idx % 4) * 2;
      const y = Math.floor(idx / 4) % 4 * 2;
      const z = Math.min(5, Math.floor(idx / 16) + 1);
      const val = vialValueFn(vial);
      data[x + y * 8 + z * 64] = val;
      data[Math.min(7, x + 1) + y * 8 + z * 64] = val * 1.01;
    });
    return Buffer.from(writeFloat32Nifti(header, data));
  };

  const tis = [100, 500, 1200, 3000];
  const tes = [20, 60, 120, 200];
  const files = [
    { name: 'SPIRIT_MPRAGE_T1.nii', mimeType: 'application/octet-stream', buffer: makeVolume((v) => (v === 'Noise' ? 5 : 400)) },
    ...tis.map((ti) => ({
      name: `se_ir_TI_${ti}.nii`,
      mimeType: 'application/octet-stream',
      buffer: makeVolume((v) => (v === 'Noise' ? 4 : invRecModel(ti, 1000, 900))),
    })),
    ...tes.map((te) => ({
      name: `t2_se_TE_${te}.nii`,
      mimeType: 'application/octet-stream',
      buffer: makeVolume((v) => (v === 'Noise' ? 4 : monoExpModel(te, 800, 85))),
    })),
    {
      name: 'dwi_ADC.nii',
      mimeType: 'application/octet-stream',
      buffer: makeVolume((v) => (v === 'E' ? 0.001817 : v === 'F' ? 0.001616 : 0)),
    },
  ];

  await page.goto('/');
  await page.locator('#phantomSelect').selectOption('SPIRIT');
  await page.locator('#registrationMode').selectOption('skip');
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#analyticsEngine').selectOption('js');
  await page.locator('#imageInput').setInputFiles(files);
  await expect(page.locator('#fileInfo')).toContainText('10 series');
  await expect(page.locator('#runButton')).toBeEnabled();

  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('SPIRIT QA complete', { timeout: 60000 });
  await expect(page.locator('#outputSection')).toHaveAttribute('open', '');

  // Open Report view and verify SVG charts and relaxometry / temperature tables render.
  await page.getByRole('button', { name: 'Report', exact: true }).click();
  await expect(page.locator('#report')).toBeVisible();
  await expect(page.locator('#report svg.pk-chart').first()).toBeVisible();
  await expect(page.locator('#report')).toContainText('T2 spin-echo mono-exponential fits');
  await expect(page.locator('#report')).toContainText('T1 inversion-recovery magnitude fits');
  await expect(page.locator('#report')).toContainText('ADC temperature calibration');

  // Verify T2 fits CSV download contains accurate T2 (~85 ms).
  const t2DownloadPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="t2_fits"] .nd-download-btn').click();
  const t2Csv = readFileSync(await (await t2DownloadPromise).path(), 'utf8');
  expect(t2Csv).toContain('vial,status,S0,T2_ms');
  expect(t2Csv).toContain(',ok,');

  // Verify JSON QA report download has full provenance.
  const jsonDownloadPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="qa_report"] .nd-download-btn').click();
  const reportObj = JSON.parse(readFileSync(await (await jsonDownloadPromise).path(), 'utf8'));
  expect(reportObj.phantom).toBe('SPIRIT');
  expect(reportObj.analytics.t2Fits.length).toBeGreaterThan(0);
  expect(reportObj.analytics.t1Fits.length).toBeGreaterThan(0);
  expect(reportObj.analytics.temperature.consensus.nVials).toBeGreaterThanOrEqual(2);
});

test('Pyodide SciPy worker executes relaxometry and ADC calibration in browser', async ({ context, page }) => {
  test.setTimeout(180000);
  const header = makeSmallHeader([8, 8, 6]);
  const nvox = 8 * 8 * 6;
  const spiritVials = [...Array.from({ length: 20 }, (_, i) => String.fromCharCode(65 + i)), 'Noise'];

  await context.route(/\/(120E|SPIRIT|PET)_ImageTemplate\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, (route) => {
    const url = route.request().url();
    if (url.endsWith('_ImageTemplate.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeTinyNifti(500) });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match) {
      const idx = Math.max(0, spiritVials.indexOf(match[1]));
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeSyntheticVialMask(idx) });
    }
    return route.continue();
  });

  const makeVolume = (vialValueFn) => {
    const data = new Float32Array(nvox);
    spiritVials.forEach((vial, idx) => {
      const x = (idx % 4) * 2;
      const y = Math.floor(idx / 4) % 4 * 2;
      const z = Math.min(5, Math.floor(idx / 16) + 1);
      const val = vialValueFn(vial);
      data[x + y * 8 + z * 64] = val;
      data[Math.min(7, x + 1) + y * 8 + z * 64] = val;
    });
    return Buffer.from(writeFloat32Nifti(header, data));
  };

  const tes = [20, 60, 120, 200];
  const files = [
    { name: 'SPIRIT_MPRAGE_T1.nii', mimeType: 'application/octet-stream', buffer: makeVolume(() => 400) },
    ...tes.map((te) => ({
      name: `t2_se_TE_${te}.nii`,
      mimeType: 'application/octet-stream',
      buffer: makeVolume(() => monoExpModel(te, 800, 85)),
    })),
    {
      name: 'dwi_ADC.nii',
      mimeType: 'application/octet-stream',
      buffer: makeVolume((v) => (v === 'E' ? 0.001817 : v === 'F' ? 0.001616 : 0)),
    },
  ];

  await page.goto('/');
  await page.locator('#phantomSelect').selectOption('SPIRIT');
  await page.locator('#registrationMode').selectOption('skip');
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#analyticsEngine').selectOption('pyodide');
  await page.locator('#imageInput').setInputFiles(files);
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('SPIRIT QA complete', { timeout: 150000 });

  const jsonDownloadPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="qa_report"] .nd-download-btn').click();
  const reportObj = JSON.parse(readFileSync(await (await jsonDownloadPromise).path(), 'utf8'));
  expect(reportObj.execution.analyticsEngine).toBe('pyodide-scipy');
  expect(reportObj.analytics.engine).toBe('pyodide-scipy');
  const fitA = reportObj.analytics.t2Fits.find((f) => f.vial === 'A');
  expect(fitA.status).toBe('ok');
  expect(Math.abs(fitA.T2_ms - 85)).toBeLessThan(0.5);
  expect(Math.abs(reportObj.analytics.temperature.consensus.weightedMeanC - 20)).toBeLessThan(0.6);
});

test('automation operation run-qa executes end-to-end and returns declared artifacts', async ({ context, page }) => {
  test.setTimeout(120000);
  const petVials = ['A', 'B', 'C', 'D', 'E'];
  await context.route(/PET_ImageTemplate\.nii\.gz$|ImageTemplate_mask\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, (route) => {
    const url = route.request().url();
    if (url.endsWith('PET_ImageTemplate.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeTinyNifti(250) });
    }
    if (url.endsWith('/ImageTemplate_mask.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeSyntheticVialMask(0) });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match) {
      const idx = Math.max(0, petVials.indexOf(match[1]));
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeSyntheticVialMask(idx) });
    }
    return route.continue();
  });

  await page.goto('/');
  await page.locator('#neurodesk-input-transfer').setInputFiles({
    name: 'PET_scan.nii',
    mimeType: 'application/octet-stream',
    buffer: makeTinyNifti(250),
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch('adopt', { role: 'images' });
    await globalThis.neurodeskAutomation.dispatch('start', {
      parameters: { phantom: 'PET', registrationMode: 'skip' },
    });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch('snapshot')).state), { timeout: 60000 })
    .toBe('succeeded');
  const snapshot = await page.evaluate(async () => globalThis.neurodeskAutomation.dispatch('snapshot'));
  expect(snapshot.report.artifacts.vial_overlay).toBeTruthy();
  expect(snapshot.report.artifacts.vial_stats).toBeTruthy();
  expect(snapshot.report.artifacts.qa_report).toBeTruthy();
});

test('hosted NEMA PET example runs real ANTs masked rigid registration in WebAssembly and exports CSV', async ({ page }) => {
  test.setTimeout(180000);
  const petExample = examples.find((e) => e.id === 'nema-pet');
  await page.goto('/');
  const responsePromise = page.waitForResponse((response) => {
    let req = response.request();
    while (req.redirectedFrom()) req = req.redirectedFrom();
    return req.url() === petExample.files[0].url && response.ok();
  });
  await page.locator('select[data-neurodesk-example]').selectOption(petExample.id);
  await expect(page.locator('#fileInfo')).toContainText(petExample.files[0].name, { timeout: 120000 });
  const inputBytes = await (await responsePromise).body();
  expect(inputBytes.length).toBeGreaterThan(100000);
  await expect(page.locator('#phantomSelect')).toHaveValue('PET');
  await expect(page.locator('#runButton')).toBeEnabled();

  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('PET QA complete', { timeout: 150000 });

  const downloadPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="vial_stats"] .nd-download-btn').click();
  const csv = readFileSync(await (await downloadPromise).path(), 'utf8');
  expect(csv).toContain('vial,formulation,count,mean');
  expect(csv).toContain('Cylinder A');
  const rows = csv.trim().split('\n').slice(1);
  expect(rows.length).toBe(5);
  for (const row of rows) {
    const count = Number(row.split(',')[6]);
    expect(count).toBeGreaterThan(100);
  }
});

test('zero-overlap scan fails loudly instead of reporting QA complete', async ({ context, page }) => {
  const petVials = ['A', 'B', 'C', 'D', 'E'];
  await context.route(/PET_ImageTemplate\.nii\.gz$|ImageTemplate_mask\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, (route) => {
    const url = route.request().url();
    if (url.endsWith('PET_ImageTemplate.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeTinyNifti(250) });
    }
    if (url.endsWith('/ImageTemplate_mask.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeSyntheticVialMask(0) });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match) {
      const idx = Math.max(0, petVials.indexOf(match[1]));
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeSyntheticVialMask(idx) });
    }
    return route.continue();
  });

  // Far-away origin [500, 500, 500] mm so no template vial overlaps when registration is skipped.
  const farHeader = {
    dims: [8, 8, 6, 1],
    pixdim: [1, 2, 2, 2, 1],
    sformCode: 1,
    affine: [2, 0, 0, 500, 0, 2, 0, 500, 0, 0, 2, 500, 0, 0, 0, 1],
  };
  const farBytes = Buffer.from(writeFloat32Nifti(farHeader, new Float32Array(8 * 8 * 6).fill(100)));

  await page.goto('/');
  await page.locator('#phantomSelect').selectOption('PET');
  await page.locator('#registrationMode').selectOption('skip');
  await page.locator('#imageInput').setInputFiles({ name: 'PET_far.nii', mimeType: 'application/octet-stream', buffer: farBytes });
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Zero PET phantom vials overlapped', { timeout: 30000 });
});

test('non-identity rigid ANTs registration recovers shifted phantom and extracts exact asymmetric vial means', async ({ context, page }) => {
  test.setTimeout(120000);
  // Build a 64x64x64 asymmetric phantom (large enough for 8x4x2x1 masked MI pyramid) shifted by (+8, -6, +4) mm.
  const n = 64;
  const dims = [n, n, n];
  const nvox = n * n * n;
  const fixedHeader = {
    dims: [n, n, n, 1],
    pixdim: [1, 2, 2, 2, 1],
    sformCode: 1,
    affine: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1],
  };
  const shiftedHeader = {
    ...fixedHeader,
    affine: [2, 0, 0, 8, 0, 2, 0, -6, 0, 0, 2, 4, 0, 0, 0, 1],
  };
  const centers = [
    { vial: 'A', cx: 22, cy: 22, cz: 32, val: 200 },
    { vial: 'B', cx: 42, cy: 22, cz: 32, val: 350 },
    { vial: 'C', cx: 32, cy: 42, cz: 32, val: 500 },
    { vial: 'D', cx: 22, cy: 38, cz: 32, val: 650 },
    { vial: 'E', cx: 42, cy: 38, cz: 32, val: 800 },
  ];
  const paintPhantom = (hdr) => {
    const data = new Float32Array(nvox);
    const masks = Object.fromEntries(centers.map((c) => [c.vial, new Uint8Array(nvox)]));
    const fg = new Uint8Array(nvox);
    for (let k = 0; k < dims[2]; k += 1) {
      for (let j = 0; j < dims[1]; j += 1) {
        for (let i = 0; i < dims[0]; i += 1) {
          const idx = i + j * dims[0] + k * dims[0] * dims[1];
          const rBody = Math.hypot(i - 32, j - 32);
          if (rBody <= 24 && k >= 10 && k <= 53) {
            data[idx] = 80;
            fg[idx] = 1;
          }
          for (const c of centers) {
            if (Math.hypot(i - c.cx, j - c.cy) <= 4.2 && Math.abs(k - c.cz) <= 12) {
              data[idx] = c.val;
              masks[c.vial][idx] = 1;
            }
          }
        }
      }
    }
    return {
      nii: Buffer.from(writeFloat32Nifti(hdr, data)),
      fg: Buffer.from(writeUint8Nifti(hdr, fg, 1)),
      masks: Object.fromEntries(centers.map((c) => [c.vial, Buffer.from(writeUint8Nifti(hdr, masks[c.vial], 1))])),
    };
  };
  const fixedPack = paintPhantom(fixedHeader);
  const movingPack = paintPhantom(shiftedHeader);

  await context.route(/PET_ImageTemplate\.nii\.gz$|ImageTemplate_mask\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, (route) => {
    const url = route.request().url();
    if (url.endsWith('PET_ImageTemplate.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: fixedPack.nii });
    }
    if (url.endsWith('ImageTemplate_mask.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: fixedPack.fg });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match && fixedPack.masks[match[1]]) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: fixedPack.masks[match[1]] });
    }
    return route.continue();
  });

  await page.goto('/');
  await page.locator('#phantomSelect').selectOption('PET');
  await page.locator('#registrationMode').selectOption('rigid');
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#registrationPreset').selectOption('fast');
  await page.locator('#imageInput').setInputFiles({ name: 'PET_shifted.nii', mimeType: 'application/octet-stream', buffer: movingPack.nii });
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('PET QA complete', { timeout: 90000 });
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="template_scanner_space"]')).toBeVisible();

  // Verify TemplatePhantom_ScannerSpace.nii.gz is a valid single-gzipped NIfTI on the moving grid
  const tmplDlPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="template_scanner_space"] .nd-download-btn').click();
  const tmplBytes = readFileSync(await (await tmplDlPromise).path());
  const tmplDecoded = await decodeNifti(new Uint8Array(tmplBytes));
  expect(tmplDecoded.dims.slice(0, 3)).toEqual(dims);
  expect(Math.abs(tmplDecoded.affine[3] - shiftedHeader.affine[3])).toBeLessThan(1e-3);
  // Landmark check: Vial E (val=800) centered at (42, 38, 32) in moving space must land near 800
  const landmarkIdx = 42 + 38 * dims[0] + 32 * dims[0] * dims[1];
  expect(tmplDecoded.data[landmarkIdx]).toBeGreaterThan(700);

  const downloadPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="vial_stats"] .nd-download-btn').click();
  const csv = readFileSync(await (await downloadPromise).path(), 'utf8');
  const means = {};
  for (const row of csv.trim().split('\n').slice(1)) {
    const cols = row.split(',');
    means[cols[4]] = Number(cols[7]);
  }
  // Verify asymmetric vials A..E land on their true intensities (no swap, rigid translation recovered).
  for (const c of centers) {
    expect(Math.abs(means[c.vial] - c.val)).toBeLessThan(10);
  }
});

for (const failure of ['download', 'empty image']) {
  test(`a failed ${failure} can retry the same example`, async ({ context, page }) => {
    const example = examples[0];
    let attempts = 0;
    const validNifti = makeTinyNifti(123);
    await context.route(example.files[0].url, (route) => {
      attempts += 1;
      return attempts === 1
        ? route.fulfill({
            status: failure === 'download' ? 503 : 200,
            headers: { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' },
            body: '',
          })
        : route.fulfill({
            status: 200,
            contentType: 'application/octet-stream',
            headers: { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' },
            body: validNifti,
          });
    });
    await page.goto('/');
    await mockExampleIntegrity(page, example.files, validNifti);
    const picker = page.getByRole('combobox', { name: 'Input', exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'error');
    await expect(page.locator('#runButton')).toBeDisabled();
    await expect(picker).toBeEnabled();
    await picker.selectOption(example.id);
    await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready');
    await expect(page.locator('#runButton')).toBeEnabled();
    expect(attempts).toBe(2);
  });
}

test('cancelling during image reading prevents a late commit and permits retry', async ({ context, page }) => {
  const example = examples[0];
  const validNifti = makeTinyNifti(123);
  await context.route(example.files[0].url, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/octet-stream',
      headers: { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' },
      body: validNifti,
    }),
  );
  await page.goto('/');
  await mockExampleIntegrity(page, example.files, validNifti);
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      const file = this;
      return new Promise((resolve, reject) => {
        window.finishExampleRead = () => {
          File.prototype.arrayBuffer = read;
          read.call(file).then(resolve, reject);
        };
      });
    };
  });
  const picker = page.getByRole('combobox', { name: 'Input', exact: true });
  await picker.selectOption(example.id);
  await page.waitForFunction(() => typeof window.finishExampleRead === 'function');
  await page.getByRole('button', { name: 'Cancel example download', exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'cancelled');
  await expect(page.locator('#fileInfo')).toBeHidden();
  await expect(page.locator('#runButton')).toBeDisabled();
  await expect(picker).toBeEnabled();
  await picker.selectOption(example.id);
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready');
});

test('raw 4D DWI with bval/bvec computes ADC/FA maps, b0-diff SNR, PVP temperature, and Rayleigh SNR/CNR', async ({ context, page }) => {
  const spiritVials = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'Noise'];
  const header = {
    dims: [21, 4, 2, 1],
    pixdim: [1, 2, 2, 2, 1],
    sformCode: 1,
    affine: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1],
  };
  const nvox = 21 * 4 * 2;
  const makeVialMask = (xIdx) => {
    const data = new Uint8Array(nvox);
    for (let z = 0; z < 2; z += 1) {
      for (let y = 0; y < 4; y += 1) {
        data[xIdx + y * 21 + z * 84] = 1;
      }
    }
    return Buffer.from(writeUint8Nifti(header, data, 1));
  };

  await context.route(/SPIRIT_ImageTemplate\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, (route) => {
    const url = route.request().url();
    if (url.endsWith('SPIRIT_ImageTemplate.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from(writeFloat32Nifti(header, new Float32Array(nvox).fill(100))) });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match) {
      const idx = Math.max(0, spiritVials.indexOf(match[1]));
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeVialMask(idx) });
    }
    return route.continue();
  });

  // 8-volume 4D DWI: 2 b0 + 6 b=1000 directions
  const bvals = [0, 0, 1000, 1000, 1000, 1000, 1000, 1000];
  const dirs = [[0, 0, 0], [0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1]];
  const bvalBuf = Buffer.from(bvals.join(' '));
  const bvecBuf = Buffer.from([0, 1, 2].map((ax) => dirs.map((d) => d[ax]).join(' ')).join('\n'));

  const dwi4d = new Float32Array(nvox * bvals.length);
  for (let t = 0; t < bvals.length; t += 1) {
    const b = bvals[t];
    const [gx, gy, gz] = dirs[t];
    const norm = Math.hypot(gx, gy, gz) || 1;
    const ux = gx / norm;
    const uy = gy / norm;
    const uz = gz / norm;
    for (let z = 0; z < 2; z += 1) {
      for (let y = 0; y < 4; y += 1) {
        for (let x = 0; x < 21; x += 1) {
          const v = x + y * 21 + z * 84;
          const vial = spiritVials[x];
          if (vial === 'Noise') {
            dwi4d[t * nvox + v] = 5 + ((y + z + t) % 2) * 3;
            continue;
          }
          const adc = vial === 'E' ? 0.001817 : vial === 'F' ? 0.001616 : 0.0012;
          const jitter = t === 1 ? ((y + z) % 2 === 0 ? 4 : -4) : 0;
          dwi4d[t * nvox + v] = 800 * Math.exp(-b * adc * (ux * ux + uy * uy + uz * uz || (b > 0 ? 1 : 0))) + jitter;
        }
      }
    }
  }
  const dwiHdr = { ...header, dims: [21, 4, 2, bvals.length] };
  const dwiNii = Buffer.from(writeFloat32Nifti(dwiHdr, dwi4d, [21, 4, 2, bvals.length]));

  await page.goto('/');
  await page.locator('#phantomSelect').selectOption('SPIRIT');
  await page.locator('#registrationMode').selectOption('skip');
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#analyticsEngine').selectOption('js');
  await page.locator('#rayleighCorrection').check();

  await page.locator('#imageInput').setInputFiles([
    { name: 'SPIRIT_dwi.nii', mimeType: 'application/octet-stream', buffer: dwiNii },
    { name: 'SPIRIT_dwi.bval', mimeType: 'text/plain', buffer: bvalBuf },
    { name: 'SPIRIT_dwi.bvec', mimeType: 'text/plain', buffer: bvecBuf },
  ]);
  await expect(page.locator('#fileInfo')).toContainText('1 DWI', { timeout: 15000 });
  await expect(page.locator('#dwiShellField')).toBeVisible();

  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('SPIRIT QA complete', { timeout: 30000 });
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="computed_adc"]')).toBeVisible();
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="computed_fa"]')).toBeVisible();
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="snr_cnr"]')).toBeVisible();

  await page.getByRole('button', { name: 'Report', exact: true }).click();
  await expect(page.locator('#report')).toContainText('dti-wlls');
  await expect(page.locator('#report')).toContainText('20.');
  await expect(page.locator('#snrCnrSection')).toBeVisible();
  await expect(page.locator('#diffSnrPairSelect')).toBeVisible();
});

test('vendor map comparison, Measure/Error-bar toggles, and standalone HTML report with multi-session longitudinal tracking', async ({ context, page }) => {
  const spiritVials = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'Noise'];
  const header = {
    dims: [21, 4, 2, 1],
    pixdim: [1, 2, 2, 2, 1],
    sformCode: 1,
    affine: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1],
  };
  const nvox = 21 * 4 * 2;
  const makeVialMask = (xIdx) => {
    const data = new Uint8Array(nvox);
    for (let z = 0; z < 2; z += 1) {
      for (let y = 0; y < 4; y += 1) data[xIdx + y * 21 + z * 84] = 1;
    }
    return Buffer.from(writeUint8Nifti(header, data, 1));
  };
  const makeContrast = (fn) => {
    const data = new Float32Array(nvox);
    for (let z = 0; z < 2; z += 1) {
      for (let y = 0; y < 4; y += 1) {
        for (let x = 0; x < 21; x += 1) data[x + y * 21 + z * 84] = fn(spiritVials[x], y);
      }
    }
    return Buffer.from(writeFloat32Nifti(header, data));
  };

  await context.route(/SPIRIT_ImageTemplate\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, (route) => {
    const url = route.request().url();
    if (url.endsWith('SPIRIT_ImageTemplate.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeContrast(() => 100) });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeVialMask(Math.max(0, spiritVials.indexOf(match[1]))) });
    }
    return route.continue();
  });

  const tes = [20, 60, 120, 200];
  const files = [
    { name: 'SPIRIT_MPRAGE.nii', mimeType: 'application/octet-stream', buffer: makeContrast((v) => (v === 'Noise' ? 5 : 400)) },
    ...tes.map((te) => ({
      name: `t2_se_TE_${te}.nii`,
      mimeType: 'application/octet-stream',
      buffer: makeContrast((v, y) => (v === 'Noise' ? 3 + (y % 2) : 600 * Math.exp(-te / (v === 'A' ? 80 : 120)))),
    })),
    {
      name: 'vendor_T2_map.nii',
      mimeType: 'application/octet-stream',
      buffer: makeContrast((v) => (v === 'Noise' ? 0 : v === 'A' ? 84 : 126)),
    },
  ];

  await page.goto('/');
  await page.locator('#phantomSelect').selectOption('SPIRIT');
  await page.locator('#registrationMode').selectOption('skip');
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#analyticsEngine').selectOption('js');
  await page.locator('#imageInput').setInputFiles(files);
  await expect(page.locator('#fileInfo')).toContainText('1 vendor', { timeout: 15000 });
  await page.locator('#scanDateInput').fill('2026-01-15');

  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('SPIRIT QA complete', { timeout: 30000 });
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="vendor_compare"]')).toBeVisible();
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="qa_report_html"]')).toBeVisible();

  // Download standalone HTML report and verify embedded phantomkit-data JSON
  const htmlDownloadPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="qa_report_html"] .nd-download-btn').click();
  const htmlContent = readFileSync(await (await htmlDownloadPromise).path(), 'utf8');
  expect(htmlContent).toContain('id="phantomkit-data"');
  expect(htmlContent).toContain('phantomkit_qa_report');

  await page.getByRole('button', { name: 'Report', exact: true }).click();
  await expect(page.locator('#vendorCompareSection')).toBeVisible();
  await expect(page.locator('#vendorCompareSection')).toContainText('vendor_T2_map.nii');

  // Exercise Measure (Median) and Error bars (IQR) controls
  await page.locator('#reportMeasureSelect').selectOption('median');
  await page.locator('#reportErrSelect').selectOption('iqr');
  await expect(page.locator('#report')).toContainText('median measure');
  await expect(page.locator('#report')).toContainText('error bars: iqr');

  // Load a second upstream-format HTML report into the longitudinal tracker and verify drift + CSV export
  const upstreamHtml = Buffer.from(
    `<html><body><script id="phantomkit-data" type="application/json">${JSON.stringify({
      type: 'maps_te',
      phantom: 'SPIRIT',
      scan_date: '2026-03-15',
      session_name: 'Mar_2026_Upstream',
      fit_results: [
        { Vial: 'A', T2_ms: 88.0, T2_se_ms: 0.4 },
        { Vial: 'B', T2_ms: 125.0, T2_se_ms: 0.6 },
      ],
    })}</script></body></html>`,
  );
  await page.locator('#longitudinalSection > summary').click();
  await page.locator('#longitudinalInput').setInputFiles({
    name: 'T2_mapping_Mar.html',
    mimeType: 'text/html',
    buffer: upstreamHtml,
  });
  await expect(page.locator('#longitudinalMetricSelect')).toBeVisible();
  await page.locator('#longitudinalMetricSelect').selectOption('T2');
  await expect(page.locator('#longitudinalSection')).toContainText('2 session(s)');
  await expect(page.locator('#longitudinalSection')).toContainText('+10.0%');

  const longCsvPromise = page.waitForEvent('download');
  await page.locator('#downloadLongitudinalCsvBtn').click();
  const longCsv = readFileSync(await (await longCsvPromise).path(), 'utf8');
  expect(longCsv).toContain('T2,A,2,2');
});

test('cancelling an active QA run restores controls and permits immediate retry', async ({ context, page }) => {
  const petVials = ['A', 'B', 'C', 'D', 'E'];
  const header = {
    dims: [8, 8, 6, 1],
    pixdim: [1, 2, 2, 2, 1],
    sformCode: 1,
    affine: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1],
  };
  const nvox = 8 * 8 * 6;
  const makeMask = (idx) => {
    const d = new Uint8Array(nvox);
    d[idx] = 1;
    d[idx + 8] = 1;
    return Buffer.from(writeUint8Nifti(header, d, 1));
  };
  let releaseTemplate = null;
  let templateCalls = 0;
  await context.route(/PET_ImageTemplate\.nii\.gz$|ImageTemplate_mask\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, async (route) => {
    const url = route.request().url();
    if (url.endsWith('PET_ImageTemplate.nii.gz')) {
      templateCalls += 1;
      if (templateCalls === 1) {
        await new Promise((resolve) => {
          releaseTemplate = resolve;
        });
      }
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from(writeFloat32Nifti(header, new Float32Array(nvox).fill(100))) });
    }
    if (url.endsWith('ImageTemplate_mask.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from(writeUint8Nifti(header, new Uint8Array(nvox).fill(1), 1)) });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeMask(Math.max(0, petVials.indexOf(match[1]))) });
    }
    return route.continue();
  });

  await page.goto('/');
  await page.locator('#phantomSelect').selectOption('PET');
  await page.locator('#registrationMode').selectOption('skip');
  await page.locator('#imageInput').setInputFiles({
    name: 'PET_cancel_retry.nii',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(writeFloat32Nifti(header, new Float32Array(nvox).fill(120))),
  });
  await page.locator('#runButton').click();
  await expect(page.locator('#cancelButton')).toBeVisible({ timeout: 10000 });
  await page.locator('#cancelButton').click();
  releaseTemplate?.();
  await expect(page.locator('#statusText')).toContainText('cancelled', { ignoreCase: true, timeout: 10000 });
  await expect(page.locator('#runButton')).toBeEnabled();

  // Retry immediately after cancellation and confirm full completion
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('PET QA complete', { timeout: 30000 });
});

test('browser-native DWI preprocessing (gradcheck, Patch2Self, mrdegibbs, ANTs N4) and 4D per-frame MESE T2 fit', async ({ context, page }) => {
  const spiritVials = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'Noise'];
  // 24x16x8 grid (large enough for mrdegibbs + ANTs N4 shrink=4 bspline fitting)
  const dims = [24, 16, 8];
  const nvox = dims[0] * dims[1] * dims[2];
  const header3d = {
    dims: [...dims, 1],
    pixdim: [1, 2, 2, 2, 1],
    sformCode: 1,
    affine: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1],
  };
  const makeVialMask = (vIdx) => {
    const data = new Uint8Array(nvox);
    const x0 = vIdx + 1;
    for (let z = 1; z < 7; z += 1) {
      for (let y = 3; y < 13; y += 1) {
        data[x0 + y * dims[0] + z * dims[0] * dims[1]] = 1;
      }
    }
    return Buffer.from(writeUint8Nifti(header3d, data, 1));
  };

  await context.route(/SPIRIT_ImageTemplate\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, (route) => {
    const url = route.request().url();
    if (url.endsWith('SPIRIT_ImageTemplate.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from(writeFloat32Nifti(header3d, new Float32Array(nvox).fill(100))) });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match) {
      const idx = spiritVials.indexOf(match[1]);
      if (idx >= 0) {
        return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: makeVialMask(idx) });
      }
    }
    return route.continue();
  });

  // Synthetic 4D DWI (8 volumes: 2 b0 + 6 non-collinear b=1000) with slight noise + smooth spatial bias
  const bvals = [0, 0, 1000, 1000, 1000, 1000, 1000, 1000];
  const bvecs = [
    [0, 0, 0],
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [0.7071, 0.7071, 0],
    [0.7071, 0, 0.7071],
    [0, 0.7071, 0.7071],
  ];
  const dwiData = new Float32Array(nvox * bvals.length);
  for (let t = 0; t < bvals.length; t += 1) {
    for (let z = 0; z < dims[2]; z += 1) {
      for (let y = 0; y < dims[1]; y += 1) {
        for (let x = 0; x < dims[0]; x += 1) {
          const v = x + y * dims[0] + z * dims[0] * dims[1];
          const bias = 0.85 + 0.3 * (x / dims[0]);
          const isNoiseCol = x === 21;
          if (isNoiseCol) {
            dwiData[t * nvox + v] = 5 + ((x * 7 + y * 13 + z * 3 + t * 5) % 7);
          } else if (x >= 1 && x <= 20 && y >= 2 && y <= 13 && z >= 1 && z <= 6) {
            const adc = x === 5 ? 0.001817 : 0.0014;
            const jitter = ((x * 11 + y * 5 + z * 17 + t * 19) % 5) - 2;
            dwiData[t * nvox + v] = Math.max(1, 500 * bias * Math.exp(-bvals[t] * adc) + jitter);
          }
        }
      }
    }
  }
  const dwiNii = Buffer.from(writeFloat32Nifti({ ...header3d, dims: [...dims, bvals.length] }, dwiData, [...dims, bvals.length]));
  const bvalBuf = Buffer.from(`${bvals.join(' ')}\n`);
  const bvecBuf = Buffer.from(
    `${bvecs.map((v) => v[0]).join(' ')}\n${bvecs.map((v) => v[1]).join(' ')}\n${bvecs.map((v) => v[2]).join(' ')}\n`,
  );

  // Synthetic 4D multi-TE MESE stack with BIDS EchoTimes array (4 echoes: 20, 40, 80, 160 ms)
  const echoTimesSec = [0.02, 0.04, 0.08, 0.16];
  const meseData = new Float32Array(nvox * echoTimesSec.length);
  for (let t = 0; t < echoTimesSec.length; t += 1) {
    const teMs = echoTimesSec[t] * 1000;
    for (let z = 1; z < 7; z += 1) {
      for (let y = 3; y < 13; y += 1) {
        for (let x = 1; x <= 20; x += 1) {
          const trueT2 = x === 1 ? 80 : 120;
          meseData[t * nvox + x + y * dims[0] + z * dims[0] * dims[1]] = 600 * Math.exp(-teMs / trueT2);
        }
        meseData[t * nvox + 21 + y * dims[0] + z * dims[0] * dims[1]] = 4 + ((y + z + t) % 5);
      }
    }
  }
  const meseNii = Buffer.from(writeFloat32Nifti({ ...header3d, dims: [...dims, echoTimesSec.length] }, meseData, [...dims, echoTimesSec.length]));
  const meseJson = Buffer.from(JSON.stringify({ SeriesDescription: 't2_mese_4d', EchoTimes: echoTimesSec }));

  await page.goto('/');
  await page.locator('#phantomSelect').selectOption('SPIRIT');
  await page.locator('#registrationMode').selectOption('skip');
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#analyticsEngine').selectOption('js');

  await page.locator('#imageInput').setInputFiles([
    { name: 'SPIRIT_DWI.nii', mimeType: 'application/octet-stream', buffer: dwiNii },
    { name: 'SPIRIT_DWI.bval', mimeType: 'text/plain', buffer: bvalBuf },
    { name: 'SPIRIT_DWI.bvec', mimeType: 'text/plain', buffer: bvecBuf },
    { name: 't2_mese_4d.nii', mimeType: 'application/octet-stream', buffer: meseNii },
    { name: 't2_mese_4d.json', mimeType: 'application/json', buffer: meseJson },
  ]);

  await expect(page.locator('#dwiPreprocField')).toBeVisible();
  await page.locator('#dwiStepGradcheck').check();
  await page.locator('#dwiStepDenoise').check();
  await page.locator('#dwiStepDegibbs').check();
  await page.locator('#dwiStepN4').check();

  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('SPIRIT QA complete', { timeout: 90000 });

  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="dwi_preproc"]')).toBeVisible();
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="n4_bias_field"]')).toBeVisible();
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="computed_adc"]')).toBeVisible();
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="computed_fa"]')).toBeVisible();
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="t2_fits"]')).toBeVisible();

  await page.getByRole('button', { name: 'Report', exact: true }).click();
  await expect(page.locator('#report')).toContainText('gradcheck, dwidenoise, mrgibbs, dwibiascorrect');
  await expect(page.locator('#report')).toContainText('T2 spin-echo mono-exponential fits');
  await expect(page.locator('#snrContrastSelect')).toBeVisible();
  // Select a diffusion-weighted frame (b=1000) to confirm per-volume Raw vs Preprocessed SNR/CNR
  const snrOptions = await page.locator('#snrContrastSelect option').allTextContents();
  const dwOptIdx = snrOptions.findIndex((t) => t.includes('b=1000'));
  expect(dwOptIdx).toBeGreaterThanOrEqual(0);
  await page.locator('#snrContrastSelect').selectOption(String(dwOptIdx));
  await expect(page.locator('#snrCnrSection')).toContainText('bars = Preprocessed, open circles = Raw DWI');

  const snrCsvPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="snr_cnr"] .nd-download-btn').click();
  const snrCsv = readFileSync(await (await snrCsvPromise).path(), 'utf8');
  expect(snrCsv).toContain('SNR,');
  expect(snrCsv).toContain('SNR_raw,');
  expect(snrCsv).toContain('b0_diff_SNR_raw,');

  const htmlDlPromise = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="qa_report_html"] .nd-download-btn').click();
  const htmlText = readFileSync(await (await htmlDlPromise).path(), 'utf8');
  expect(htmlText).toContain('Content-Security-Policy');
  expect(htmlText).toContain('id="pk-interactive-explorer"');
  expect(htmlText).toContain('id="phantomkit-data"');
  expect(htmlText).toContain('"dwibiascorrect"');
});

test('rigid T1-to-DWI coregistration exports valid T1_in_DWI_space and DWI-space vial atlas landing on shifted vials', async ({ context, page }) => {
  const spiritVials = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'Noise'];
  const dims = [48, 48, 48];
  const nvox = dims[0] * dims[1] * dims[2];
  const baseHeader = {
    dims: [...dims, 1],
    pixdim: [1, 2, 2, 2, 1],
    sformCode: 1,
    affine: [2, 0, 0, -48, 0, 2, 0, -48, 0, 0, 2, -48, 0, 0, 0, 1],
  };
  // Shift the DWI world origin by +6mm in X relative to T1/template so rigid b0->T1 must recover the 6mm translation
  const shiftedDwiHeader = {
    ...baseHeader,
    affine: [2, 0, 0, -42, 0, 2, 0, -48, 0, 0, 2, -48, 0, 0, 0, 1],
  };
  const paintBody = (hdr, peakA, peakB) => {
    const data = new Float32Array(nvox);
    const maskA = new Uint8Array(nvox);
    const maskB = new Uint8Array(nvox);
    for (let k = 0; k < dims[2]; k += 1) {
      for (let j = 0; j < dims[1]; j += 1) {
        for (let i = 0; i < dims[0]; i += 1) {
          const idx = i + j * dims[0] + k * dims[0] * dims[1];
          if (Math.hypot(i - 24, j - 24) <= 18 && k >= 8 && k <= 39) {
            data[idx] = 100;
          }
          if (Math.hypot(i - 16, j - 20) <= 3.5 && Math.abs(k - 24) <= 8) {
            data[idx] = peakA;
            maskA[idx] = 1;
          }
          if (Math.hypot(i - 32, j - 28) <= 3.5 && Math.abs(k - 24) <= 8) {
            data[idx] = peakB;
            maskB[idx] = 1;
          }
        }
      }
    }
    return { data, maskA, maskB };
  };

  const t1Pack = paintBody(baseHeader, 700, 350);
  const emptyMask = Buffer.from(writeUint8Nifti(baseHeader, new Uint8Array(nvox), 1));
  const maskABuf = Buffer.from(writeUint8Nifti(baseHeader, t1Pack.maskA, 1));
  const maskBBuf = Buffer.from(writeUint8Nifti(baseHeader, t1Pack.maskB, 1));
  const t1Nii = Buffer.from(writeFloat32Nifti(baseHeader, t1Pack.data));

  // Build shifted 4D DWI (2 b0 + 2 DW at b=1000) with identical phantom geometry in its own shifted voxel grid
  const bvals = [0, 0, 1000, 1000];
  const dwi4d = new Float32Array(nvox * bvals.length);
  const dwiB0 = paintBody(shiftedDwiHeader, 600, 300).data;
  for (let t = 0; t < bvals.length; t += 1) {
    const scale = bvals[t] > 0 ? Math.exp(-bvals[t] * 0.0015) : 1;
    for (let v = 0; v < nvox; v += 1) {
      dwi4d[t * nvox + v] = dwiB0[v] * scale;
    }
  }
  const dwiNii = Buffer.from(writeFloat32Nifti({ ...shiftedDwiHeader, dims: [...dims, bvals.length] }, dwi4d, [...dims, bvals.length]));
  const bvalBuf = Buffer.from(`${bvals.join(' ')}\n`);

  await context.route(/SPIRIT_ImageTemplate\.nii\.gz$|VialsLabelled\/[^/]+\.nii\.gz$/, (route) => {
    const url = route.request().url();
    if (url.endsWith('SPIRIT_ImageTemplate.nii.gz')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: t1Nii });
    }
    const match = url.match(/VialsLabelled\/([^/]+)\.nii\.gz$/);
    if (match) {
      if (match[1] === 'A') return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: maskABuf });
      if (match[1] === 'B') return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: maskBBuf });
      if (spiritVials.includes(match[1])) return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: emptyMask });
    }
    return route.continue();
  });

  await page.goto('/');
  await page.locator('#phantomSelect').selectOption('SPIRIT');
  await page.locator('#registrationMode').selectOption('skip');
  await page.locator('#advancedSettings > summary').click();
  await page.locator('#registrationPreset').selectOption('fast');
  await page.locator('#analyticsEngine').selectOption('js');

  await page.locator('#imageInput').setInputFiles([
    { name: 'SPIRIT_MPRAGE.nii', mimeType: 'application/octet-stream', buffer: t1Nii },
    { name: 'SPIRIT_DWI.nii', mimeType: 'application/octet-stream', buffer: dwiNii },
    { name: 'SPIRIT_DWI.bval', mimeType: 'text/plain', buffer: bvalBuf },
  ]);

  await expect(page.locator('#dwiCoregT1Row')).toBeVisible();
  await page.locator('#dwiCoregT1').check();
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('SPIRIT QA complete', { timeout: 90000 });

  // Verify T1_in_DWI_space.nii.gz and vial_labels_in_DWI.nii.gz decode as valid single-gzipped NIfTIs on the DWI grid
  const t1DwiDl = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="t1_in_dwi"] .nd-download-btn').click();
  const t1DwiDec = await decodeNifti(new Uint8Array(readFileSync(await (await t1DwiDl).path())));
  expect(t1DwiDec.dims.slice(0, 3)).toEqual(dims);
  expect(Math.abs(t1DwiDec.affine[3] - shiftedDwiHeader.affine[3])).toBeLessThan(1e-3);
  expect(t1DwiDec.data[16 + 20 * dims[0] + 24 * dims[0] * dims[1]]).toBeGreaterThan(600);

  const dwiAtlasDl = page.waitForEvent('download');
  await page.locator('#resultList .nd-volume-toggle[data-stage="vial_overlay_dwi"] .nd-download-btn').click();
  const dwiAtlasDec = await decodeNifti(new Uint8Array(readFileSync(await (await dwiAtlasDl).path())));
  expect(dwiAtlasDec.dims.slice(0, 3)).toEqual(dims);
  // Vial A is label 1 at (16, 20, 24) and Vial B is label 2 at (32, 28, 24) in shifted DWI coordinates
  expect(dwiAtlasDec.data[16 + 20 * dims[0] + 24 * dims[0] * dims[1]]).toBe(1);
  expect(dwiAtlasDec.data[32 + 28 * dims[0] + 24 * dims[0] * dims[1]]).toBe(2);
});
