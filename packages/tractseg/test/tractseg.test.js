import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUNDLES_72,
  BUNDLE_GROUPS,
  ENDINGS_144,
  buildTractColormap,
  bundleGroup,
  bundleLabel,
  getFlipAxesToMatchMni,
  flipVolume4D,
  cropToNonzero,
  padAndScaleToCube,
  cutAndScaleBack,
  addOriginalZeroPadding,
  extractNormalizedSliceBatch,
  label3D6Connected,
  binaryClosingBox3D,
  bundleSpecificPostprocessing,
  bundleSpecificPostprocessChannel,
  removeSmallBlobs3D,
  computeVoxelVolumeMm3,
  parseNifti,
  writeNiftiGz,
  sameNiftiGrid,
  parseBvals,
  parseBvecs,
  fslBvecsToWorld,
  computeCsdPeaksFromDwi,
  estimateTractSegMemoryBytes,
  validateTractSegOptions,
  runTractSegInference,
  formatBundleStatsTsv,
} from '../src/index.js';

test('bundle catalogue matches official 72 TractQuerier+ tracts and 144 endings with complete grouping', () => {
  assert.equal(BUNDLES_72.length, 72);
  assert.equal(new Set(BUNDLES_72).size, 72);
  assert.equal(BUNDLES_72[0], 'AF_left');
  assert.equal(BUNDLES_72[4], 'CA');
  assert.equal(BUNDLES_72[14], 'CST_left');
  assert.equal(BUNDLES_72[45], 'CC');
  assert.equal(BUNDLES_72[71], 'ST_OCC_right');

  assert.equal(ENDINGS_144.length, 144);
  assert.equal(ENDINGS_144[0], 'AF_left_b');
  assert.equal(ENDINGS_144[1], 'AF_left_e');
  assert.equal(ENDINGS_144[143], 'ST_OCC_right_e');

  // Every single one of the 72 bundles and 144 endings must belong to a declared anatomical group (never 'Other')
  const validGroups = new Set(BUNDLE_GROUPS.filter((g) => g !== 'All'));
  for (const name of [...BUNDLES_72, ...ENDINGS_144]) {
    const group = bundleGroup(name);
    assert.ok(validGroups.has(group), `Expected valid anatomical group for ${name}, got ${group}`);
  }
  for (const slf of ['SLF_I_left', 'SLF_I_right', 'SLF_II_left', 'SLF_II_right', 'SLF_III_left', 'SLF_III_right']) {
    assert.equal(bundleGroup(slf), 'Association');
  }
  assert.equal(bundleGroup('CST_left'), 'Projection');
  assert.equal(bundleGroup('CC_3'), 'Commissural');
  assert.equal(bundleGroup('AF_right'), 'Association');
  assert.equal(bundleGroup('MCP'), 'Cerebellar');
  assert.equal(bundleGroup('T_PREF_left'), 'Thalamo-cortical');
  assert.equal(bundleGroup('ST_OCC_right'), 'Striato-cortical');
  assert.equal(bundleLabel('CST_left'), 'Corticospinal tract (left)');
  assert.equal(bundleLabel('AF_right_e'), 'Arcuate fascicle (right) — end');

  const cmap = buildTractColormap(BUNDLES_72);
  assert.equal(cmap.R.length, 73);
  assert.equal(cmap.A[0], 0);
  assert.equal(cmap.A[1], 255);
  assert.equal(cmap.labels[1], 'AF_left');
});

test('MNI orientation flip axes and involution round-trip', () => {
  const mniAffine = [
    [-2, 0, 0, 90],
    [0, 2, 0, -126],
    [0, 0, 2, -72],
    [0, 0, 0, 1],
  ];
  assert.deepEqual(getFlipAxesToMatchMni(mniAffine), []);

  const rasAffine = [
    [2, 0, 0, -90],
    [0, -2, 0, 126],
    [0, 0, -2, 72],
    [0, 0, 0, 1],
  ];
  const axes = getFlipAxesToMatchMni(rasAffine);
  assert.deepEqual(axes, ['x', 'y', 'z']);

  const dims = [4, 5, 3, 2];
  const vol = Float32Array.from({ length: 4 * 5 * 3 * 2 }, (_, i) => i + 1);
  const flipped = flipVolume4D(vol, dims, axes);
  assert.notDeepEqual(Array.from(flipped), Array.from(vol));
  const restored = flipVolume4D(flipped, dims, axes);
  assert.deepEqual(Array.from(restored), Array.from(vol));
});

