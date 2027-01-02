import assert from 'node:assert/strict';
import test from 'node:test';
import {
  f32ToF16,
  f16ToF32,
  f16round,
  float32ArrayToFloat16,
  float16ArrayToFloat32,
  sigmoid,
  softmaxChannels,
  softmaxClass,
  argmaxLabelsFromChannels,
  splitLabelsByClassMap,
  checkLogits,
  zScoreNormalize,
  normalizeInMask,
  normalizeCT,
  p99Normalize,
  windowStarts,
  windows,
  gaussianWeights,
  mirrorCombinations,
  flipChannelTile3D,
  nonzeroMask,
  runInferencePipeline,
  runRegionInferencePipeline,
  runMulticlassInferencePipeline,
} from '../src/index.js';

test('IEEE-754 float16 encoding, decoding, and round-to-nearest-even', () => {
  const cases = [0, -0, 1, -1, 1.5, 65504, 2 ** -14, 2 ** -24, 0.33333334, Infinity, -Infinity];
  for (const x of cases) {
    const bits = f32ToF16(x);
    const decoded = f16ToF32(bits);
    assert.equal(Object.is(decoded, f16round(x)), true, `mismatch on ${x}: decoded=${decoded}, f16round=${f16round(x)}`);
  }
  assert.ok(Number.isNaN(f16ToF32(f32ToF16(Number.NaN))));
  assert.equal(f32ToF16(100000), 0x7c00);

  const src = new Float32Array([0.5, -2.25, 10]);
  const rt = float16ArrayToFloat32(float32ArrayToFloat16(src));
  assert.deepEqual([...rt], [0.5, -2.25, 10]);
});

test('activations, normalization, and nnU-Net window/mirror/nonzeroMask helpers', () => {
  const sig = sigmoid(new Float32Array([0, 10, -10]));
  assert.ok(Math.abs(sig[0] - 0.5) < 1e-6);
  assert.ok(sig[1] > 0.9999 && sig[2] < 0.0001);

  // 2 channels, 3 voxels
  const logits = new Float32Array([1, 5, 0, 3, 1, 2]);
  const probs = softmaxChannels(logits, 2);
  const c1 = softmaxClass(logits, 2, 3, 1);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(probs[i] + probs[3 + i] - 1) < 1e-6);
    assert.ok(Math.abs(probs[3 + i] - c1[i]) < 1e-6);
  }
  const labels = argmaxLabelsFromChannels(probs, 2, [0, 7]);
  assert.deepEqual([...labels], [7, 0, 7]);
  const split = splitLabelsByClassMap(labels, [{ stage: 'lesion', labels: [7] }]);
  assert.deepEqual([...split.lesion], [1, 0, 1]);

  assert.throws(() => checkLogits(new Float32Array([0, 0, 0])), /same score/);
  assert.throws(() => checkLogits(new Float32Array([1, Number.NaN])), /non-finite/);
  checkLogits(logits);

  const norm = zScoreNormalize(new Float32Array([2, 4, 6, 8]));
  const mean = norm.reduce((s, v) => s + v, 0) / norm.length;
  assert.ok(Math.abs(mean) < 1e-6);

  const masked = normalizeInMask(new Float32Array([100, 2, 4, 6]), new Uint8Array([0, 1, 1, 1]), { float32: true });
  assert.equal(masked[0], 0);
  assert.ok(Math.abs(masked[2]) < 1e-6);

  const ct = normalizeCT(new Float32Array([-2000, 0, 2000]), { percentile_00_5: -100, percentile_99_5: 100, mean: 0, std: 50 });
  assert.deepEqual([...ct], [-2, 0, 2]);

  const { data: p99 } = p99Normalize(new Float32Array([0, 1, 2, 3, 10]));
  assert.ok(p99[0] === 0 && p99[4] === 1);

  assert.deepEqual(windowStarts(10, 4, 0.5), [0, 2, 4, 6]);
  assert.equal(windows([8, 8, 8], [4, 4, 4], 0.5).length, 27);
  const gw = gaussianWeights([4, 4, 4], { f16Scale: 10 });
  assert.ok(gw.every((v) => v > 0));
  assert.deepEqual(mirrorCombinations([0, 1]), [[0], [1], [0, 1]]);

  const tile = Float32Array.from({ length: 16 }, (_, i) => i);
  const flipped = flipChannelTile3D(tile, 2, [2, 2, 2], [0, 2]);
  const restored = flipChannelTile3D(flipped, 2, [2, 2, 2], [0, 2]);
  assert.deepEqual([...restored], [...tile]);

  // Hollow 5x5x5 shell should fill its interior voxel
  const shell = new Float32Array(125);
  for (let z = 1; z <= 3; z += 1) {
    for (let y = 1; y <= 3; y += 1) {
      for (let x = 1; x <= 3; x += 1) {
        if (!(x === 2 && y === 2 && z === 2)) shell[(z * 5 + y) * 5 + x] = 1;
      }
    }
  }
  const filled = nonzeroMask([shell], [5, 5, 5]);
  assert.equal(filled[(2 * 5 + 2) * 5 + 2], 1);
});

test('3D sliding-window binary, region, and multiclass inference pipelines with TTA', async () => {
  const dims = [6, 6, 6];
  const n = 216;
  const vol = new Float32Array(n);
  for (let z = 2; z <= 4; z += 1) {
    for (let y = 2; y <= 4; y += 1) {
      for (let x = 2; x <= 4; x += 1) {
        vol[x + y * 6 + z * 36] = 5;
      }
    }
  }

  // Binary pipeline with TTA=true on identity logit model (logits = patch * 2)
  const bin = await runInferencePipeline(
    { data: vol, dims, patchSize: [4, 4, 4] },
    (patch) => Float32Array.from(patch, (v) => v * 2),
    { overlap: 0.5, threshold: 0.5, minComponentSize: 2, testTimeAugmentation: true, normalizeInput: true },
  );
  assert.deepEqual(bin.dims, dims);
  let fg = 0;
  for (let i = 0; i < n; i += 1) if (bin.labels[i]) fg += 1;
  assert.equal(fg, 27);

  // Region pipeline with 2 channels
  const reg = await runRegionInferencePipeline(
    { data: vol, dims, patchSize: [4, 4, 4] },
    (patch) => {
      const out = new Float32Array(patch.length * 2);
      for (let i = 0; i < patch.length; i += 1) {
        out[i] = patch[i] * 2;
        out[patch.length + i] = -patch[i] * 2;
      }
      return out;
    },
    { channelCount: 2, overlap: 0.5, minComponentSize: 2, normalizeInput: true },
  );
  assert.equal(reg.regions.length, 2);
  assert.equal(reg.regions[0].labels.reduce((s, v) => s + v, 0), 27);
  assert.equal(reg.regions[1].labels.reduce((s, v) => s + v, 0), n - 27);

  // Multiclass pipeline with custom labels [0, 9]
  const multi = await runMulticlassInferencePipeline(
    { data: vol, dims, patchSize: [4, 4, 4] },
    (patch) => {
      const out = new Float32Array(patch.length * 2);
      for (let i = 0; i < patch.length; i += 1) {
        out[i] = -patch[i];
        out[patch.length + i] = patch[i];
      }
      return out;
    },
    { channelCount: 2, classLabels: [0, 9], overlap: 0.5, normalizeInput: true },
  );
  let count9 = 0;
  for (let i = 0; i < n; i += 1) if (multi.labels[i] === 9) count9 += 1;
  assert.equal(count9, 27);
});
