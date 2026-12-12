import assert from 'node:assert/strict';
import test from 'node:test';
import { invertAffine4x4 } from '@neurodesk/dental-core';
import { validateDentalSegOptions } from '../src/config.js';
import {
  buildBinaryMaskForStlClass,
  buildDentalSegCsv,
  buildDentalSegReportJson,
  buildGaussianImportance3d,
  computeCanonicalRasOrientation,
  computeSlidingSteps,
  f16ToF32,
  f32ToF16,
  modelOrderToRas,
  normalizeCtVolumeInPlace,
  rasToModelOrder,
  reorientToCanonicalRas,
  resampleNearestLabels3d,
  resampleTrilinear3d,
  restoreFromCanonicalRas,
  runDentalSegmentatorPipeline,
} from '../src/core/dentalSegmentator.js';

test('DentalSegmentator canonical RAS reorientation + transpose_forward [1,0,2] round-trips exactly across flipped & permuted affines', () => {
  // LPS-flipped + permuted affine (X = -A, Y = +S, Z = -R)
  const dims = [5, 6, 4];
  const affine = [
    0, 0, -0.5, 10,
    -0.4, 0, 0, 20,
    0, 0.3, 0, -5,
    0, 0, 0, 1,
  ];
  const data = new Int16Array(5 * 6 * 4);
  for (let i = 0; i < data.length; i++) data[i] = i % 6;
  const vol = { dims, affine, invAffine: invertAffine4x4(affine), data, voxelVolumeMm3: 0.5 * 0.4 * 0.3 };

  const orient = computeCanonicalRasOrientation(affine);
  assert.equal(orient.identity, false);
  const ras = reorientToCanonicalRas(vol);
  assert.deepEqual(ras.dims, [4, 5, 6]); // [nR=nz, nA=nx, nS=ny]
  assert.deepEqual(ras.spacing.map((s) => Math.round(s * 10)), [5, 4, 3]);

  const mod = rasToModelOrder(ras.data, ras.dims);
  assert.deepEqual(mod.shape, [5, 6, 4]); // [nA, nS, nR]
  const backRas = modelOrderToRas(Uint8Array.from(mod.data), mod.shape);
  const restored = restoreFromCanonicalRas(backRas, ras.dims, dims, ras.orient);
  for (let i = 0; i < data.length; i++) {
    assert.equal(restored[i], data[i], `mismatch at voxel ${i}`);
  }
});

test('DentalSegmentator CTNormalization, f16 LUT, resampling, and multi-patch Gaussian sliding-window pipeline preserve exact classes', async () => {
  // Float16 round-trip accuracy
  for (const x of [0, -1.5, 3.25, 12.75, -0.001, 42.5]) {
    assert.ok(Math.abs(f16ToF32(f32ToF16(x)) - x) < 0.02, `f16 round-trip ${x}`);
  }

  // CTNormalization clamping
  const ct = new Float32Array([-1000, -208, 1178.261474609375, 3070, 9999]);
  normalizeCtVolumeInPlace(ct);
  assert.ok(Math.abs(ct[0] - ct[1]) < 1e-6);
  assert.ok(Math.abs(ct[2]) < 1e-4);
  assert.ok(Math.abs(ct[3] - ct[4]) < 1e-6);

  // Resampling round-trip
  const src = new Float32Array(4 * 4 * 4).fill(500);
  const res = resampleTrilinear3d(src, [4, 4, 4], [8, 6, 5]);
  assert.equal(res.length, 8 * 6 * 5);
  assert.ok(Math.abs(res[100] - 500) < 1e-3);
  const lbl = new Uint8Array(8 * 6 * 5).fill(3);
  const lblBack = resampleNearestLabels3d(lbl, [8, 6, 5], [4, 4, 4]);
  assert.equal(lblBack.length, 64);
  assert.equal(lblBack[0], 3);

  // Gaussian importance & sliding steps
  const g = buildGaussianImportance3d([8, 8, 8]);
  assert.ok(g[4 * 64 + 4 * 8 + 4] > g[0]);
  assert.deepEqual(computeSlidingSteps(20, 12, 0.5), [0, 4, 8]);

  // End-to-end multi-patch pipeline with deterministic mock patch runner:
  // Upper half (S > mid) -> intensity 2500 (class 3: Upper Teeth); lower half (S <= mid) -> intensity 1500 (class 4: Lower Teeth)
  const dims = [16, 16, 16];
  const affine = [0.5, 0, 0, -4, 0, 0.5, 0, -4, 0, 0, 0.5, -4, 0, 0, 0, 1];
  const data = new Int16Array(16 * 16 * 16).fill(-900);
  for (let k = 2; k <= 13; k++) {
    for (let j = 4; j <= 11; j++) {
      for (let i = 4; i <= 11; i++) {
        data[i + j * 16 + k * 256] = k >= 8 ? 2500 : 1500;
      }
    }
  }
  const vol = { dims, affine, invAffine: invertAffine4x4(affine), data, voxelVolumeMm3: 0.125 };

  const mockRunner = async (patchBuf, patchShape) => {
    const n = patchShape[0] * patchShape[1] * patchShape[2];
    const logits = new Float32Array(6 * n);
    // Threshold normalized HU: > 1.5 -> class 3 (Upper Teeth), > 0.2 -> class 4 (Lower Teeth), else bg (0)
    for (let i = 0; i < n; i++) {
      const v = patchBuf[i];
      const cls = v > 1.3 ? 3 : v > 0.2 ? 4 : 0;
      logits[cls * n + i] = 8.0;
    }
    return logits;
  };

  const result = await runDentalSegmentatorPipeline(vol, mockRunner, {
    stepSize: 0.5,
    patchShape: [12, 12, 12],
    targetSpacing: [0.5, 0.5, 0.5],
  });

  assert.ok(result.patchCount >= 8, `expected multi-patch run, got ${result.patchCount}`);
  assert.equal(result.detectedClasses, 2);
  const up = result.structures.find((s) => s.id === 3);
  const lo = result.structures.find((s) => s.id === 4);
  assert.ok(up.voxelCount > 300 && lo.voxelCount > 300);
  assert.ok(up.centroidRasMm[2] > lo.centroidRasMm[2], 'Upper Teeth must lie superior to Lower Teeth');
  assert.equal(result.warnings.length, 0);

  const teethMask = buildBinaryMaskForStlClass(result.labels, 'teeth');
  assert.ok(teethMask && teethMask.length === vol.data.length);
  assert.equal(buildBinaryMaskForStlClass(result.labels, 'none'), null);

  const json = JSON.parse(buildDentalSegReportJson(result));
  assert.equal(json.researchOnly, true);
  assert.equal(json.structures.length, 5);
  const csv = buildDentalSegCsv(result);
  assert.match(csv, /3,upper-teeth,"Upper Teeth"/);

  assert.throws(() => validateDentalSegOptions({ stepSize: 0.2 }), /stepSize/);
  assert.throws(() => validateDentalSegOptions({ backend: 'metal' }), /backend/);
  assert.throws(() => validateDentalSegOptions({ exportStlClass: 'bad' }), /exportStlClass/);
});