test('crop, pad-and-scale to cube, and inverse unscale preserve spatial geometry', () => {
  const dims = [20, 24, 18, 9];
  const [nx, ny, nz, nc] = dims;
  const nxy = nx * ny;
  const nxyz = nxy * nz;
  const vol = new Float32Array(nxyz * nc);

  for (let c = 0; c < nc; c++) {
    for (let z = 2; z <= 14; z++) {
      for (let y = 3; y <= 20; y++) {
        for (let x = 4; x <= 15; x++) {
          vol[c * nxyz + z * nxy + y * nx + x] = c + 1;
        }
      }
    }
  }

  const cropped = cropToNonzero(vol, dims);
  assert.deepEqual(cropped.bbox, [[4, 16], [3, 21], [2, 15]]);
  assert.deepEqual(cropped.dims, [12, 18, 13, 9]);

  const { data: cube, dims: cubeDims, transformation } = padAndScaleToCube(cropped.data, cropped.dims, 36);
  assert.deepEqual(cubeDims, [36, 36, 36, 9]);

  const cut = cutAndScaleBack(cube, cubeDims, transformation);
  assert.deepEqual(cut.dims, cropped.dims);

  const restored = addOriginalZeroPadding(cut.data, cut.dims, cropped.bbox, [nx, ny, nz]);
  assert.deepEqual(restored.dims, dims);
  assert.deepEqual(Array.from(restored.data), Array.from(vol));
});

test('extractNormalizedSliceBatch produces zero-mean unit-variance per slice', () => {
  const size = 8;
  const cube = new Float32Array(size * size * size * 9);
  for (let i = 0; i < cube.length; i++) cube[i] = ((i * 37) % 101) / 50 - 1;

  for (const axis of [0, 1, 2]) {
    const batch = extractNormalizedSliceBatch(cube, size, 9, axis, 3, 2);
    const sliceLen = 9 * size * size;
    assert.equal(batch.length, 2 * sliceLen);
    for (let b = 0; b < 2; b++) {
      let sum = 0;
      for (let i = 0; i < sliceLen; i++) sum += batch[b * sliceLen + i];
      const mean = sum / sliceLen;
      let varSum = 0;
      for (let i = 0; i < sliceLen; i++) {
        const d = batch[b * sliceLen + i] - mean;
        varSum += d * d;
      }
      const std = Math.sqrt(varSum / sliceLen);
      assert.ok(Math.abs(mean) < 1e-5, `axis ${axis} mean=${mean}`);
      assert.ok(Math.abs(std - 1) < 1e-4, `axis ${axis} std=${std}`);
    }
  }
});

