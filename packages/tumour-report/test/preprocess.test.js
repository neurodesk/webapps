import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  affinesMatch,
  binaryFillHoles6,
  brainOverlapRefinement,
  buildSuppliedTumourMask,
  clipAndNormalize,
  cropBackgroundMinimum,
  gridsMatch,
  inspectSuppliedMask,
  invertAffine4,
  labelComponents26,
  multiplyAffine4,
  percentileLinear,
  resampleFromTo,
  resampleToOutput,
  resizeLinear3d,
  uncropMask,
  validateVolume,
  vox2OutVox,
  voxelIndex,
} from '../src/preprocess.js';

function makeBoxVolume(dims, affine, fillFn) {
  const data = new Float32Array(dims[0] * dims[1] * dims[2]);
  for (let z = 0; z < dims[2]; z++) {
    for (let y = 0; y < dims[1]; y++) {
      for (let x = 0; x < dims[0]; x++) {
        data[voxelIndex(x, y, z, dims)] = fillFn(x, y, z);
      }
    }
  }
  return { data, dims, affine };
}

test('invertAffine4 and multiplyAffine4 recover identity on rotated anisotropic affine', () => {
  const aff = [
    [0, -0.5, 0, 120],
    [0.5, 0, 0, -80],
    [0, 0, 1.25, 42],
    [0, 0, 0, 1],
  ];
  const inv = invertAffine4(aff);
  const id = multiplyAffine4(aff, inv);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      assert.ok(Math.abs(id[r][c] - (r === c ? 1 : 0)) < 1e-12);
    }
  }
});

test('validateVolume rejects degenerate affines and mismatched dimensions', () => {
  const good = {
    data: new Float32Array(8),
    dims: [2, 2, 2],
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
  };
  assert.deepEqual(validateVolume(good), [1, 1, 1]);
  assert.throws(() => validateVolume({ ...good, dims: [2, 2] }), /3D/);
  assert.throws(() => validateVolume({ ...good, data: new Float32Array(4) }), /voxel count/);
  assert.throws(
    () => validateVolume({ ...good, affine: [[0, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] }),
    /unsupported voxel spacing|singular/,
  );
});

test('binaryFillHoles6 fills enclosed cavity without altering exterior background', () => {
  const dims = [5, 5, 5];
  const mask = new Uint8Array(125);
  for (let z = 1; z <= 3; z++) {
    for (let y = 1; y <= 3; y++) {
      for (let x = 1; x <= 3; x++) {
        if (x === 2 && y === 2 && z === 2) continue;
        mask[voxelIndex(x, y, z, dims)] = 1;
      }
    }
  }
  const filled = binaryFillHoles6(mask, dims);
  assert.equal(filled[voxelIndex(2, 2, 2, dims)], 1);
  assert.equal(filled[voxelIndex(0, 0, 0, dims)], 0);
});

test('cropBackgroundMinimum crops tight bounding box and uncropMask restores coordinates', () => {
  const dims = [10, 10, 10];
  const affine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  const vol = makeBoxVolume(dims, affine, (x, y, z) => (
    x >= 2 && x <= 6 && y >= 3 && y <= 7 && z >= 1 && z <= 5 ? 100 : 0
  ));
  const { volume: cropped, cropBbox } = cropBackgroundMinimum(vol);
  assert.deepEqual(cropBbox, [2, 3, 1, 7, 8, 6]);
  assert.deepEqual(cropped.dims, [5, 5, 5]);

  const maskCrop = new Uint8Array(125).fill(1);
  const full = uncropMask(maskCrop, cropBbox, dims);
  assert.equal(full[voxelIndex(2, 3, 1, dims)], 1);
  assert.equal(full[voxelIndex(1, 3, 1, dims)], 0);
  assert.equal(full[voxelIndex(6, 7, 5, dims)], 1);
});

test('vox2OutVox and resampleToOutput round-trip LPS anisotropic image to canonical 1mm RAS', () => {
  const dims = [10, 10, 8];
  const affine = [
    [-2, 0, 0, 20],
    [0, -2, 0, 20],
    [0, 0, 2, 0],
    [0, 0, 0, 1],
  ];
  const { dims: outDims, affine: outAff } = vox2OutVox(dims, affine, [1, 1, 1]);
  assert.deepEqual(outDims, [19, 19, 15]);
  assert.equal(outAff[0][0], 1);
  assert.equal(outAff[0][3], 2);
  assert.equal(outAff[1][3], 2);
  assert.equal(outAff[2][3], 0);

  // Linear ramp in physical RAS X: f(X) = X should be preserved by linear resampling & inverse.
  const vol = makeBoxVolume(dims, affine, (x) => 20 - 2 * x);
  const res = resampleToOutput(vol, [1, 1, 1], 1);
  const back = resampleFromTo(res, dims, affine, 1);
  for (let z = 1; z < dims[2] - 1; z++) {
    for (let y = 1; y < dims[1] - 1; y++) {
      for (let x = 1; x < dims[0] - 1; x++) {
        const idx = voxelIndex(x, y, z, dims);
        assert.ok(Math.abs(back.data[idx] - vol.data[idx]) < 1e-4);
      }
    }
  }
});

test('resizeLinear3d preserves constant fields and matches skimage reflect and SciPy zoom conventions', () => {
  const src = new Float32Array(8 * 8 * 8).fill(3.5);
  const down = resizeLinear3d(src, [8, 8, 8], [4, 4, 4]);
  assert.equal(down.length, 64);
  for (const v of down) assert.ok(Math.abs(v - 3.5) < 1e-5);
  const up = resizeLinear3d(down, [4, 4, 4], [6, 8, 10], { alignCorners: true });
  assert.equal(up.length, 480);
  for (const v of up) assert.ok(Math.abs(v - 3.5) < 1e-5);

  // [0, 1] resized to 4 samples: skimage reflect gives [0.25, 0.25, 0.75, 0.75];
  // SciPy zoom (alignCorners=true) gives [0, 1/3, 2/3, 1].
  const ramp = new Float32Array([0, 1]);
  const skimage = Array.from(resizeLinear3d(ramp, [2, 1, 1], [4, 1, 1], { antiAliasing: false, alignCorners: false }));
  for (const [actual, expected] of skimage.map((v, i) => [v, [0.25, 0.25, 0.75, 0.75][i]])) {
    assert.ok(Math.abs(actual - expected) < 1e-6, `skimage reflect ${actual} !== ${expected}`);
  }
  const zoom = Array.from(resizeLinear3d(ramp, [2, 1, 1], [4, 1, 1], { alignCorners: true }));
  for (const [actual, expected] of zoom.map((v, i) => [v, [0, 1 / 3, 2 / 3, 1][i]])) {
    assert.ok(Math.abs(actual - expected) < 1e-6, `scipy zoom ${actual} !== ${expected}`);
  }

  // 8-sample edge impulse resized to 2 samples with antiAliasing=true matches skimage 0.24.0 (0.16115).
  const impulse = new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]);
  const aaDown = resizeLinear3d(impulse, [8, 1, 1], [2, 1, 1], { antiAliasing: true, alignCorners: false });
  assert.ok(Math.abs(aaDown[0] - 0.16115) < 1e-4, `anti-aliased edge impulse ${aaDown[0]} !== 0.16115`);
});

