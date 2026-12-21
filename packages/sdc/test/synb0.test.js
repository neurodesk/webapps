// The Synb0-DisCo pipeline's array steps against NumPy and SciPy (values computed with NumPy 2 and
// SciPy 1.16), the network's padding and axis order (Synb0-DisCo v3.1 src/inference.py), the
// white-matter scaling, the input refusals, and the pins against models/sdc-synb0.manifest.json.
// docs/architecture/dwi-synb0-disco.md records the comparison with real sessions.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { NOT_HOSTED, SYNB0_ASSETS, SYNB0_BASE_URL } from '../src/synb0/assets.js';
import {
  ATLAS_DIMS,
  PADDED_DIMS,
  dice,
  gaussianFilter1d,
  gaussianSmooth,
  histogram,
  networkInput,
  networkOutput,
  normalizeT1,
  paddedPercentile,
  whiteMatterPeak,
} from '../src/synb0/numerics.js';
import { correctSynb0, outputNames, SYNB0_FILES } from '../src/synb0/pipeline.js';
import { synthetic } from './syn-fixture.js';

const close = (actual, expected, tolerance = 1e-9) => {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance, `${i}: ${actual[i]} vs ${expected[i]}`);
};

test('the 1D and 3D Gaussians, the histogram and the padded percentile equal SciPy\'s and NumPy\'s', () => {
  // scipy.ndimage.gaussian_filter1d([0, 0, 1, 0, 0, 3, 0], 2) (mode 'reflect').
  close(gaussianFilter1d(Float64Array.from([0, 0, 1, 0, 0, 3, 0]), 2), [0.218888977845, 0.286637684877, 0.409367400428, 0.567574020731, 0.730955338363, 0.859746569475, 0.926830008281], 1e-11);
  // scipy.ndimage.gaussian_filter(v, [1.15 / 2, 1.15 / 2.5, 1.15 / 3], mode='constant'), v 5 x 4 x 3
  // with 1 at (2, 1, 1) and 2 at (0, 0, 0); the first 12 values x-fastest and the sum.
  const dims = [5, 4, 3];
  const v = new Float64Array(60);
  v[2 + 5 * (1 + 4 * 1)] = 1;
  v[0] = 2;
  const smooth = gaussianSmooth(v, dims, [2, 2.5, 3], 1.15);
  close(smooth.subarray(0, 12), [1.091531308446, 0.240955282351, 0.004286027071, 0.000376929611, 4.035767e-6, 0.102801638773, 0.026652406408, 0.01840827491, 0.004003832967, 4.2868848e-5, 8.9773464e-5, 0.000395826651], 1e-11);
  close([smooth.reduce((a, b) => a + b, 0)], [2.508980273072], 1e-10);
  // numpy.histogram([0, .5, 1, 1.5, 2, 2, 3.9, 4, 5], 4, range=(0, 4)): the last bin is closed.
  assert.deepEqual(Array.from(histogram([0, 0.5, 1, 1.5, 2, 2, 3.9, 4, 5], 4, 0, 4).counts), [2, 2, 2, 2]);
  // numpy.percentile(np.pad(values, (0, 20)), 99): the padding's zeros count.
  close([paddedPercentile([5, 1, 3, 2, 8, 0, -1, 4], 99, 28)], [7.19], 1e-12);
});

test('the network sees inference.py\'s padding, torch axis order and scaling, and its output comes back', () => {
  const [nx, ny, nz] = ATLAS_DIMS;
  const [px, py, pz] = PADDED_DIMS;
  const b0 = new Float64Array(nx * ny * nz).fill(10);
  const t1 = new Float64Array(nx * ny * nz).fill(75);
  // One marked voxel at atlas (x, y, z) = (5, 7, 11).
  const marked = 5 + nx * (7 + ny * 11);
  b0[marked] = 20;
  t1[marked] = 150;
  const { input, shape, b0Scale } = networkInput(b0, t1);
  assert.deepEqual(shape, [1, 2, pz, px, py]);
  assert.equal(b0Scale, 10);
  // np.transpose(np.pad(v, PAD), (2, 0, 1)): index (z + 2, x + 2, y + 3), y fastest.
  const at = (7 + 3) + py * ((5 + 2) + px * (11 + 2));
  const channel = px * py * pz;
  assert.equal(input[at], 3);
  assert.equal(input[channel + at], 1);
  assert.equal(input[0], -1);
  assert.equal(input[channel], -1);
  assert.equal(input[at + 1], 1);
  assert.equal(input[channel + at + 1], 0);
  // A fold that returns its b0 channel gives the b0 back on the atlas grid.
  const back = networkOutput(input.subarray(0, channel), b0Scale);
  close(back, b0, 1e-5);
});

