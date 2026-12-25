// The real model, in the real worker, against FreeSurfer's own output. The small fixture runs on
// every machine: Chromium's software WebGPU adapter (SwiftShader) is enough, so CI needs no GPU.
// The full benchmark volumes need a hardware adapter; see the end of this file and
// packages/desktop/SCIENTIFIC-VALIDATION.md.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { readNifti } from '../../../packages/components/src/file-io/NiftiUtils.js';
import { planGpuGraph } from '../../../packages/runtime-support/src/gpu-unet/session.js';
import { hardwareGpu } from '../../../test-utils/hardware-gpu.mjs';
import { selectExample } from '../../../test-utils/load-example.mjs';
import { gridOf, sameGrid } from '../src/logic.js';
import { compareTissues } from '../../../packages/synthseg/validation/compare.mjs';

const graph = JSON.parse(readFileSync(new URL('../../../packages/synthseg/src/gpu-model.json', import.meta.url), 'utf8'));
const gates = JSON.parse(readFileSync(new URL('../../../packages/synthseg/validation/gates.json', import.meta.url), 'utf8'));

const fixtures = '../../exes/synthseg/test/fixtures';
const references = process.env.SYNTHSEG_REFERENCE_DIR;
const probeOnly = Boolean(process.env.SYNTHSEG_PROBE_ONLY);
const parityRepeats = Number(process.env.SYNTHSEG_PARITY_REPEATS || 1);
// Only the hardware benchmark run refreshes the committed validation/report.json.
const reportPath = resolve(process.env.SYNTHSEG_VALIDATION_REPORT || (references ? 'validation/report.json' : 'test-results/validation-report.json'));
const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
const evidence = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  scope: probeOnly ? 'adapter and planned buffer limits only; no inference' : references ? 'small fixtures and full-volume WebGPU parity' : 'small fixtures only',
  requireHardware: hardwareGpu,
  results: [],
};
const save = () => {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(evidence, null, 2)}\n`);
};

test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) {
    evidence.failure = { test: info.title, message: info.error?.message || info.status };
  }
  save();
  if (info.status !== info.expectedStatus) {
    await info.attach('validation-report', { path: reportPath, contentType: 'application/json' });
  }
});

async function adapterEvidence(page) {
  const adapter = await page.evaluate(async () => {
    const device = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!device) throw new Error('WebGPU adapter unavailable');
    return {
      userAgent: navigator.userAgent,
      info: {
        vendor: device.info?.vendor,
        architecture: device.info?.architecture,
        device: device.info?.device,
        description: device.info?.description,
      },
      isFallbackAdapter: device.isFallbackAdapter ?? device.info?.isFallbackAdapter ?? null,
      maxBufferSize: device.limits.maxBufferSize,
      maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
      features: [...device.features].sort(),
    };
  });
  evidence.adapter = adapter;
  evidence.bufferProbe = [[192, 224, 160], [192, 256, 256]].map(dimensions => {
    const plan = planGpuGraph(dimensions, graph, { outputChannels: 33, label: 'SynthSeg' });
    const largestBufferBytes = Math.max(...plan.slots.map(slot => slot.bytes));
    return {
      dimensions,
      largestBufferBytes,
      validatedLimitBytes: 2 ** 31 - 1,
      adapterLimitBytes: Math.min(adapter.maxBufferSize, adapter.maxStorageBufferBindingSize),
      fitsValidatedLimit: largestBufferBytes <= 2 ** 31 - 1,
      fitsAdapterLimit: largestBufferBytes <= Math.min(adapter.maxBufferSize, adapter.maxStorageBufferBindingSize),
      allocated: false,
    };
  });
  save();
  if (hardwareGpu) {
    expect(adapter.isFallbackAdapter, 'Hardware validation cannot use a fallback adapter').not.toBe(true);
    expect(JSON.stringify(adapter.info)).not.toMatch(/swiftshader|llvmpipe|lavapipe/i);
  }
}

// FreeSurfer 8.1.0 mri_synthseg voxel counts in the small fixture's goldens, counted once from the
// raw NIfTI bytes outside the app. The output grid is 1 mm, so a voxel is 0.001 ml.
const goldenVoxels = {
  fast: { 'Left-Hippocampus': 4561, 'Right-Hippocampus': 4350, 'Brain-Stem': 17533, 'Left-Cerebral-White-Matter': 136645 },
  default: { 'Left-Hippocampus': 4439, 'Right-Hippocampus': 4456, 'Brain-Stem': 17510, 'Left-Cerebral-White-Matter': 138793 },
};

function countLabels(data) {
  const counts = new Map();
  for (const value of data) counts.set(value, (counts.get(value) || 0) + 1);
  return counts;
}

function captureGpuPosteriors() {
  // Observe the actual worker's command buffers, without changing shader or scheduling behavior.
  const passCounts = new WeakMap();
  const commandPassCounts = new WeakMap();
  let submissions = 0, computePasses = 0, maxPassesPerSubmission = 0;
  const beginComputePass = GPUCommandEncoder.prototype.beginComputePass;
  GPUCommandEncoder.prototype.beginComputePass = function (...args) {
    passCounts.set(this, (passCounts.get(this) || 0) + 1);
    return beginComputePass.apply(this, args);
  };
  const finish = GPUCommandEncoder.prototype.finish;
  GPUCommandEncoder.prototype.finish = function (...args) {
    const buffer = finish.apply(this, args);
    commandPassCounts.set(buffer, passCounts.get(this) || 0);
    return buffer;
  };
  const submit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (buffers) {
    const commands = Array.from(buffers);
    const passes = commands.reduce((sum, buffer) => sum + (commandPassCounts.get(buffer) || 0), 0);
    submissions++;
    computePasses += passes;
    maxPassesPerSubmission = Math.max(maxPassesPerSubmission, passes);
    return submit.call(this, commands);
  };
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (...args) {
    const device = await requestDevice.apply(this, args);
    device.lost.then(info => console.info('SYNTHSEG_DEVICE_DIAGNOSTIC ' + JSON.stringify({
      reason: info.reason, message: info.message, submissions, computePasses, maxPassesPerSubmission,
    })));
    return device;
  };

  const getMappedRange = globalThis.GPUBuffer.prototype.getMappedRange;
  globalThis.GPUBuffer.prototype.getMappedRange = function (...args) {
    const buffer = getMappedRange.apply(this, args);
    if (this.label !== 'SynthSeg output readback') return buffer;
    console.info('SYNTHSEG_SUBMISSION_DIAGNOSTIC ' + JSON.stringify({ submissions, computePasses, maxPassesPerSubmission }));
    submissions = 0;
    computePasses = 0;
    maxPassesPerSubmission = 0;
    const values = new Float32Array(buffer);
    const words = new Uint32Array(buffer);
    const voxels = values.length / 33;
    const channelSums = Array(33).fill(0);
    let nonFinite = 0;
    let outsideUnitInterval = 0;
    let sampleHash = 2166136261;
    for (let channel = 0; channel < 33; channel++) {
      const end = (channel + 1) * voxels;
      for (let i = channel * voxels; i < end; i++) {
        const value = values[i];
        if (!Number.isFinite(value)) nonFinite++;
        if (value < 0 || value > 1) outsideUnitInterval++;
        channelSums[channel] += value;
      }
    }
    for (let i = 0; i < words.length; i += 101) {
      sampleHash = Math.imul(sampleHash ^ words[i], 16777619) >>> 0;
    }
    console.info('SYNTHSEG_POSTERIOR_DIAGNOSTIC ' + JSON.stringify({
      byteLength: buffer.byteLength, nonFinite, outsideUnitInterval, channelSums, sampleHash,
    }));
    return buffer;
  };
}

async function instrumentPosteriors(route) {
  const response = await route.fetch();
  await route.fulfill({ response, body: `(${captureGpuPosteriors.toString()})();\n${await response.text()}` });
}

async function checkCase(page, { input, reference, mode, limit, pinned }) {
  const result = { device: 'webgpu', input, mode, pass: false, limit, gpuPosteriors: [], gpuSubmissions: [], gpuDevices: [] };
  const onConsole = message => {
    for (const [prefix, target] of [
      ['SYNTHSEG_POSTERIOR_DIAGNOSTIC ', result.gpuPosteriors],
      ['SYNTHSEG_SUBMISSION_DIAGNOSTIC ', result.gpuSubmissions],
      ['SYNTHSEG_DEVICE_DIAGNOSTIC ', result.gpuDevices],
    ]) {
      if (!message.text().startsWith(prefix)) continue;
      target.push(JSON.parse(message.text().slice(prefix.length)));
      save();
    }
  };
  page.on('console', onConsole);
  await page.context().route('**/assets/inference-worker-*.js', instrumentPosteriors, { times: 1 });
  evidence.results.push(result);
  save();
  await page.goto('./');
  await adapterEvidence(page);
  await page.locator('#imageInput').setInputFiles(input);
  await expect(page.locator('#processButton')).toBeEnabled({ timeout: 60000 });
  await page.locator('#mode').selectOption(mode);
  await page.locator('#processButton').click();
  await expect(page.locator('#statusText')).toHaveAttribute('data-neurodesk-state', /succeeded|failed/, { timeout: 1700000 });
  // The state flips when the run succeeds; the text follows once the viewer has the labels.
  await expect(page.locator('#statusText')).toHaveAttribute('data-neurodesk-state', 'succeeded');
  await expect(page.locator('#statusText')).toContainText('Labels ready', { timeout: 120000 });
  page.removeListener('console', onConsole);
  const download = await Promise.all([page.waitForEvent('download'), page.locator('#saveBtn').click()]).then(([value]) => value);
  const reportDownload = await Promise.all([page.waitForEvent('download'), page.locator('#reportBtn').click()]).then(([value]) => value);
  const producedBytes = readFileSync(await download.path());
  const goldenBytes = readFileSync(reference);
  const produced = await readNifti(producedBytes, Float64Array);
  const sourceGrid = gridOf(await readNifti(readFileSync(input)));
  const transfer = page.locator('[data-transfer-target="roi-statistics"]');
  if (sameGrid(sourceGrid, gridOf(produced))) await expect(transfer).toBeEnabled();
  else await expect(transfer).toHaveCount(0);
  const golden = await readNifti(goldenBytes, Float64Array);
  const report = JSON.parse(readFileSync(await reportDownload.path(), 'utf8'));
  const volumesDownload = await Promise.all([page.waitForEvent('download'), page.locator('#volumesBtn').click()]).then(([value]) => value);
  const [volumeHeader, volumeRow] = readFileSync(await volumesDownload.path(), 'utf8').trim().split('\r\n');
  const tissues = {};
  for (const tissue of ['gm', 'wm', 'csf']) {
    const tissueDownload = await Promise.all([page.waitForEvent('download'), page.locator(`#${tissue}SaveBtn`).click()]).then(([value]) => value);
    expect(tissueDownload.suggestedFilename()).toBe(report.artifacts[tissue].filename);
    tissues[tissue] = readFileSync(await tissueDownload.path());
    expect(checksum(tissues[tissue])).toBe(report.artifacts[tissue].sha256);
  }
  // The hosted norms, fetched and checksum-verified by the page, chart every structure.
  await page.getByRole('button', { name: 'Volumes', exact: true }).click();
  await expect(page.locator('#volumeReport figure svg circle.nd-chart-marker, #volumeReport figure svg line.nd-chart-level')).toHaveCount(10, { timeout: 60000 });
  await expect(page.locator('#volumeReport tbody tr')).toHaveCount(10);
  const inputDescriptor = Array.isArray(report.inputs.image) ? report.inputs.image[0] : report.inputs.image;
  const outputDescriptor = report.artifacts.labels || Object.values(report.artifacts).find(value => value.role === 'labels');
  await test.info().attach(`${mode}-labels.nii.gz`, { path: await download.path(), contentType: 'application/gzip' });
  await test.info().attach(`${mode}-report.json`, { path: await reportDownload.path(), contentType: 'application/json' });
  const expectedCounts = countLabels(golden.data);
  const producedCounts = countLabels(produced.data);
  const affineError = Math.max(...produced.header.affine.flatMap((row, i) => Array.from(row, (value, j) => Math.abs(value - golden.header.affine[i][j]))));
  let mismatches = 0;
  const confusion = new Map();
  for (let i = 0; i < golden.data.length; i++) {
    if (produced.data[i] === golden.data[i]) continue;
    mismatches++;
    const pair = `${golden.data[i]}:${produced.data[i]}`;
    confusion.set(pair, (confusion.get(pair) || 0) + 1);
  }
  Object.assign(result, {
    mismatched_voxels: mismatches,
    compared_voxels: produced.data.length,
    mismatch_fraction: mismatches / produced.data.length,
    max_affine_error_mm: affineError,
    inputSha256: checksum(readFileSync(input)),
    goldenSha256: checksum(goldenBytes),
    outputSha256: checksum(producedBytes),
    provenance: report.provenance,
    hippocampi: report.measurements.labels.filter(label => [17, 53].includes(label.id)),
    labelCounts: [...new Set([...expectedCounts.keys(), ...producedCounts.keys()])].sort((a, b) => a - b).map(id => ({
      id,
      reference: expectedCounts.get(id) || 0,
      produced: producedCounts.get(id) || 0,
      delta: (producedCounts.get(id) || 0) - (expectedCounts.get(id) || 0),
    })),
    confusion: [...confusion].map(([pair, voxels]) => {
      const [reference, produced] = pair.split(':').map(Number);
      return { reference, produced, voxels };
    }),
  });
  save();
  expect(result.gpuPosteriors).toHaveLength(mode === 'default' ? 2 : 1);
  expect(result.gpuSubmissions).toHaveLength(mode === 'default' ? 2 : 1);
  for (const submission of result.gpuSubmissions) {
    expect(submission.maxPassesPerSubmission).toBe(1);
    expect(submission.computePasses).toBeGreaterThan(0);
    expect(submission.submissions).toBe(submission.computePasses + 1);
  }
  expect(result.gpuDevices.filter(info => info.reason !== 'destroyed')).toEqual([]);
  expect(report.status).toBe('succeeded');
  expect(volumeHeader.split(',')).toEqual(['subject', ...Object.keys(report.measurements.softVolumesMm3)]);
  expect(Number(volumeRow.split(',')[1])).toBe(report.measurements.softVolumesMm3['total intracranial']);
  expect(report.measurements.softVolumesMm3['total intracranial']).toBeGreaterThan(0);
  expect(report.measurements.volumeReport.results).toHaveLength(10);
  expect(inputDescriptor.sha256).toBe(checksum(readFileSync(input)));
  expect(outputDescriptor.sha256).toBe(checksum(producedBytes));
  expect(report.provenance.gpuImplementation).toBe('synthseg-blocked-fp32-v1');
  // The report's measurements are checked against FreeSurfer's label map, not against the app's
  // own counting: every label FreeSurfer found is reported, within the voxels the gate allows.
  const allowed = Math.floor(limit * golden.data.length);
  // FreeSurfer's sform defines voxel volume; pixdim rounds the oblique axes independently.
  const [a, b, c] = golden.header.affine;
  const voxelMl = Math.abs(
    a[0] * (b[1] * c[2] - b[2] * c[1])
    - a[1] * (b[0] * c[2] - b[2] * c[0])
    + a[2] * (b[0] * c[1] - b[1] * c[0]),
  ) / 1000;
  expect(voxelMl).toBeCloseTo(0.001, 7);
  expect(Math.abs(report.measurements.voxelVolumeMl / voxelMl - 1)).toBeLessThan(1e-6);
  expect(report.measurements.labels.map(label => label.id)).toEqual([...expectedCounts.keys()].sort((a, b) => a - b));
  for (const label of report.measurements.labels) {
    expect(Math.abs(label.voxels - expectedCounts.get(label.id)), `${label.name} voxels`).toBeLessThanOrEqual(allowed);
    expect(Math.abs(label.volumeMl / (label.voxels * voxelMl) - 1), `${label.name} volume`).toBeLessThan(1e-6);
  }
  for (const [name, voxels] of Object.entries(pinned ?? {})) {
    const label = report.measurements.labels.find(entry => entry.name === name);
    expect(label, name).toBeTruthy();
    expect(Math.abs(label.voxels - voxels), `${name} voxels`).toBeLessThanOrEqual(allowed);
  }
  expect(produced.dims).toEqual(golden.dims);
  expect(produced.header.xyztUnits).toBe(golden.header.xyztUnits);
  expect(affineError).toBeLessThanOrEqual(gates.maxAffineErrorMm);
  expect(result.mismatch_fraction).toBeLessThanOrEqual(limit);
  // No golden exists for the tissue maps: they must sit on the label grid and sum to the soft volumes.
  result.tissueChecks = compareTissues(`${input} ${mode}`, producedBytes, tissues, report.measurements.softVolumesMm3);
  save();
  for (const [passed, line] of result.tissueChecks) expect(passed, line).toBe(true);
  result.pass = true;
  save();
  console.log(`${input} ${mode}: ${mismatches}/${produced.data.length} mismatched, ${report.provenance.seconds.toFixed(1)} s`);
}

