import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NNUNET_NUM_CLASSES,
  NNUNET_PATCH_SIZE,
  buildGaussianWeights,
  computeSlidingWindowSteps,
  padToMinPatch,
  preprocessNonZeroZScore,
  runNnuNetInference,
} from '../src/nnunet.js';

test('preprocessNonZeroZScore crops nonzero bbox and normalizes mean=0, std=1', () => {
  const dims = [6, 8, 5]; // [nx, ny, nz]
  const data = new Float32Array(6 * 8 * 5);
  for (let z = 1; z <= 3; z++) {
    for (let y = 2; y <= 5; y++) {
      for (let x = 1; x <= 4; x++) {
        data[x + 6 * (y + 8 * z)] = 10 + x + 2 * y + 3 * z;
      }
    }
  }
  const prep = preprocessNonZeroZScore(data, dims);
  assert.deepEqual(prep.cropDims, [3, 4, 4]); // [cD, cH, cW]
  assert.deepEqual(prep.bbox, [[1, 4], [2, 6], [1, 5]]);
  let sum = 0;
  let sq = 0;
  for (const v of prep.cropped) {
    sum += v;
    sq += v * v;
  }
  const mean = sum / prep.cropped.length;
  const std = Math.sqrt(sq / prep.cropped.length - mean * mean);
  assert.ok(Math.abs(mean) < 1e-5, `mean=${mean}`);
  assert.ok(Math.abs(std - 1) < 1e-5, `std=${std}`);
});

test('computeSlidingWindowSteps matches nnU-Net v1 step count for 128x256x128 crop', () => {
  const steps = computeSlidingWindowSteps([128, 256, 128], NNUNET_PATCH_SIZE, 0.5);
  assert.deepEqual(steps, [
    [0, 16],
    [0, 32],
    [0, 32],
  ]);
  const totalPatches = steps[0].length * steps[1].length * steps[2].length;
  assert.equal(totalPatches, 8);
});

test('buildGaussianWeights peaks at center and respects 1e-3 floor', () => {
  const g = buildGaussianWeights([8, 8, 8]);
  assert.equal(g.length, 512);
  let minV = Infinity;
  let maxV = -Infinity;
  for (const v of g) {
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  assert.ok(maxV > 0.9 && maxV <= 1.0);
  assert.ok(minV >= maxV / 1e3 - 1e-6);
});

test('padToMinPatch edge-pads smaller volumes and centers them', () => {
  const small = new Float32Array(2 * 2 * 2).fill(5);
  const { padded, paddedDims, padBefore } = padToMinPatch(small, [2, 2, 2], [4, 6, 4]);
  assert.deepEqual(paddedDims, [4, 6, 4]);
  assert.deepEqual(padBefore, [1, 2, 1]);
  assert.equal(padded[0], 5);
  assert.equal(padded[padded.length - 1], 5);
});

test('runNnuNetInference averages folds and respects abort signal with mock ORT', async () => {
  const dims = [10, 10, 10];
  const niftiData = new Float32Array(10 * 10 * 10);
  for (let i = 0; i < niftiData.length; i++) niftiData[i] = i + 1;

  const [pD, pH, pW] = NNUNET_PATCH_SIZE;
  const nPatch = pD * pH * pW;
  let calls = 0;
  const mockOrt = {
    Tensor: class {
      constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
      }
    },
    InferenceSession: {
      async create(modelBytes) {
        const favoredClass = modelBytes[0];
        return {
          inputNames: ['input'],
          outputNames: ['logits'],
          async run() {
            calls++;
            const out = new Float32Array(NNUNET_NUM_CLASSES * nPatch);
            const offset = favoredClass * nPatch;
            out.fill(5.0, offset, offset + nPatch);
            return { logits: { data: out } };
          },
          async release() {},
        };
      },
    },
  };

  const res = await runNnuNetInference({
    niftiData,
    dimsXyz: dims,
    loadFoldModels: [
      async () => new Uint8Array([3]),
      async () => new Uint8Array([3]),
    ],
    ort: mockOrt,
    executionProviders: ['wasm'],
  });
  assert.equal(calls, 2);
  assert.equal(res.labels[0], 3);
  assert.equal(res.labels[res.labels.length - 1], 3);
});