test('even-sized 3D box closing matches SciPy boundary anchors and bundle-specific postprocessing', () => {
  // Exact SciPy binary_closing(np.ones((10,10,10)), np.ones((6,6,6))) central row is [0,0,0,1,1,1,1,1,0,0]
  const allOnes = new Uint8Array(1000).fill(1);
  const closedAll = binaryClosingBox3D(allOnes, 10, 10, 10, 6);
  const rowX = Array.from({ length: 10 }, (_, x) => closedAll[5 * 100 + 5 * 10 + x]);
  const rowY = Array.from({ length: 10 }, (_, y) => closedAll[5 * 100 + y * 10 + 5]);
  const rowZ = Array.from({ length: 10 }, (_, z) => closedAll[z * 100 + 5 * 10 + 5]);
  assert.deepEqual(rowX, [0, 0, 0, 1, 1, 1, 1, 1, 0, 0]);
  assert.deepEqual(rowY, [0, 0, 0, 1, 1, 1, 1, 1, 0, 0]);
  assert.deepEqual(rowZ, [0, 0, 0, 1, 1, 1, 1, 1, 0, 0]);

  const nx = 24, ny = 24, nz = 24;
  const nxy = nx * ny;
  const nxyz = nxy * nz;

  const probs = new Float32Array(nxyz * 2);
  const setBox = (c, x0, x1, y0, y1, z0, z1, val) => {
    for (let z = z0; z < z1; z++) {
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          probs[c * nxyz + z * nxy + y * nx + x] = val;
        }
      }
    }
  };
  setBox(0, 2, 8, 8, 14, 8, 14, 0.8);
  setBox(0, 12, 18, 8, 14, 8, 14, 0.8);
  setBox(0, 8, 12, 9, 13, 9, 13, 0.35);
  setBox(1, 2, 8, 8, 14, 8, 14, 0.8);
  setBox(1, 12, 18, 8, 14, 8, 14, 0.8);
  setBox(1, 8, 12, 9, 13, 9, 13, 0.35);

  const post = bundleSpecificPostprocessing(probs, [nx, ny, nz, 2], ['CA', 'AF_left']);
  const caLabels = label3D6Connected(post.subarray(0, nxyz), nx, ny, nz);
  const afLabels = label3D6Connected(post.subarray(nxyz, 2 * nxyz), nx, ny, nz);
  assert.equal(caLabels.numLabels, 1, 'CA bridge should merge the two big blobs into 1 component');
  assert.equal(afLabels.numLabels, 2, 'AF_left should keep standard 0.5 threshold and remain 2 components');

  // Custom lower threshold (0.2 < CA spec.thr 0.3) must never be silently raised to 0.3
  const caLowProb = new Float32Array(nxyz);
  for (let z = 6; z < 16; z++) for (let y = 6; y < 16; y++) for (let x = 6; x < 16; x++) caLowProb[z * nxy + y * nx + x] = 0.25;
  const caLowMask = bundleSpecificPostprocessChannel(caLowProb, nx, ny, nz, 'CA', { threshold: 0.2 });
  assert.equal(caLowMask[10 * nxy + 10 * nx + 10], 1);

  const blobMask = new Uint8Array(nxyz);
  for (let z = 1; z < 5; z++) for (let y = 1; y < 5; y++) for (let x = 1; x < 5; x++) blobMask[z * nxy + y * nx + x] = 1;
  for (let z = 15; z < 17; z++) for (let y = 15; y < 17; y++) for (let x = 15; x < 17; x++) blobMask[z * nxy + y * nx + x] = 1;
  const cleaned = removeSmallBlobs3D(blobMask, nx, ny, nz, 25);
  assert.equal(cleaned[2 * nxy + 2 * nx + 2], 1);
  assert.equal(cleaned[15 * nxy + 15 * nx + 15], 0);
});

