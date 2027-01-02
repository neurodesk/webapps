import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PATCH_SIZE,
  DEFAULT_STEP_SIZE,
  DEFAULT_THRESHOLD,
  MAX_VOXELS,
  accumulatePatch,
  applyBinaryMask,
  buildAxisReflectMap,
  buildSinePatchWeights,
  extractPatch,
  planPatches,
  quantileNormalizePatchInPlace,
  segmentVessels,
  thresholdProbabilities,
  validatePatchConfig,
  validatePatchOutput,
} from '../src/pipeline.js';
import {
  compareVesselPredictions,
  formatMetricNumber,
  measureVessels,
  spacingMmFromHeader,
  vesselsCsv,
  vesselsJson,
  writeBinaryMaskNifti,
  writeProbabilityNifti,
} from '../src/results.js';
import { DEFAULT_MODALITY, MODALITIES, MODELS, modelById } from '../src/models.js';
import { parseNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti';

function makeHeaderBytes([nx, ny, nz], [sx, sy, sz] = [0.5, 0.5, 0.7], { littleEndian = true, xyztUnits = 2 } = {}) {
  const buf = new ArrayBuffer(352);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  dv.setInt32(0, 348, littleEndian);
  dv.setInt16(40, 3, littleEndian);
  dv.setInt16(42, nx, littleEndian);
  dv.setInt16(44, ny, littleEndian);
  dv.setInt16(46, nz, littleEndian);
  dv.setInt16(48, 1, littleEndian);
  dv.setInt16(70, 16, littleEndian);
  dv.setInt16(72, 32, littleEndian);
  dv.setFloat32(76, 1, littleEndian);
  dv.setFloat32(80, sx, littleEndian);
  dv.setFloat32(84, sy, littleEndian);
  dv.setFloat32(88, sz, littleEndian);
  dv.setFloat32(108, 352, littleEndian);
  dv.setFloat32(112, 1, littleEndian);
  dv.setUint8(123, xyztUnits);
  dv.setInt16(252, 1, littleEndian);
  dv.setInt16(254, 1, littleEndian);
  dv.setFloat32(280, sx, littleEndian);
  dv.setFloat32(300, sy, littleEndian);
  dv.setFloat32(320, sz, littleEndian);
  u8.set([0x6e, 0x2b, 0x31, 0x00], 344);
  return buf;
}

test('validatePatchConfig enforces 5-level UNet divisibility and even stride', () => {
  assert.deepEqual(validatePatchConfig(64, 32), { patchSize: 64, stepSize: 32, redundancy: 8 });
  assert.deepEqual(validatePatchConfig(128, 32), { patchSize: 128, stepSize: 32, redundancy: 64 });
  assert.deepEqual(validatePatchConfig(64, 64), { patchSize: 64, stepSize: 64, redundancy: 1 });
  assert.throws(() => validatePatchConfig(24, 12), RangeError);
  assert.throws(() => validatePatchConfig(70, 35), RangeError);
  assert.throws(() => validatePatchConfig(64, 24), RangeError);
});

test('buildAxisReflectMap mirrors PyTorch F.pad reflect and small-axis zero padding', () => {
  const large = buildAxisReflectMap(6, 4);
  assert.equal(large.baseSize, 6);
  assert.equal(large.paddedSize, 14);
  assert.deepEqual(Array.from(large.map), [4, 3, 2, 1, 0, 1, 2, 3, 4, 5, 4, 3, 2, 1]);

  const small = buildAxisReflectMap(3, 4);
  assert.equal(small.baseSize, 5);
  assert.equal(small.paddedSize, 13);
  assert.deepEqual(Array.from(small.map), [-1, -1, 2, 1, 0, 1, 2, -1, -1, -1, 2, 1, 0]);
});

test('planPatches covers every native voxel with exact uniform redundancy and prunes dead patches', () => {
  const dims = [96, 80, 48];
  const patchSize = 64;
  const stepSize = 32;
  const patches = planPatches(dims, patchSize, stepSize);
  const hits = new Int32Array(dims[0] * dims[1] * dims[2]);
  const plane = dims[0] * dims[1];

  for (const [ox, oy, oz] of patches) {
    let touchesNative = false;
    const pxStart = Math.max(0, patchSize - ox);
    const pxEnd = Math.min(patchSize, patchSize + dims[0] - ox);
    const pyStart = Math.max(0, patchSize - oy);
    const pyEnd = Math.min(patchSize, patchSize + dims[1] - oy);
    const pzStart = Math.max(0, patchSize - oz);
    const pzEnd = Math.min(patchSize, patchSize + dims[2] - oz);
    for (let px = pxStart; px < pxEnd; px++) {
      const vx = ox + px - patchSize;
      for (let py = pyStart; py < pyEnd; py++) {
        const vy = oy + py - patchSize;
        for (let pz = pzStart; pz < pzEnd; pz++) {
          const vz = oz + pz - patchSize;
          hits[vx + vy * dims[0] + vz * plane] += 1;
          touchesNative = true;
        }
      }
    }
    assert.equal(touchesNative, true, 'no planned patch should fall entirely in padding');
  }

  const expectedRedundancy = (patchSize / stepSize) ** 3;
  for (let i = 0; i < hits.length; i++) {
    assert.equal(hits[i], expectedRedundancy, `voxel ${i} hit ${hits[i]} times, expected ${expectedRedundancy}`);
  }
});

test('extractPatch and accumulatePatch preserve exact NIfTI (X,Y,Z) to C-order axis alignment', () => {
  const dims = [40, 36, 32];
  const [nx, ny, nz] = dims;
  const niftiData = new Float32Array(nx * ny * nz);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        niftiData[x + y * nx + z * nx * ny] = (x + 1) * 0.01 + (y + 1) * 0.0002 + (z + 1) * 0.000003;
      }
    }
  }

  const patchSize = 32;
  const stepSize = 32;
  const axisMaps = dims.map((d) => buildAxisReflectMap(d, patchSize));
  const patches = planPatches(dims, patchSize, stepSize);
  const out = new Float32Array(niftiData.length);

  for (const origin of patches) {
    const patch = extractPatch(niftiData, dims, axisMaps, origin, patchSize);
    accumulatePatch(patch, null, origin, patchSize, out, dims);
  }

  let maxErr = 0;
  for (let i = 0; i < niftiData.length; i++) {
    const err = Math.abs(out[i] - niftiData[i]);
    if (err > maxErr) maxErr = err;
  }
  assert.ok(maxErr < 1e-6, `round-trip axis alignment error ${maxErr} exceeds 1e-6`);
});

