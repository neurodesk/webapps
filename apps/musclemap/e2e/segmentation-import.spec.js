import { expect, test } from '@playwright/test';

function createFloat32Nifti(values, voxelSize = [10, 10, 10]) {
  const headerSize = 352;
  const buffer = Buffer.alloc(headerSize + values.length * 4);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  view.setInt32(0, 348, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, values.length, true);
  view.setInt16(44, 1, true);
  view.setInt16(46, 1, true);
  view.setInt16(48, 1, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  view.setFloat32(80, voxelSize[0], true);
  view.setFloat32(84, voxelSize[1], true);
  view.setFloat32(88, voxelSize[2], true);
  view.setFloat32(108, headerSize, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true);
  view.setFloat32(280, voxelSize[0], true);
  view.setFloat32(300, voxelSize[1], true);
  view.setFloat32(320, voxelSize[2], true);
  buffer.write('n+1\0', 344, 'binary');
  values.forEach((value, index) => view.setFloat32(headerSize + index * 4, value, true));
  return buffer;
}

function createInt16Nifti(labels, voxelSize = [10, 10, 10]) {
  const headerSize = 352;
  const buffer = Buffer.alloc(headerSize + labels.length * 2);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  view.setInt32(0, 348, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, labels.length, true);
  view.setInt16(44, 1, true);
  view.setInt16(46, 1, true);
  view.setInt16(48, 1, true);
  view.setInt16(70, 4, true);
  view.setInt16(72, 16, true);
  view.setFloat32(80, voxelSize[0], true);
  view.setFloat32(84, voxelSize[1], true);
  view.setFloat32(88, voxelSize[2], true);
  view.setFloat32(108, headerSize, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true);
  view.setFloat32(280, voxelSize[0], true);
  view.setFloat32(300, voxelSize[1], true);
  view.setFloat32(320, voxelSize[2], true);
  buffer.write('n+1\0', 344, 'binary');
  labels.forEach((label, index) => view.setInt16(headerSize + index * 2, label, true));
  return buffer;
}

test('runs metrics only and restores OpenRecon labels from an uploaded NIfTI', async ({ page }) => {
  await page.goto('/index.html');

  await page.locator('#fileInput').setInputFiles({
    name: 'subject_dseg.nii',
    mimeType: 'application/octet-stream',
    buffer: createInt16Nifti([0, 331, 2141])
  });

  const contract = page.locator('.file-entry-controls select').nth(1);
  await expect(contract).toHaveValue('musclemap-wholebody-v1.4|auto');
  await expect(page.locator('#runSegmentation')).toBeDisabled();
  await expect(page.locator('#calculateMetrics')).toBeEnabled();

  await page.locator('#calculateMetrics').click();

  await expect(page.locator('#metricsSummary')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#metricsSummary')).toContainText('2');
  await expect(page.locator('#metricsSummary')).toContainText('2.0');
  await expect(page.locator('#consoleOutput')).toContainText(
    'Detected OpenRecon int12 labels for musclemap-wholebody-v1.4; restored official MuscleMap label mapping.'
  );
  await expect.poll(() => page.evaluate(() => window.app.getUploadedSegmentationSources()[0].labelEncoding)).toBe('sparse');
  await expect(page.locator('.segmentation-result-row .nd-edit-btn')).toHaveCount(0);
  const normalizedLabels = await page.evaluate(async () => {
    const [{ file }] = window.app.getUploadedSegmentationSources();
    const data = await file.arrayBuffer();
    const view = new DataView(data);
    const offset = Math.ceil(view.getFloat32(108, true));
    return [0, 1, 2].map(index => view.getUint16(offset + index * 2, true));
  });
  expect(normalizedLabels).toEqual([0, 1101, 7132]);
});

test('computes muscle-only Dixon IMF from Dixon-only inputs without bone skew or threshold inversion', async ({ page }) => {
  await page.goto('/index.html');

  // 8 voxels: 4 Femur R (6172, 95% fat), 3 Vastus Medialis R (7122, 10% fat), 1 Sartorius R (7142, 30% fat)
  // Muscle-only weighted fat % = (3*10 + 1*30) / 4 = 15.0%
  const segBuf = createInt16Nifti([6172, 6172, 6172, 6172, 7122, 7122, 7122, 7142]);
  const waterBuf = createFloat32Nifti([5, 5, 5, 5, 90, 90, 90, 70]);
  const fatBuf = createFloat32Nifti([95, 95, 95, 95, 10, 10, 10, 30]);

  await page.locator('#fileInput').setInputFiles([
    { name: 'knee_dixon_fat.nii', mimeType: 'application/octet-stream', buffer: fatBuf },
    { name: 'knee_dixon_water.nii', mimeType: 'application/octet-stream', buffer: waterBuf },
    { name: 'knee_dseg.nii', mimeType: 'application/octet-stream', buffer: segBuf }
  ]);

  await page.locator('#imfToggle').check();
  await expect(page.locator('#imfModeSelect')).toHaveValue('dixon');
  await expect(page.locator('#imfModeSelect option')).toHaveCount(1);
  await expect(page.locator('#imfSourceGroup')).toBeHidden();
  await expect(page.locator('#imfThresholdControls')).toBeHidden();
  await expect(page.locator('#imfDixonControls')).toBeVisible();
  await expect(page.locator('#calculateMetrics')).toBeEnabled();

  const configBeforeRun = await page.evaluate(() => {
    const cfg = window.app.getImfMetricConfig();
    return { mode: cfg.workerSettings.mode, hasSource: Boolean(cfg.sourceEntry), hasFat: Boolean(cfg.fatEntry), hasWater: Boolean(cfg.waterEntry) };
  });
  expect(configBeforeRun).toEqual({ mode: 'dixon', hasSource: false, hasFat: true, hasWater: true });

  await page.locator('#calculateMetrics').click();
  await expect(page.locator('#metricsSummary')).toBeVisible({ timeout: 30_000 });
  const stats = await page.locator('#metricsSummary .metrics-stat').evaluateAll(nodes =>
    nodes.map(node => [
      node.querySelector('.metrics-stat-label')?.textContent,
      node.querySelector('.metrics-stat-value')?.textContent
    ])
  );
  expect(stats).toEqual([
    ['Muscles', '2'],
    ['Muscle regions ml', '4.0'],
    ['Voxel mm', '10.0 x 10.0 x 10.0'],
    ['Dixon fat %', '15.0']
  ]);
  await expect(page.locator('#muscleLegend .legend-header')).toHaveText('3 structures detected');
  await expect(page.locator('#muscleLegend')).toContainText('Femur R');

  const downloadPromise = page.waitForEvent('download');
  await page.locator('#metricsSummary button').click();
  const download = await downloadPromise;
  const csvPath = await download.path();
  const { readFile } = await import('node:fs/promises');
  const lines = (await readFile(csvPath, 'utf8')).split('\n');
  const cols = lines[0].split(',');
  const rows = lines.slice(1).map(line => Object.fromEntries(cols.map((col, idx) => [col, line.split(',')[idx] ?? ''])));
  const femurRow = rows.find(row => row.label_name === 'Femur R');
  const totalRow = rows.find(row => row.label_name === 'TOTAL');
  expect(femurRow.volume_ml).toBe('4.0000');
  expect(femurRow.imf_mode).toBe('');
  expect(femurRow.fat_percent).toBe('');
  expect(totalRow.volume_ml).toBe('8.0000');
  expect(totalRow.total_volume_ml).toBe('4.0000');
  expect(totalRow.fat_percent).toBe('15.00');
});

test('manages IMF mode availability, manual persistence, incomplete Dixon pairs, role reassignment, and stale sources', async ({ page }) => {
  await page.goto('/index.html');

  const segBuf = createInt16Nifti([7122, 7122, 7122, 7122]);
  const imgBuf = createFloat32Nifti([10, 10, 100, 100]);

  // Incomplete Dixon pair + phase image: IMF cannot run, but volume-only still works
  await page.locator('#fileInput').setInputFiles([
    { name: 'scan_dixon_water.nii', mimeType: 'application/octet-stream', buffer: imgBuf },
    { name: 'scan_inphase.nii', mimeType: 'application/octet-stream', buffer: imgBuf },
    { name: 'scan_dseg.nii', mimeType: 'application/octet-stream', buffer: segBuf }
  ]);
  await expect(page.locator('#calculateMetrics')).toBeEnabled();
  await page.locator('#imfToggle').check();
  await expect(page.locator('#imfModeSelect')).toBeDisabled();
  await expect(page.locator('#imfModeSelect')).toHaveValue('');
  await expect(page.locator('#calculateMetrics')).toBeDisabled();
  await page.locator('#imfToggle').uncheck();
  await expect(page.locator('#calculateMetrics')).toBeEnabled();

  // Adding Dixon fat completes the pair (water-then-fat order) -> defaults to dixon
  await page.locator('#imfToggle').check();
  await page.locator('#fileInput').setInputFiles([
    { name: 'scan_dixon_fat.nii', mimeType: 'application/octet-stream', buffer: imgBuf }
  ]);
  await expect(page.locator('#imfModeSelect')).toHaveValue('dixon');
  await expect(page.locator('#calculateMetrics')).toBeEnabled();

  // Adding an anatomical scan unlocks all 3 modes and upgrades default to both
  await page.locator('#fileInput').setInputFiles([
    { name: 't1_se.nii', mimeType: 'application/octet-stream', buffer: imgBuf }
  ]);
  await expect(page.locator('#imfModeSelect')).toHaveValue('both');
  await expect(page.locator('#imfSourceSelect option')).toHaveText(['t1_se.nii']);

  // Manual mode selection persists across toggling and adding another anatomical file
  await page.locator('#imfModeSelect').selectOption('dixon');
  await page.locator('#imfToggle').uncheck();
  await page.locator('#imfToggle').check();
  await expect(page.locator('#imfModeSelect')).toHaveValue('dixon');
  await page.locator('#fileInput').setInputFiles([
    { name: 't2_se.nii', mimeType: 'application/octet-stream', buffer: imgBuf }
  ]);
  await expect(page.locator('#imfModeSelect')).toHaveValue('dixon');

  // Reassigning Dixon water role to anatomical invalidates Dixon -> falls back to threshold
  const waterRoleSelect = page.locator('.file-item', { hasText: 'scan_dixon_water.nii' }).locator('.file-role-select');
  await waterRoleSelect.selectOption('anatomical');
  await expect(page.locator('#imfModeSelect')).toHaveValue('threshold');

  // Stale selection rejection before dispatch
  const staleError = await page.evaluate(() => {
    const select = document.getElementById('imfSourceSelect');
    const opt = document.createElement('option');
    opt.value = 'stale-id';
    opt.textContent = 'stale';
    select.appendChild(opt);
    select.value = 'stale-id';
    return window.app.getImfMetricConfig().error;
  });
  expect(staleError).toMatch(/anatomical source image/i);

  // Removing all anatomical files leaves no valid IMF mode
  for (const name of ['scan_dixon_water.nii', 't1_se.nii', 't2_se.nii']) {
    await page.locator('.file-item', { hasText: name }).locator('.file-remove').click();
  }
  await expect(page.locator('#imfModeSelect')).toHaveValue('');
  await expect(page.locator('#calculateMetrics')).toBeDisabled();
});

test('multi-contrast Dixon uploads default to segmenting in-phase only and nd-replace clears stale results', async ({ page }) => {
  await page.goto('/index.html');

  const imgBuf = createFloat32Nifti([10, 20, 30, 40]);
  await page.locator('#fileInput').setInputFiles([
    { name: 'abdomen_dixon_fat.nii', mimeType: 'application/octet-stream', buffer: imgBuf },
    { name: 'abdomen_dixon_water.nii', mimeType: 'application/octet-stream', buffer: imgBuf },
    { name: 'abdomen_dixon_in_phase.nii', mimeType: 'application/octet-stream', buffer: imgBuf }
  ]);

  const checkboxes = await page.locator('#fileList .file-item').evaluateAll(items =>
    items.map(item => ({
      name: item.querySelector('.file-name')?.textContent,
      checked: item.querySelector('.file-segment-toggle input')?.checked
    }))
  );
  expect(checkboxes).toEqual([
    { name: 'abdomen_dixon_fat.nii', checked: false },
    { name: 'abdomen_dixon_water.nii', checked: false },
    { name: 'abdomen_dixon_in_phase.nii', checked: true }
  ]);

  // Seed a stale generated result + in-progress flag, then simulate page-drop replace (nd-replace + immediate change)
  const replacementCheck = await page.evaluate(async (rawBytes) => {
    const app = window.app;
    const loadedNames = [];
    const origLoad = app.viewerController.loadBaseVolume.bind(app.viewerController);
    app.viewerController.loadBaseVolume = async (file) => {
      loadedNames.push(file.name);
      return origLoad(file);
    };
    let cancelledRuns = 0;
    const origCancel = app.cancelSegmentation.bind(app);
    app.cancelSegmentation = () => {
      cancelledRuns++;
      return origCancel();
    };
    app._activeWorkerTask = 'segmentation';
    app.segmentationResults = [{
      id: 'generated-stale',
      type: 'generated',
      label: 'abdomen_dixon_in_phase.nii segmentation',
      file: new File([], 'stale_seg.nii'),
      labelSpaceId: 'musclemap-wholebody-v1.4',
      labelEncoding: 'sparse',
      labelSpace: app.getSelectedModelConfig().labelSpace
    }];
    app.activeSegmentationId = 'generated-stale';
    app.refreshResultsPanel();
    app.syncPostprocessingControls();

    const input = document.getElementById('fileInput');
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(rawBytes)], 'replacement_T1w.nii', { type: 'application/octet-stream' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('nd-replace'));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await app.inputReady;
    await new Promise(resolve => setTimeout(resolve, 50));
    return { loadedNames, cancelledRuns };
  }, Array.from(imgBuf));

  expect(replacementCheck).toEqual({ loadedNames: ['replacement_T1w.nii'], cancelledRuns: 1 });
  await expect(page.locator('#resultsSection')).toBeHidden();
  await expect(page.locator('#postprocessingSection')).toBeHidden();
});