test('NIfTI-1 reader validates malformed headers, honours units & sheared affine determinant', () => {
  const dims = [6, 5, 4, 3];
  const affine = [
    [-2.5, 0, 0, 75],
    [0, 2.5, 0, -60],
    [0, 0, 2.5, -40],
    [0, 0, 0, 1],
  ];
  const data = Float32Array.from({ length: 6 * 5 * 4 * 3 }, (_, i) => (i % 19) * 0.25);
  const gz = writeNiftiGz(data, dims, affine);
  assert.equal(gz[0], 0x1f);
  assert.equal(gz[1], 0x8b);
  const parsed = parseNifti(gz);
  assert.deepEqual(parsed.dims, dims);
  assert.deepEqual(parsed.affine, affine);
  assert.deepEqual(Array.from(parsed.data), Array.from(data));
  assert.equal(sameNiftiGrid(parsed.headerBytes, parsed.headerBytes), true);
  assert.equal(parsed.qformCode, 1);

  // Source-header preservation retains xyzt_units (metres -> 1e9 mm^3 per 1m^3 voxel)
  const rawMeters = writeNiftiGz(data, dims, affine, { compress: false, xyztUnits: 1 });
  const parsedMeters = parseNifti(rawMeters);
  assert.equal(parsedMeters.spatialScaleMm, 1000);
  assert.ok(Math.abs(parsedMeters.voxelVolMm3 - 15.625 * 1e9) < 1e-2);

  // Sheared affine volume uses exact determinant (not product of column norms)
  const sheared = [
    [2, 2, 0, 0],
    [0, 2, 0, 0],
    [0, 0, 2, 0],
    [0, 0, 0, 1],
  ];
  assert.equal(computeVoxelVolumeMm3(sheared, 2), 8);

  // Reject missing NIfTI magic
  const badMagic = writeNiftiGz(data, dims, affine, { compress: false });
  badMagic[344] = 0;
  assert.throws(() => parseNifti(badMagic), /magic/i);

  // Reject NaN voxel offset
  const nanOffset = writeNiftiGz(data, dims, affine, { compress: false });
  new DataView(nanOffset.buffer).setFloat32(108, Number.NaN, true);
  assert.throws(() => parseNifti(nanOffset), /offset/i);

  // Reject 5D non-singleton payload instead of silently truncating
  const fiveD = writeNiftiGz(data, dims, affine, { compress: false });
  const dv5 = new DataView(fiveD.buffer);
  dv5.setInt16(40, 5, true);
  dv5.setInt16(50, 2, true);
  assert.throws(() => parseNifti(fiveD), /5D/i);
});