test('buildSinePatchWeights matches upstream separable sine profile', () => {
  const p = 32;
  const w = buildSinePatchWeights(p);
  assert.equal(w.length, p * p * p);
  const expectedCorner = Math.sin(0.5) ** 3;
  assert.ok(Math.abs(w[0] - expectedCorner) < 1e-6);
  assert.ok(Math.abs(w[w.length - 1] - expectedCorner) < 1e-6);
  const centerIdx = ((p / 2) * p + p / 2) * p + p / 2;
  assert.ok(Math.abs(w[centerIdx] - 1.0) < 1e-6);
  const oppositeX = ((p - 1) * p + 0) * p + 0;
  assert.ok(Math.abs(w[oppositeX] - w[0]) < 1e-6);
});

test('quantileNormalizePatchInPlace rescales non-zero 1st-99th percentiles without clipping and flags constant/empty patches', () => {
  const zeros = new Float32Array(64);
  assert.equal(quantileNormalizePatchInPlace(zeros), false);
  assert.equal(zeros.every((v) => v === 0), true);

  const constant = new Float32Array(64).fill(42);
  assert.equal(quantileNormalizePatchInPlace(constant), false);

  const patch = new Float32Array(1201);
  for (let i = 0; i < 1000; i++) patch[200 + i] = 10 + i;
  patch[1200] = 5000;
  assert.equal(quantileNormalizePatchInPlace(patch), true);
  assert.ok(patch[1200] > 4.0, `expected unclipped outlier > 4, got ${patch[1200]}`);
  assert.ok(patch[0] < 0, `expected background 0 shifted below 0, got ${patch[0]}`);
  assert.ok(Math.abs(patch[210] - 0.0) < 0.02);
  assert.ok(Math.abs(patch[1190] - 1.0) < 0.02);
});

test('segmentVessels skips constant patches with zero vessels, disables weights on 1x grids, and rejects bad model output', async () => {
  const dims = [32, 32, 32];
  const n = dims[0] * dims[1] * dims[2];

  // Constant non-zero volume (e.g. filled microscopy background) must produce zero vessels
  let calls = 0;
  const constantRes = await segmentVessels({
    data: new Float32Array(n).fill(42),
    dimsXYZ: dims,
    patchSize: 32,
    stepSize: 32,
    useWeights: true,
    runModel: async () => {
      calls++;
      return new Float32Array(n).fill(0.95);
    },
  });
  assert.equal(calls, 0, 'constant patches must not be sent unnormalized to the network');
  assert.equal(constantRes.skippedConstantPatches, 1);
  assert.equal(constantRes.useWeights, false, 'sine weights must not attenuate 1x non-overlapping patches');
  assert.equal(constantRes.binaryMask.reduce((acc, v) => acc + v, 0), 0);

  // Invalid model output length and NaN values must throw to trigger WebGPU->CPU fallback
  const varied = new Float32Array(n);
  for (let i = 0; i < n; i++) varied[i] = (i % 100) + 1;
  assert.throws(() => validatePatchOutput(new Float32Array(8), n), /expected 32768/);
  await assert.rejects(
    segmentVessels({
      data: varied,
      dimsXYZ: dims,
      patchSize: 32,
      stepSize: 32,
      runModel: async () => new Float32Array(8),
    }),
    /expected 32768/,
  );
  await assert.rejects(
    segmentVessels({
      data: varied,
      dimsXYZ: dims,
      patchSize: 32,
      stepSize: 32,
      runModel: async () => new Float32Array(n).fill(Number.NaN),
    }),
    /non-finite/,
  );
});