test('affinesMatch and gridsMatch reject translated, rotated, or corner-drifting masks', () => {
  const baseAffine = [
    [1, 0, 0, -10],
    [0, 1, 0, -20],
    [0, 0, 1, -30],
    [0, 0, 0, 1],
  ];
  const translated = [
    [1, 0, 0, 32],
    [0, 1, 0, -20],
    [0, 0, 1, -30],
    [0, 0, 0, 1],
  ];
  const flipped = [
    [-1, 0, 0, -10],
    [0, 1, 0, -20],
    [0, 0, 1, -30],
    [0, 0, 0, 1],
  ];
  // Small 0.002 scale drift across 512 voxels accumulates > 1.0 mm displacement at the far corner.
  const cornerDrift = [
    [1.002, 0, 0, -10],
    [0, 1, 0, -20],
    [0, 0, 1, -30],
    [0, 0, 0, 1],
  ];
  assert.equal(affinesMatch(baseAffine, baseAffine), true);
  assert.equal(affinesMatch(baseAffine, translated), false);
  assert.equal(affinesMatch(baseAffine, flipped), false);
  assert.equal(gridsMatch({ dims: [32, 32, 24], affine: baseAffine }, { dims: [32, 32, 24], affine: translated }), false);
  assert.equal(gridsMatch({ dims: [512, 512, 250], affine: baseAffine }, { dims: [512, 512, 250], affine: cornerDrift }), false);
  assert.equal(gridsMatch({ dims: [32, 32, 24], affine: baseAffine }, { dims: [32, 32, 24], affine: baseAffine }), true);
});

test('clipAndNormalize clips negative values, 99.5th percentile, and z-scores nonzero with ddof=1', () => {
  const data = new Float32Array([-5, 0, 0, 10, 20, 30, 40]);
  assert.equal(percentileLinear(new Float32Array([0, 10, 20, 30]), 50), 15);
  const norm = clipAndNormalize(data, 100);
  assert.equal(norm[0], 0);
  assert.equal(norm[1], 0);
  const nz = [norm[3], norm[4], norm[5], norm[6]];
  const mean = nz.reduce((a, b) => a + b, 0) / nz.length;
  const std = Math.sqrt(nz.reduce((a, b) => a + (b - mean) ** 2, 0) / (nz.length - 1));
  assert.ok(Math.abs(mean) < 1e-6);
  assert.ok(Math.abs(std - 1) < 1e-6);
});