test('white matter, the brightest large peak of the brain, goes to 110 even when grey matter has more voxels', () => {
  const values = [];
  const mask = [];
  // Grey matter around 60 (3000 voxels), white matter around 100 (1500), CSF around 20 (800), and
  // a dark background outside the mask.
  const push = (centre, n) => {
    for (let i = 0; i < n; i++) {
      values.push(centre + 6 * Math.sin(i * 12.9898) * Math.cos(i * 4.1414));
      mask.push(1);
    }
  };
  push(60, 3000);
  push(100, 1500);
  push(20, 800);
  for (let i = 0; i < 500; i++) {
    values.push(2);
    mask.push(0);
  }
  const peak = whiteMatterPeak(values, mask);
  assert.ok(Math.abs(peak - 100) < 3, `the white-matter peak is ${peak}`);
  const { data, scale } = normalizeT1(Float64Array.from(values), mask);
  assert.ok(data instanceof Uint8Array);
  assert.equal(data[3000], Math.round(values[3000] * scale));
  assert.ok(Math.abs(100 * scale - 110) < 4);
});

test('the registration check is the Dice of two binary volumes', () => {
  assert.equal(dice([1, 1, 0, 0], [1, 0, 1, 0]), 0.5);
  assert.equal(dice([0, 0], [0, 0]), 0);
});

test('the pins and base URL match models/sdc-synb0.manifest.json', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../../models/sdc-synb0.manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(
    Object.fromEntries(manifest.assets.map(({ filename, bytes, sha256 }) => [filename, { bytes, sha256 }])),
    SYNB0_ASSETS,
  );
  const needed = [...SYNB0_FILES.folds, SYNB0_FILES.templateBrain, SYNB0_FILES.grid, SYNB0_FILES.gridBrain];
  assert.deepEqual([...needed].sort(), Object.keys(SYNB0_ASSETS).sort());
  // The command line and the app download from the same pinned commit.
  assert.equal(SYNB0_BASE_URL, manifest.base_url);
  assert.match(SYNB0_BASE_URL, /^https:\/\/huggingface\.co\/datasets\/neurodeskorg\/webapps\/resolve\/[0-9a-f]{40}\/sdc\/synb0-disco\/models\/$/);
  assert.match(NOT_HOSTED, /not hosted yet/);
});

test('a run is refused without the T1w, a model file or a runtime tool, before any work', async () => {
  const { dwi, bval, bvec, sidecar, t1w } = synthetic();
  const assets = Object.fromEntries(Object.keys(SYNB0_ASSETS).map((name) => [name, new Uint8Array(1)]));
  const runtime = Object.fromEntries(['n4T1', 'greedy', 'infer', 'pepolar', 'gzip', 'mindgrab'].map((tool) => [tool, () => assert.fail(`${tool} ran`)]));
  const base = { dwi, bval, bvec, sidecar, fileName: 'sub-01_dwi.nii.gz', t1w, assets, runtime };
  await assert.rejects(correctSynb0({ ...base, t1w: null }), /needs a T1-weighted image/);
  const { 'fold3.onnx': _, ...missing } = assets;
  await assert.rejects(correctSynb0({ ...base, assets: missing }), /fold3\.onnx is missing/);
  const { infer: __, ...noInfer } = runtime;
  await assert.rejects(correctSynb0({ ...base, runtime: noInfer }), /runtime has no infer/);
});

test('the outputs keep the SyN-SDC names and add the synthetic b0', () => {
  const names = outputNames('sub-01_ses-1_dir-AP_dwi.nii.gz');
  assert.equal(names.image, 'sub-01_ses-1_dir-AP_desc-sdc_dwi.nii.gz');
  assert.equal(names.field, 'sub-01_ses-1_dir-AP_desc-preproc_fieldmap.nii.gz');
  assert.equal(names.synthetic, 'sub-01_ses-1_dir-AP_desc-synb0_dwiref.nii.gz');
});