test('segmentVessels runs sliding-window inference, sanitizes NaNs, applies ROI mask, and respects AbortSignal', async () => {
  const dims = [32, 32, 32];
  const n = dims[0] * dims[1] * dims[2];
  const data = new Float32Array(n);
  const mask = new Uint8Array(n);
  for (let z = 0; z < 32; z++) {
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const idx = x + y * 32 + z * 1024;
        const r2 = (x - 16) ** 2 + (y - 16) ** 2;
        data[idx] = r2 <= 9 ? 1000 : 100;
        mask[idx] = z >= 8 && z < 24 ? 1 : 0;
      }
    }
  }
  data[0] = Number.NaN;
  data[1] = Number.POSITIVE_INFINITY;

  const mockRunner = async (patch) => {
    const out = new Float32Array(patch.length);
    for (let i = 0; i < patch.length; i++) {
      out[i] = patch[i] > 0.5 ? 0.9 : 0.05;
    }
    return out;
  };

  const res = await segmentVessels({
    data,
    dimsXYZ: dims,
    maskData: mask,
    patchSize: 32,
    stepSize: 32,
    threshold: DEFAULT_THRESHOLD,
    useWeights: false,
    runModel: mockRunner,
  });

  assert.equal(res.nonFiniteReplaced, 2);
  assert.equal(res.patches, 1);
  assert.equal(res.roiVoxels, 32 * 32 * 16);
  assert.equal(res.probabilities[16 + 16 * 32 + 2 * 1024], 0);
  assert.equal(res.binaryMask[16 + 16 * 32 + 2 * 1024], 0);
  assert.ok(res.probabilities[16 + 16 * 32 + 16 * 1024] > 0.8);
  assert.equal(res.binaryMask[16 + 16 * 32 + 16 * 1024], 1);

  const roiSummary = measureVessels(res.probabilities, res.binaryMask, [1, 1, 1], DEFAULT_THRESHOLD, { roiVoxels: res.roiVoxels });
  assert.equal(roiSummary.masked, true);
  assert.equal(roiSummary.evaluatedVoxels, res.roiVoxels);
  assert.equal(roiSummary.totalVoxels, n);
  assert.ok(Math.abs(roiSummary.vesselFraction - roiSummary.vesselVoxels / res.roiVoxels) < 1e-12);
  const roiCsv = vesselsCsv(roiSummary, { scanName: 'roi_test', modality: 'TOF', patchSize: 32, stepSize: 32 });
  assert.ok(roiCsv.includes(',true,') && roiCsv.includes(`,${res.roiVoxels},${n},`));

  const ac = new AbortController();
  ac.abort(new Error('cancelled'));
  await assert.rejects(
    segmentVessels({ data, dimsXYZ: dims, patchSize: 32, stepSize: 32, runModel: mockRunner, signal: ac.signal }),
    /cancelled/,
  );

  await assert.rejects(
    segmentVessels({ data: new Float32Array(1), dimsXYZ: [500, 500, 500], runModel: mockRunner }),
    new RegExp(MAX_VOXELS.toLocaleString()),
  );
});