function makeSyntheticDwi({ scale = 1000, nDirs = 30, bVal = 1500, includeB0 = true, affine = null } = {}) {
  const nx = 10, ny = 10, nz = 10;
  const nxyz = nx * ny * nz;
  const dirs = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < nDirs; i++) {
    const y = 1 - (i / Math.max(1, nDirs - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    dirs.push([Math.cos(theta) * r, y, Math.sin(theta) * r]);
  }
  const b0s = includeB0 ? [0, 0] : [];
  const bvals = Float64Array.from([...b0s, ...dirs.map(() => bVal)]);
  const bvecRows = [b0s.map(() => 0), b0s.map(() => 0), b0s.map(() => 0)];
  for (const [x, y, z] of dirs) {
    bvecRows[0].push(x);
    bvecRows[1].push(y);
    bvecRows[2].push(z);
  }
  const parsedBvals = parseBvals(Array.from(bvals).join(' '));
  const parsedBvecs = parseBvecs(bvecRows.map((r) => r.map((v) => v.toFixed(6)).join(' ')).join('\n'), bvals.length);

  const aff = affine || [
    [-2, 0, 0, 10],
    [0, 2, 0, -10],
    [0, 0, 2, -10],
    [0, 0, 0, 1],
  ];
  const worldBvecs = fslBvecsToWorld(parsedBvecs, aff);
  const dwi = new Float32Array(nxyz * bvals.length);
  const mask = new Uint8Array(nxyz);
  for (let z = 2; z < 8; z++) {
    for (let y = 2; y < 8; y++) {
      for (let x = 2; x < 8; x++) {
        const v = z * nx * ny + y * nx + x;
        mask[v] = 1;
        for (let t = 0; t < bvals.length; t++) {
          const b = parsedBvals[t];
          const gz = worldBvecs[t * 3 + 2];
          const adc = 0.0002 + 0.0016 * gz * gz;
          dwi[t * nxyz + v] = scale * Math.exp(-b * adc);
        }
      }
    }
  }
  return { dwi, dims: [nx, ny, nz, bvals.length], affine: aff, bvals: parsedBvals, bvecs: parsedBvecs, mask };
}

test('CSD peak extraction recovers known fiber orientation on raw and [0,1]-normalized DWI and validates inputs', () => {
  // Raw scanner scale (1000) and normalized [0, 1] scale must both recover world z-axis (0, 0, +-1)
  for (const scale of [1000, 1.0]) {
    const syn = makeSyntheticDwi({ scale });
    const res = computeCsdPeaksFromDwi({
      dwiData: syn.dwi,
      dims: syn.dims,
      affine: syn.affine,
      bvals: syn.bvals,
      bvecs: syn.bvecs,
      brainMask: syn.mask,
    });
    assert.deepEqual(res.dims, [10, 10, 10, 9]);
    assert.equal(res.meta.method, 'browser-csd-approx');
    const nxyz = 1000;
    const center = 5 * 100 + 5 * 10 + 5;
    const px = res.peaks[center];
    const py = res.peaks[nxyz + center];
    const pz = res.peaks[2 * nxyz + center];
    const len = Math.hypot(px, py, pz);
    assert.ok(len > 0.1, `Expected nonzero primary peak for scale=${scale}, got len=${len}`);
    assert.ok(Math.abs(pz / len) > 0.99, `Expected primary peak aligned with z-axis for scale=${scale}`);
  }

  // Reject NaN/Infinity in bvecs, missing b0, zero-length diffusion vector, and undersampled/collinear shells
  assert.throws(() => parseBvals('0 -100 1000'), /negative/i);
  assert.throws(() => parseBvecs('0 1 NaN\n0 0 0\n0 0 1'), /non-finite/i);

  const noB0 = makeSyntheticDwi({ includeB0: false });
  assert.throws(
    () => computeCsdPeaksFromDwi({ dwiData: noB0.dwi, dims: noB0.dims, affine: noB0.affine, bvals: noB0.bvals, bvecs: noB0.bvecs, brainMask: noB0.mask }),
    /no b0/i,
  );

  const badZeroVec = makeSyntheticDwi();
  badZeroVec.bvecs[2 * 3] = 0;
  badZeroVec.bvecs[2 * 3 + 1] = 0;
  badZeroVec.bvecs[2 * 3 + 2] = 0;
  assert.throws(
    () => computeCsdPeaksFromDwi({ dwiData: badZeroVec.dwi, dims: badZeroVec.dims, affine: badZeroVec.affine, bvals: badZeroVec.bvals, bvecs: badZeroVec.bvecs, brainMask: badZeroVec.mask }),
    /zero-length/i,
  );

  // Sparse multi-shell (10 dirs @ b=1000 + 10 dirs @ b=2000) must NOT silently mix shells
  const sparse = makeSyntheticDwi({ nDirs: 20 });
  for (let i = 2; i < 12; i++) sparse.bvals[i] = 1000;
  for (let i = 12; i < 22; i++) sparse.bvals[i] = 2000;
  assert.throws(
    () => computeCsdPeaksFromDwi({ dwiData: sparse.dwi, dims: sparse.dims, affine: sparse.affine, bvals: sparse.bvals, bvecs: sparse.bvecs, brainMask: sparse.mask }),
    /at least 15 directions/i,
  );

  // Sheared affine produces unit-length world bvecs via polar orthonormalization
  const shearedAff = [
    [-2, 0.6, 0, 10],
    [0, 2, 0.3, -10],
    [0, 0, 2, -10],
    [0, 0, 0, 1],
  ];
  const worldSheared = fslBvecsToWorld(Float64Array.from([1, 0, 0, 0, 1, 0]), shearedAff);
  assert.ok(Math.abs(Math.hypot(worldSheared[0], worldSheared[1], worldSheared[2]) - 1) < 1e-6);
  const dot = worldSheared[0] * worldSheared[3] + worldSheared[1] * worldSheared[4] + worldSheared[2] * worldSheared[5];
  assert.ok(Math.abs(dot) < 1e-6, `Expected orthogonal rotated basis vectors, got dot=${dot}`);
});

test('runTractSegInference validates parameters, enforces memory bounds, and keeps masks invariant to returnProbs', async () => {
  assert.throws(() => validateTractSegOptions({ threshold: 0 }), /threshold/i);
  assert.throws(() => validateTractSegOptions({ threshold: Number.NaN }), /threshold/i);
  assert.throws(() => validateTractSegOptions({ blobSizeThr: -5 }), /blob/i);
  assert.throws(() => validateTractSegOptions({ batchSize: 0 }), /batchSize/i);
  assert.throws(() => validateTractSegOptions({ batchSize: 2.5 }), /batchSize/i);

  const mem = estimateTractSegMemoryBytes({ dims: [256, 256, 256, 9], task: 'endings_segmentation', returnProbs: true });
  assert.ok(mem.totalBytes > 9 * 1024 ** 3);

  const nx = 8, ny = 8, nz = 8;
  const nxyz = nx * ny * nz;
  const peaks = new Float32Array(nxyz * 9);
  peaks[4 * nx * ny + 4 * nx + 4] = 1.0;

  class FakeTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
  }

  const makeFakeSession = (nClasses) => ({
    inputNames: ['input'],
    outputNames: ['probs'],
    async run({ input }) {
      const [bs, , h, w] = input.dims;
      const out = new Float32Array(bs * nClasses * h * w);
      for (let b = 0; b < bs; b++) {
        const c0Off = b * nClasses * h * w;
        const c1Off = c0Off + h * w;
        for (let r = 62; r < 82; r++) {
          for (let c = 62; c < 82; c++) {
            // Threshold-adjacent probabilities: 0.5001 (foreground) vs 0.4999 (background)
            out[c0Off + r * w + c] = 0.5001;
            out[c1Off + r * w + c] = 0.4999;
          }
        }
      }
      return { probs: new FakeTensor('float32', out, [bs, nClasses, h, w]) };
    },
  });

  const affine = [
    [-2, 0, 0, 8],
    [0, 2, 0, -8],
    [0, 0, 2, -8],
    [0, 0, 0, 1],
  ];

  // Memory limit rejection before allocation
  await assert.rejects(
    runTractSegInference({
      peaksData: peaks,
      dims: [nx, ny, nz, 9],
      affine,
      session: makeFakeSession(72),
      Tensor: FakeTensor,
      options: { singleOrientation: true, maxMemoryBytes: 1024 },
    }),
    /working memory/i,
  );

  // Bundles: returnProbs false vs true must yield bit-identical binary4d
  const resNoProbs = await runTractSegInference({
    peaksData: peaks,
    dims: [nx, ny, nz, 9],
    affine,
    session: makeFakeSession(72),
    Tensor: FakeTensor,
    options: { task: 'tract_segmentation', singleOrientation: true, returnProbs: false, postprocess: false },
  });
  const resWithProbs = await runTractSegInference({
    peaksData: peaks,
    dims: [nx, ny, nz, 9],
    affine,
    session: makeFakeSession(72),
    Tensor: FakeTensor,
    options: { task: 'tract_segmentation', singleOrientation: true, returnProbs: true, postprocess: false },
  });
  assert.deepEqual(Array.from(resNoProbs.binary4d), Array.from(resWithProbs.binary4d));
  assert.ok(resNoProbs.bundleStats[0].voxels > 0, 'Channel 0 (0.5001) should be segmented');
  assert.equal(resNoProbs.bundleStats[1].voxels, 0, 'Channel 1 (0.4999) must remain background');
  assert.ok(resWithProbs.probs4d instanceof Float32Array);

  // Endings (144 classes): returnProbs false vs true must also yield bit-identical binary4d
  const endNoProbs = await runTractSegInference({
    peaksData: peaks,
    dims: [nx, ny, nz, 9],
    affine,
    session: makeFakeSession(144),
    Tensor: FakeTensor,
    options: { task: 'endings_segmentation', singleOrientation: true, returnProbs: false },
  });
  const endWithProbs = await runTractSegInference({
    peaksData: peaks,
    dims: [nx, ny, nz, 9],
    affine,
    session: makeFakeSession(144),
    Tensor: FakeTensor,
    options: { task: 'endings_segmentation', singleOrientation: true, returnProbs: true },
  });
  assert.deepEqual(Array.from(endNoProbs.binary4d), Array.from(endWithProbs.binary4d));
  assert.ok(endNoProbs.bundleStats[0].voxels > 0);
  assert.equal(endNoProbs.bundleStats[1].voxels, 0);

  const tsv = formatBundleStatsTsv(resNoProbs.bundleStats);
  assert.match(tsv, /^bundle\tvoxels\tvolume_mm3\tvolume_ml\nAF_left\t/m);
});
