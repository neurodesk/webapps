import assert from 'node:assert/strict';
import test from 'node:test';
import { invertAffine4x4, maskToBinaryStl } from '@neurodesk/dental-core';
import { validateDentalSegOptions } from '../src/config.js';
import {
  buildBinaryMaskForStlClass,
  buildDentalSegCsv,
  buildDentalSegReportJson,
  buildGaussianImportance3d,
  computeCanonicalRasOrientation,
  computeSlidingSteps,
  detectAnisotropicAxis,
  f16ToF32,
  f32ToF16,
  modelOrderToRas,
  normalizeCtVolumeInPlace,
  rasToModelOrder,
  reorientToCanonicalRas,
  resampleNearestLabels3d,
  resampleTrilinear3d,
  resampleVolumeNnUnet,
  restoreFromCanonicalRas,
  restoreLogitsToLabels3d,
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

test('DentalSegmentator SVD polar orientation, nnU-Net resampling/order, zero-padding, linear logit restoration, and valid binary STL', async () => {
  // 1. Sheared affine matches NiBabel >= 5.4 SVD polar decomposition
  const shearedAffine = [
    0.719846, -1.002711, 0.300532, 0,
    0.604023, 0.464033, 0.904880, 0,
    -0.342020, 0.171010, 0.768683, 0,
    0, 0, 0, 1,
  ];
  const shearedOrient = computeCanonicalRasOrientation(shearedAffine);
  assert.deepEqual(shearedOrient.invPerm, [1, 0, 2]);
  assert.deepEqual(shearedOrient.flip, [true, false, false]);

  // 2. Voxel-center skimage.transform.resize coordinates: [0, 10] from len 2 -> 4 yields [0, 2.5, 7.5, 10]
  const lin = resampleTrilinear3d(new Float32Array([0, 10]), [1, 1, 2], [1, 1, 4]);
  assert.deepEqual(Array.from(lin).map((v) => Math.round(v * 100) / 100), [0, 2.5, 7.5, 10]);

  // Reducing length 5 -> 1 picks center voxel (index 2), not first voxel (index 0)
  const center1 = resampleVolumeNnUnet(new Float32Array([10, 20, 30, 40, 50]), [1, 1, 5], [1, 1, 1], { order: 3 });
  assert.ok(Math.abs(center1[0] - 30) < 1e-4, `expected center 30, got ${center1[0]}`);

  // Cubic B-spline with nearest-edge spline extension & skimage [min, max] output clipping:
  // [0, 0, 10, 10] resized 4 -> 9 matches scipy.ndimage.zoom(order=3, mode='nearest', grid_mode=True) clipped to [0, 10]
  const stepCubic = resampleVolumeNnUnet(new Float32Array([0, 0, 10, 10]), [1, 1, 4], [1, 1, 9], { order: 3 });
  const expectedStep = [0.2715, 0, 0, 0.3848, 5, 9.6152, 10, 10, 9.7285];
  for (let i = 0; i < expectedStep.length; i++) {
    assert.ok(
      Math.abs(stepCubic[i] - expectedStep[i]) < 1e-3,
      `cubic step[${i}]: got ${stepCubic[i]}, expected ${expectedStep[i]}`,
    );
    assert.ok(stepCubic[i] >= 0 && stepCubic[i] <= 10, `cubic step[${i}] overshot [0,10]: ${stepCubic[i]}`);
  }

  // Anisotropy detection (> 3x)
  assert.equal(detectAnisotropicAxis([0.5, 0.5, 2.5]), 2);
  assert.equal(detectAnisotropicAxis([0.43, 0.31, 0.43]), -1);

  // 3. Exact nnU-Net sliding window steps (no premature targetStep rounding)
  assert.equal(computeSlidingSteps(205, 128, 0.6).length, 3);

  // 4. CT normalization BEFORE resampling & constant-zero small-volume padding
  let capturedPatch = null;
  const tinyVol = {
    dims: [2, 1, 1],
    affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    invAffine: invertAffine4x4([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    data: new Float32Array([0, 4000]),
    voxelVolumeMm3: 1,
  };
  await runDentalSegmentatorPipeline(
    tinyVol,
    async (patchBuf, patchShape) => {
      capturedPatch = Float32Array.from(patchBuf);
      const n = patchShape[0] * patchShape[1] * patchShape[2];
      return new Float32Array(2 * n);
    },
    {
      patchShape: [2, 2, 4],
      targetSpacing: [1, 1, 2 / 3],
      numClasses: 2,
    },
  );
  // resShape=[1, 1, 3], padShape=[2, 2, 4], padOff=[0, 0, 0]:
  // active row is indices 0..2; padded border voxels at x=3, y=1, z=1 must be constant 0.0 (not clipped-air -2.266)
  assert.equal(capturedPatch[3], 0);
  assert.equal(capturedPatch[4], 0);
  assert.equal(capturedPatch[8], 0);
  // Middle interpolated voxel at (0, 0, 1) must be ~0.5831825 (normalize-before-resample), NOT ~1.3433
  assert.ok(Math.abs(capturedPatch[1] - 0.5831825) < 0.01, `expected normalize-before-resample midpoint ~0.583, got ${capturedPatch[1]}`);

  // 5. Continuous normalized logits linear restoration before argmax (Sol #5 counterexample):
  // 2 model voxels with bg/fg logits [100, 0] and [0, 1] restored to 3 original voxels -> [0, 0, 1] (NOT [0, 1, 1])
  const accumF16 = new Uint16Array(2 * 2);
  accumF16[0] = f32ToF16(100);
  accumF16[1] = f32ToF16(0);
  accumF16[2] = f32ToF16(0);
  accumF16[3] = f32ToF16(1);
  const restoredLabels = restoreLogitsToLabels3d({
    accumF16,
    padShape: [1, 1, 2],
    padOff: [0, 0, 0],
    resShape: [1, 1, 2],
    outShape: [1, 1, 3],
    numClasses: 2,
  });
  assert.deepEqual(Array.from(restoredLabels), [0, 0, 1]);

  // 6. Early memory cap check rejects oversized volumes before allocation
  const hugeVol = {
    dims: [400, 400, 400],
    affine: [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1],
    invAffine: invertAffine4x4([0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1]),
    data: new Int16Array(1),
    voxelVolumeMm3: 0.125,
  };
  await assert.rejects(
    () => runDentalSegmentatorPipeline(hugeVol, async () => new Float32Array(0)),
    /exceeds the browser memory cap/,
  );

  // 7. maskToBinaryStl destructured { stlBytes, triangleCount } yields valid binary STL byte length
  const oneVoxMask = new Uint8Array(27);
  oneVoxMask[13] = 1;
  const oneVoxVol = {
    dims: [3, 3, 3],
    affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  };
  const { stlBytes, triangleCount } = maskToBinaryStl(oneVoxMask, oneVoxVol, { headerText: 'Test STL' });
  assert.ok(stlBytes instanceof Uint8Array);
  assert.equal(triangleCount, 12);
  assert.equal(stlBytes.byteLength, 84 + 50 * 12);
});