test('spacingMmFromHeader, big-endian NIfTI writers, and microscopy precision work accurately', () => {
  const dims = [8, 8, 8];
  const leMmHeader = makeHeaderBytes(dims, [0.46875, 0.46875, 0.7], { littleEndian: true, xyztUnits: 2 });
  const leUmHeader = makeHeaderBytes(dims, [20, 20, 20], { littleEndian: true, xyztUnits: 3 });
  const beMmHeader = makeHeaderBytes(dims, [0.5, 0.5, 1.0], { littleEndian: false, xyztUnits: 2 });

  const mmSpacing = spacingMmFromHeader(leMmHeader);
  assert.ok(Math.abs(mmSpacing[0] - 0.46875) < 1e-6);
  assert.ok(Math.abs(mmSpacing[2] - 0.7) < 1e-6);

  const umSpacing = spacingMmFromHeader(leUmHeader);
  assert.ok(Math.abs(umSpacing[0] - 0.02) < 1e-6, `20 um should convert to 0.02 mm, got ${umSpacing[0]}`);

  const beSpacing = spacingMmFromHeader(beMmHeader);
  assert.deepEqual(beSpacing, [0.5, 0.5, 1.0]);

  // Verify big-endian NIfTI writers keep big-endian intent_code, cal_max, cal_min
  const probs = new Float32Array(512);
  for (let i = 0; i < 64; i++) probs[i] = 0.8;
  for (let i = 64; i < 512; i++) probs[i] = 0.1;
  const mask = thresholdProbabilities(probs, 0.3);

  const beProb = writeProbabilityNifti(probs, dims, beMmHeader, 'TOF');
  const beProbDv = new DataView(beProb.buffer, beProb.byteOffset, beProb.byteLength);
  assert.equal(beProbDv.getInt32(0, false), 348);
  assert.equal(beProbDv.getInt16(68, false), 1001);
  assert.equal(beProbDv.getFloat32(124, false), 1);
  assert.equal(beProbDv.getFloat32(128, false), 0);

  const beBin = writeBinaryMaskNifti(mask, dims, beMmHeader, 'TOF', 0.3);
  const beBinDv = new DataView(beBin.buffer, beBin.byteOffset, beBin.byteLength);
  assert.equal(beBinDv.getInt32(0, false), 348);
  assert.equal(beBinDv.getInt16(68, false), 1002);
  assert.equal(beBinDv.getFloat32(124, false), 1);

  // Verify 20 um microscopy volume retains full precision instead of rounding to 0.0000 mL
  const microSummary = measureVessels(probs, mask, umSpacing, 0.3);
  const expectedMm3 = 64 * 0.02 * 0.02 * 0.02; // 0.000512 mm^3
  assert.ok(Math.abs(microSummary.vesselVolumeMm3 - expectedMm3) < 1e-12);
  assert.ok(Math.abs(microSummary.vesselVolumeMl - expectedMm3 / 1000) < 1e-15);
  const microCsv = vesselsCsv(microSummary, { scanName: 'oct_scan', modality: 'OCT', patchSize: DEFAULT_PATCH_SIZE, stepSize: DEFAULT_STEP_SIZE });
  assert.ok(microCsv.includes('0.000512'), `CSV should keep micron volume precision: ${microCsv}`);
  assert.equal(formatMetricNumber(0.008968, 4, 6), '0.008968');

  const parsedJson = JSON.parse(
    vesselsJson(
      microSummary,
      { scanName: 'oct_scan', modality: 'OCT', patchSize: DEFAULT_PATCH_SIZE, stepSize: DEFAULT_STEP_SIZE, dims, spacingMm: umSpacing },
      { backend: 'wasm', masked: false, threshold: 0.3 },
    ),
  );
  assert.equal(parsedJson.modality, 'OCT');
  assert.ok(Math.abs(parsedJson.metrics.vesselVolumeMm3 - expectedMm3) < 1e-12);
  assert.equal(parsedJson.provenance.backend, 'wasm');

  // Verify little-endian round-trip and parity metrics
  const masked = applyBinaryMask(probs, mask);
  assert.ok(Math.abs(masked[0] - 0.8) < 1e-6);
  assert.equal(masked[64], 0);
  const leProb = writeProbabilityNifti(probs, dims, leMmHeader, 'TOF');
  const parsedProb = parseNiftiVolume(leProb.buffer.slice(leProb.byteOffset, leProb.byteOffset + leProb.byteLength));
  assert.deepEqual(parsedProb.dims.slice(0, 3), dims);
  assert.ok(Math.abs(parsedProb.imageData[0] - 0.8) < 1e-6);

  const refProbs = new Float32Array(probs);
  refProbs[63] = 0.2;
  const cmp = compareVesselPredictions(probs, refProbs, 0.3);
  assert.ok(Math.abs(cmp.dice - (2 * 63) / (64 + 63)) < 1e-5);
  assert.ok(cmp.pearsonR > 0.99);
});

test('model catalog exposes all 5 pinned VesSynth modalities', () => {
  assert.equal(DEFAULT_MODALITY, 'TOF');
  assert.deepEqual(MODALITIES, ['TOF', 'T2star', 'HiPCT', 'OCT', 'fibers']);
  assert.equal(MODELS.length, 5);
  for (const id of MODALITIES) {
    const model = modelById(id);
    assert.match(model.sha256, /^[0-9a-f]{64}$/);
    assert.match(model.url, /^https:\/\/huggingface\.co\/datasets\/neurodeskorg\/webapps\/resolve\/[0-9a-f]{40}\/vessynth\/models\/vessynth-/);
    assert.ok(model.bytes > 50_000_000);
  }
  assert.throws(() => modelById('unknown'), /no model for modality/);
});