test('records the WebGPU adapter and planned buffer limits', async ({ page }) => {
  await page.goto('./');
  await adapterEvidence(page);
  console.log(`SYNTHSEG_ADAPTER_PROBE ${JSON.stringify({ adapter: evidence.adapter, bufferProbe: evidence.bufferProbe })}`);
  expect(evidence.bufferProbe[1].fitsValidatedLimit).toBe(false);
});

if (!probeOnly) {
  for (const mode of ['fast', 'default']) {
    test(`segments the small fixture in ${mode} mode against the FreeSurfer golden`, { tag: ['@heavy', '@gpu-owned'] }, async ({ page }) => {
      test.setTimeout(1800000);
      await checkCase(page, {
        input: `${fixtures}/small.nii.gz`,
        reference: `${fixtures}/small_${mode}.nii.gz`,
        mode,
        limit: gates.maxMismatchFraction.fixture,
        pinned: goldenVoxels[mode],
      });
    });
  }

  test('segments and downloads labels on a chosen coarser grid', { tag: ['@heavy', '@gpu-owned'] }, async ({ page }) => {
    test.setTimeout(1800000);
    await page.goto('./');
    await selectExample(page, 't1-head');
    await expect(page.locator('#processButton')).toBeEnabled({ timeout: 120000 });
    await page.locator('#preparationSection > summary').click();
    await page.locator('#voxelSizeMm').fill('1.3');
    await page.locator('#processButton').click();
    await expect(page.locator('#statusText')).toHaveAttribute('data-neurodesk-state', /succeeded|failed/, { timeout: 1700000 });
    await expect(page.locator('#statusText')).toHaveAttribute('data-neurodesk-state', 'succeeded');
    await expect(page.locator('#statusText')).toContainText('Labels ready');
    const pending = page.waitForEvent('download');
    await page.locator('#saveBtn').click();
    const labelBytes = readFileSync(await (await pending).path());
    const image = await readNifti(labelBytes);
    const { report } = JSON.parse(await page.locator('#neurodesk-run').textContent());
    await expect(page.locator('[data-transfer-target="roi-statistics"]')).toHaveCount(0);
    expect(report.provenance.voxelSizeMm).toBe(1.3);
    expect(report.provenance.preparation).toMatchObject({ voxelSizeMm: 1.3 });
    expect(report.artifacts.labels.space).toBe('subject-1.3mm');
    // The tissue maps follow the labels onto the coarser grid.
    const tissues = {};
    for (const tissue of ['gm', 'wm', 'csf']) {
      expect(report.artifacts[tissue].space).toBe('subject-1.3mm');
      const map = page.waitForEvent('download');
      await page.locator(`#${tissue}SaveBtn`).click();
      tissues[tissue] = readFileSync(await (await map).path());
    }
    for (const [passed, line] of compareTissues('1.3 mm grid', labelBytes, tissues, report.measurements.softVolumesMm3)) expect(passed, line).toBe(true);
    expect(image.dims).toEqual(report.provenance.outputShape);
    for (const spacing of image.header.voxelSize) expect(spacing).toBeCloseTo(1.3, 5);
    expect(new Set(image.data).size).toBeGreaterThan(5);
    expect(report.measurements.softVolumesMm3['total intracranial']).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Volumes', exact: true }).click();
    await expect(page.locator('#volumeReport')).toContainText('The 1 mm reference norms have not been validated for this grid.');
  });

  test('an automation run keeps the declared 1 mm grid when the form holds a coarser one', { tag: ['@heavy', '@gpu-owned'] }, async ({ page }) => {
    test.setTimeout(1800000);
    const dispatch = (command, request = {}) => page.evaluate(({ command, request }) => globalThis.neurodeskAutomation.dispatch(command, request), { command, request });
    await page.goto('./');
    await page.locator('#preparationSection > summary').click();
    await page.locator('#voxelSizeMm').fill('1.3');
    await page.locator('#neurodesk-input-transfer').setInputFiles(`${fixtures}/small.nii.gz`);
    await dispatch('adopt', { role: 'image' });
    await dispatch('start', { operation: 'segment', parameters: { mode: 'fast' } });
    await expect.poll(async () => {
      const snapshot = await dispatch('snapshot');
      if (snapshot.state === 'failed') throw new Error(JSON.stringify(snapshot.error));
      return snapshot.state;
    }, { timeout: 1700000, intervals: [1000, 5000] }).toBe('succeeded');
    const { report } = await dispatch('snapshot');
    expect(report.provenance.voxelSizeMm).toBe(1);
    for (const role of ['labels', 'gm', 'wm', 'csf']) expect(report.artifacts[role].space).toBe('subject-1mm');
    const pending = page.waitForEvent('download');
    await dispatch('download', { artifactId: 'labels' });
    const image = await readNifti(readFileSync(await (await pending).path()));
    for (const spacing of image.header.voxelSize) expect(spacing).toBeCloseTo(1, 5);
  });
}

// Hardware only: the full volumes plan a 1.98 GB activation buffer and SwiftShader stops at 1 GB.
// This test exists only when SYNTHSEG_REFERENCE_DIR names the fetched references, and then it
// refuses a software adapter instead of skipping. scripts/desktop/verify-scientific-macos.sh runs it.
if (references && !probeOnly) {
  test('segments the benchmark volumes within the native parity gate', async ({ page }) => {
    expect(hardwareGpu, 'The benchmark volumes need NEURODESK_HARDWARE_GPU=1').toBe(true);
    test.setTimeout(7200000);
    const cases = [...gates.fullVolumes, ...Array.from({ length: parityRepeats - 1 }, () => ({ input: 'T1_head', mode: 'default' }))];
    for (const { input: stem, mode } of cases) {
      await checkCase(page, {
        input: `${references}/${stem}.nii.gz`,
        reference: `${references}/${stem}_${mode}.nii.gz`,
        mode,
        limit: gates.maxMismatchFraction.fullVolume,
      });
    }
  });
}