test('labelComponents26 connects diagonal neighbours and brainOverlapRefinement drops extra-cranial components', () => {
  const dims = [6, 6, 6];
  const tumour = new Uint8Array(216);
  const brain = new Uint8Array(216);
  // Component 1: diagonal pair inside brain
  tumour[voxelIndex(1, 1, 1, dims)] = 1;
  tumour[voxelIndex(2, 2, 2, dims)] = 1;
  brain[voxelIndex(1, 1, 1, dims)] = 1;
  // Component 2: isolated voxel outside brain
  tumour[voxelIndex(5, 5, 5, dims)] = 1;

  const cc = labelComponents26(tumour, dims);
  assert.equal(cc.count, 2);
  const ref = brainOverlapRefinement(tumour, brain, dims);
  assert.equal(ref.raw, 2);
  assert.equal(ref.kept, 1);
  assert.equal(ref.mask[voxelIndex(2, 2, 2, dims)], 1);
  assert.equal(ref.mask[voxelIndex(5, 5, 5, dims)], 0);
});

test('inspectSuppliedMask and buildSuppliedTumourMask handle binary, multi-label BraTS, and continuous masks', () => {
  const binary = new Uint8Array([0, 1, 0, 1]);
  assert.equal(inspectSuppliedMask(binary).kind, 'binary');
  const binOut = buildSuppliedTumourMask(binary);
  assert.deepEqual(Array.from(binOut.mask), [0, 1, 0, 1]);
  assert.equal(binOut.warnings.length, 0);

  // BraTS / GlioMODA multi-label mask: 1=necrosis, 2=oedema, 3=enhancing.
  const brats = new Uint8Array([0, 1, 2, 2, 3, 0]);
  const info = inspectSuppliedMask(brats);
  assert.equal(info.kind, 'multilabel');
  assert.deepEqual(info.labels, [1, 2, 3]);
  // Refused when label selection is omitted so oedema is never silently merged into tumour core.
  assert.throws(() => buildSuppliedTumourMask(brats), /multiple labels \(1, 2, 3\).*1,3/);
  // Selecting core labels 1+3 excludes oedema (label 2) and records a warning.
  const core = buildSuppliedTumourMask(brats, { maskLabels: [1, 3] });
  assert.deepEqual(Array.from(core.mask), [0, 1, 0, 0, 1, 0]);
  assert.ok(core.warnings.some((w) => /1, 3/.test(w)));
  // Explicitly selecting all labels merges them with a warning.
  const all = buildSuppliedTumourMask(brats, { maskLabels: 'all' });
  assert.deepEqual(Array.from(all.mask), [0, 1, 1, 1, 1, 0]);
  assert.ok(all.warnings.some((w) => /all non-zero labels were merged/i.test(w)));

  // Continuous float masks are refused rather than binarising every tiny positive value.
  const prob = new Float32Array([0, 0.002, 0.4, 0.85]);
  assert.equal(inspectSuppliedMask(prob).kind, 'continuous');
  assert.throws(() => buildSuppliedTumourMask(prob), /continuous or non-discrete/);

  // Integer instance maps with > 16 labels (e.g. 20 numbered lesions) are discrete multi-label, not continuous.
  const twenty = new Uint16Array(400);
  for (let i = 0; i < 200; i += 1) twenty[i] = 1 + (i % 20);
  const twentyInfo = inspectSuppliedMask(twenty);
  assert.equal(twentyInfo.kind, 'multilabel');
  assert.equal(twentyInfo.labels.length, 20);
  const twentyAll = buildSuppliedTumourMask(twenty, { maskLabels: 'all' });
  assert.equal(twentyAll.mask.reduce((a, b) => a + b, 0), 200);

  // Requesting labels absent from the mask (e.g. --mask-labels 1,3 on a 0/255 mask) is refused rather than returning 0 mL.
  const mask255 = new Uint8Array([0, 255, 255, 0]);
  assert.throws(
    () => buildSuppliedTumourMask(mask255, { maskLabels: [1, 3] }),
    /1, 3.*not present.*255/i,
  );
  assert.throws(
    () => buildSuppliedTumourMask(brats, { maskLabels: [1, 9] }),
    /9.*not present.*1, 2, 3/i,
  );

  // Masks with tiny scl_inter (1e-6) or nibabel int16 scaling (slope 1/65535, inter 0.5) keep background at 0.
  const tinyInter = new Float32Array(1000).fill(1e-6);
  tinyInter[0] = 1 + 1e-6;
  const tinyOut = buildSuppliedTumourMask(tinyInter, { maskLabels: 'all' });
  assert.equal(tinyOut.info.kind, 'binary');
  assert.equal(tinyOut.mask.reduce((a, b) => a + b, 0), 1);

  const slope = 1 / 65535;
  const inter = 0.5;
  const nibScaled = new Float32Array(1000).fill(-32767 * slope + inter);
  nibScaled[3] = 32767 * slope + inter;
  nibScaled[7] = 32767 * slope + inter;
  const nibOut = buildSuppliedTumourMask(nibScaled, { maskLabels: 'all' });
  assert.equal(nibOut.info.kind, 'binary');
  assert.equal(nibOut.mask.reduce((a, b) => a + b, 0), 2);
});
