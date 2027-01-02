import assert from "node:assert/strict";
import test from "node:test";
import {
  GYROMAGNETIC_RATIO,
  computeSphericalHarmonicsBasis,
  defineSlices,
  euclideanDistanceTransform3D,
  extractBidsScannerMetadata,
  formatPerCoilTxtFiles,
  formatShimJson,
  formatSliceMetricsTsv,
  formatSlicewiseCoilTxt,
  generateMeshgrid,
  getAxisFlip,
  getChannelMetadata,
  invertAffine4x4,
  modifyBinaryMask,
  multiplyAffine4x4,
  optimizeShimGroup,
  projectBoxAndL1,
  resampleMaskForSlices,
  resampleVolume,
  resolveScannerBounds,
  runB0Shimming,
} from "../src/core/index.js";

function makeAffine(spacing = [2, 2, 4], origin = [-10, -10, -12]) {
  return [
    [spacing[0], 0, 0, origin[0]],
    [0, spacing[1], 0, origin[1]],
    [0, 0, spacing[2], origin[2]],
    [0, 0, 0, 1],
  ];
}

test("Siemens spherical harmonic basis matches exact unit-shim scaling and LAI sign convention", () => {
  const dims = [5, 5, 5];
  const affine = makeAffine([10, 10, 10], [-20, -20, -20]);
  const { x, y, z } = generateMeshgrid(dims, affine);
  const basis = computeSphericalHarmonicsBasis(x, y, z, [0, 1, 2, 3], {
    manufacturer: "SIEMENS",
  });
  assert.equal(basis.length, 13);
  const meta = getChannelMetadata([0, 1, 2, 3], "SIEMENS");
  assert.deepEqual(
    meta.map((m) => m.name),
    ["f0", "X", "Y", "Z", "Z2", "ZX", "ZY", "X2-Y2", "XY", "Z3", "Z2X", "Z2Y", "Z(X2-Y2)"]
  );

  const idxX10 = 3 + 5 * (2 + 5 * 2);
  assert.equal(x[idxX10], 10);
  assert.equal(y[idxX10], 0);
  assert.equal(z[idxX10], 0);
  assert.ok(Math.abs(basis[0][idxX10] - -1) < 1e-12);
  const expectedGrad = -10 * GYROMAGNETIC_RATIO * 1e-9;
  assert.ok(Math.abs(basis[1][idxX10] - expectedGrad) < 1e-12);
  assert.ok(Math.abs(basis[2][idxX10]) < 1e-12);
  assert.ok(Math.abs(basis[3][idxX10]) < 1e-12);

  const idxY10 = 2 + 5 * (3 + 5 * 2);
  assert.ok(Math.abs(basis[2][idxY10] - 10 * GYROMAGNETIC_RATIO * 1e-9) < 1e-12);
  const idxZ10 = 2 + 5 * (2 + 5 * 3);
  assert.ok(Math.abs(basis[3][idxZ10] - -10 * GYROMAGNETIC_RATIO * 1e-9) < 1e-12);
});

test("Philips, GE, and Generic basis conventions produce expected channel counts and flips", () => {
  const dims = [3, 3, 3];
  const { x, y, z } = generateMeshgrid(dims, makeAffine([5, 5, 5], [-5, -5, -5]));
  assert.deepEqual(getAxisFlip("LAI"), [-1, 1, -1]);
  assert.deepEqual(getAxisFlip("RPI"), [1, -1, -1]);
  assert.deepEqual(getAxisFlip("LPI"), [-1, -1, -1]);
  assert.deepEqual(getAxisFlip("RAS"), [1, 1, 1]);

  const philips = computeSphericalHarmonicsBasis(x, y, z, [0, 1, 2], { manufacturer: "PHILIPS" });
  const ge = computeSphericalHarmonicsBasis(x, y, z, [0, 1, 2], { manufacturer: "GE" });
  const generic = computeSphericalHarmonicsBasis(x, y, z, [0, 1, 2, 3], { manufacturer: "GENERIC", shimCs: "RAS" });
  assert.equal(philips.length, 9);
  assert.equal(ge.length, 9);
  assert.equal(generic.length, 16);

  const idxY5 = 1 + 3 * (2 + 3 * 1);
  assert.ok(Math.abs(philips[1][idxY5] - 5 * GYROMAGNETIC_RATIO * 1e-6) < 1e-10);
});

test("affine inversion, trilinear resampling, morphological dilation, and 3D EDT", () => {
  const aff = [
    [0, -2, 0, 12],
    [3, 0, 0, -6],
    [0, 0, 4, 8],
    [0, 0, 0, 1],
  ];
  const inv = invertAffine4x4(aff);
  const prod = multiplyAffine4x4(aff, inv);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      assert.ok(Math.abs(prod[r][c] - (r === c ? 1 : 0)) < 1e-12);
    }
  }

  const srcDims = [6, 6, 6];
  const srcAff = makeAffine([2, 2, 2], [0, 0, 0]);
  const { x: sx, y: sy, z: sz } = generateMeshgrid(srcDims, srcAff);
  const srcData = new Float64Array(sx.length);
  for (let i = 0; i < sx.length; i += 1) srcData[i] = 3 * sx[i] + 2 * sy[i] - sz[i];

  const dstDims = [4, 4, 4];
  const dstAff = makeAffine([2, 2, 2], [1, 1, 1]);
  const { x: dx, y: dy, z: dz } = generateMeshgrid(dstDims, dstAff);
  const resampled = resampleVolume(srcData, srcDims, srcAff, dstDims, dstAff, {
    order: 1,
    mode: "grid-constant",
    cval: 0,
  });
  for (let i = 0; i < resampled.length; i += 1) {
    const expected = 3 * dx[i] + 2 * dy[i] - dz[i];
    assert.ok(Math.abs(resampled[i] - expected) < 1e-12);
  }

  const mask = new Uint8Array(125);
  mask[2 + 5 * (2 + 5 * 2)] = 1;
  const dil3 = modifyBinaryMask(mask, [5, 5, 5], "sphere", 3, "dilate");
  assert.equal(dil3.reduce((a, b) => a + b, 0), 7);
  const dil5 = modifyBinaryMask(mask, [5, 5, 5], "sphere", 5, "dilate");
  assert.equal(dil5.reduce((a, b) => a + b, 0), 25);
  const cube3 = modifyBinaryMask(mask, [5, 5, 5], "cube", 3, "dilate");
  assert.equal(cube3.reduce((a, b) => a + b, 0), 27);

  // 3D Euclidean distance transform from center voxel (2, 2, 2) in 5x5x5 (scipy convention: 0 = inside, 1 = outside)
  const outsideMask = Uint8Array.from(mask, (v) => (v ? 0 : 1));
  const dist = euclideanDistanceTransform3D(outsideMask, [5, 5, 5]);
  assert.equal(dist[2 + 5 * (2 + 5 * 2)], 0);
  assert.ok(Math.abs(dist[0] - Math.sqrt(12)) < 1e-12);

  // Round-4 parity: 0.25-voxel z-shifted 3x3x3 masks match upstream mask_utils.py classification
  // (binary + None keeps fractional weights; binary + sphere uses boolean; all-ones + sphere uses soft EDT weights)
  const sDims = [3, 3, 3];
  const tAff = makeAffine([1, 1, 1], [0, 0, 0]);
  const fAff = makeAffine([1, 1, 1], [0, 0, 0.25]);
  const binMask = new Float64Array(27);
  for (let i = 0; i < 27; i += 1) binMask[i] = i % 9 === 0 ? 0 : 1;
  const allOnesMask = new Float64Array(27).fill(1);
  const fullBin = resampleVolume(binMask, sDims, tAff, sDims, fAff, { order: 0, mode: "grid-constant", cval: 0 });
  const fullAll = resampleVolume(allOnesMask, sDims, tAff, sDims, fAff, { order: 0, mode: "grid-constant", cval: 0 });

  const rBinNone = resampleMaskForSlices({
    maskData: binMask,
    maskDims: sDims,
    maskAffine: tAff,
    fmapDims: sDims,
    fmapAffine: fAff,
    fullMaskOnFmap: fullBin,
    fromSlices: [0],
    dilationKernel: "None",
    dilationSize: 1,
  });
  // Slice 0 at z=0.25 has fractional trilinear weight 0.75 (NOT cast to 1 when dilation is None)
  assert.ok(Math.abs(rBinNone.maskResampled[1] - 0.75) < 1e-12);

  const rBinSphere = resampleMaskForSlices({
    maskData: binMask,
    maskDims: sDims,
    maskAffine: tAff,
    fmapDims: sDims,
    fmapAffine: fAff,
    fullMaskOnFmap: fullBin,
    fromSlices: [0],
    dilationKernel: "sphere",
    dilationSize: 3,
  });
  // Binary + sphere dilation casts maskResampled nonzero weights to 1
  assert.equal(rBinSphere.maskResampled[1], 1);

  const rAllOnesSphere = resampleMaskForSlices({
    maskData: allOnesMask,
    maskDims: sDims,
    maskAffine: tAff,
    fmapDims: sDims,
    fmapAffine: fAff,
    fullMaskOnFmap: fullAll,
    fromSlices: [0],
    dilationKernel: "sphere",
    dilationSize: 3,
  });
  // All-ones mask follows soft-mask branch -> preserves fractional weight 0.75 at z=0.25 AND
  // matches upstream in-place soft dilation at neighbor voxel index 10 (z=1.25 -> 0.75)
  assert.ok(Math.abs(rAllOnesSphere.maskResampled[1] - 0.75) < 1e-12);
  assert.ok(Math.abs(rAllOnesSphere.maskDilated[1] - 0.75) < 1e-12);
  assert.ok(Math.abs(rAllOnesSphere.maskResampled[10] - 0.75) < 1e-12);
  assert.ok(Math.abs(rAllOnesSphere.maskDilated[10] - 0.75) < 1e-12);
});

test("defineSlices partitions every slice exactly once across all modes and rejects non-divisible SMS", () => {
  assert.deepEqual(defineSlices(6, 1, "volume"), [[0, 1, 2, 3, 4, 5]]);
  assert.deepEqual(defineSlices(4, 1, "ascending"), [[0], [1], [2], [3]]);
  assert.deepEqual(defineSlices(4, 1, "descending"), [[3], [2], [1], [0]]);
  assert.deepEqual(defineSlices(6, 1, "interleaved"), [[1], [3], [5], [0], [2], [4]]);
  assert.deepEqual(defineSlices(5, 1, "interleaved"), [[0], [2], [4], [1], [3]]);
  assert.deepEqual(defineSlices(10, 2, "ascending"), [[0, 5], [1, 6], [2, 7], [3, 8], [4, 9]]);

  // Regression: interleaved SMS for (4, 2) and (8, 2) must cover every slice exactly once
  for (const [nSlices, factor] of [[4, 2], [8, 2], [6, 2], [12, 3]]) {
    const groups = defineSlices(nSlices, factor, "interleaved");
    const flat = groups.flat().sort((a, b) => a - b);
    assert.deepEqual(
      flat,
      Array.from({ length: nSlices }, (_, i) => i),
      `interleaved (${nSlices}, ${factor}) dropped or duplicated slices`
    );
  }

  // Explicit slabwise handles non-divisible counts; ascending/interleaved SMS rejects them
  assert.deepEqual(defineSlices(7, 3, "slabwise"), [[0, 1, 2], [3, 4, 5], [6]]);
  assert.throws(() => defineSlices(7, 3, "ascending"), /divisible/i);
  assert.throws(() => defineSlices(7, 3, "interleaved"), /divisible/i);
});

test("lin_lsq active-set BVLS satisfies exact KKT optimality when multiple box constraints bind", () => {
  const m = 20;
  const n = 4;
  const A = new Float64Array(m * n);
  const trueX = [5, -8, 3, 12];
  const unshimmed = new Float64Array(m);
  const weights = new Float64Array(m).fill(1);
  for (let i = 0; i < m; i += 1) {
    const t = (i - 9.5) / 5;
    A[i * n + 0] = 1;
    A[i * n + 1] = t;
    A[i * n + 2] = t * t - 0.5;
    A[i * n + 3] = t * t * t;
    unshimmed[i] = -(
      A[i * n + 0] * trueX[0] +
      A[i * n + 1] * trueX[1] +
      A[i * n + 2] * trueX[2] +
      A[i * n + 3] * trueX[3]
    );
  }
  const bounds = [
    [-2, 2],
    [-4, 4],
    [-10, 10],
    [-3, 3],
  ];

  const xPinv = optimizeShimGroup({
    coilMat: A,
    nVoxels: m,
    nChannels: n,
    unshimmedVec: unshimmed,
    weights,
    bounds,
    method: "pseudo_inverse",
  });
  for (let j = 0; j < n; j += 1) {
    assert.ok(Math.abs(xPinv[j] - trueX[j]) < 1e-11);
  }

  const xLsq = optimizeShimGroup({
    coilMat: A,
    nVoxels: m,
    nChannels: n,
    unshimmedVec: unshimmed,
    weights,
    bounds,
    method: "lin_lsq",
  });
  const grad = new Float64Array(n);
  for (let i = 0; i < m; i += 1) {
    let r = unshimmed[i];
    for (let j = 0; j < n; j += 1) r += A[i * n + j] * xLsq[j];
    for (let j = 0; j < n; j += 1) grad[j] += A[i * n + j] * r;
  }
  for (let j = 0; j < n; j += 1) {
    assert.ok(xLsq[j] >= bounds[j][0] - 1e-12 && xLsq[j] <= bounds[j][1] + 1e-12);
    if (Math.abs(xLsq[j] - bounds[j][0]) < 1e-10) {
      assert.ok(grad[j] >= -1e-9, `lower bound KKT violated on ch ${j}: g=${grad[j]}`);
    } else if (Math.abs(xLsq[j] - bounds[j][1]) < 1e-10) {
      assert.ok(grad[j] <= 1e-9, `upper bound KKT violated on ch ${j}: g=${grad[j]}`);
    } else {
      assert.ok(Math.abs(grad[j]) < 1e-9, `free variable KKT violated on ch ${j}: g=${grad[j]}`);
    }
  }
});

test("pseudo_inverse rank-deficient identical columns and quad_prog 1-voxel convergence", () => {
  // Regression #2: 512 rows of identical [1, 1] columns with alternating field 1.1, 1.0 -> [-0.525, -0.525]
  const m = 512;
  const A = new Float64Array(m * 2);
  const f = new Float64Array(m);
  const w = new Float64Array(m).fill(1);
  for (let i = 0; i < m; i += 1) {
    A[i * 2] = 1;
    A[i * 2 + 1] = 1;
    f[i] = i % 2 === 0 ? 1.1 : 1.0;
  }
  const xPinv = optimizeShimGroup({
    coilMat: A,
    nVoxels: m,
    nChannels: 2,
    unshimmedVec: f,
    weights: w,
    bounds: [[-Infinity, Infinity], [-Infinity, Infinity]],
    method: "pseudo_inverse",
  });
  assert.ok(Math.abs(xPinv[0] - -0.525) < 1e-10, `expected -0.525, got ${xPinv[0]}`);
  assert.ok(Math.abs(xPinv[1] - -0.525) < 1e-10, `expected -0.525, got ${xPinv[1]}`);

  // Regression #3: 1-voxel A=[1, -1], field=1, bounds=[-2, 2] -> quad_prog converges to [-0.5, 0.5]
  const xQp = optimizeShimGroup({
    coilMat: new Float64Array([1, -1]),
    nVoxels: 1,
    nChannels: 2,
    unshimmedVec: new Float64Array([1]),
    weights: new Float64Array([1]),
    bounds: [[-2, 2], [-2, 2]],
    method: "quad_prog",
  });
  assert.ok(Math.abs(xQp[0] - -0.5) < 1e-3, `expected ~-0.5, got ${xQp[0]}`);
  assert.ok(Math.abs(xQp[1] - 0.5) < 1e-3, `expected ~+0.5, got ${xQp[1]}`);

  // Same 1-voxel case WITH an L1 sum bound so 2n Goldfarb-Idnani path is also exercised
  const xQpL1 = optimizeShimGroup({
    coilMat: new Float64Array([1, -1]),
    nVoxels: 1,
    nChannels: 2,
    unshimmedVec: new Float64Array([1]),
    weights: new Float64Array([1]),
    bounds: [[-2, 2], [-2, 2]],
    coilSumGroups: [{ indices: [0, 1], sumMax: 1.5 }],
    method: "quad_prog",
  });
  assert.ok(Math.abs(xQpL1[0] - -0.5) < 1e-3, `2n QP expected ~-0.5, got ${xQpL1[0]}`);
  assert.ok(Math.abs(xQpL1[1] - 0.5) < 1e-3, `2n QP expected ~+0.5, got ${xQpL1[1]}`);

  // Round-2 Blocker #1: poorly scaled A = diag(10000, 1), field [1, 1], bounds [-3, 3]
  // Must match Python quadprog.solve_qp for unlimited, nonbinding L1=2, and binding L1=0.5!
  const diagMat = new Float64Array([10000, 0, 0, 1]);
  const diagField = new Float64Array([1, 1]);
  const diagW = new Float64Array([1, 1]);
  const diagBounds = [[-3, 3], [-3, 3]];

  const qpInf = optimizeShimGroup({
    coilMat: diagMat,
    nVoxels: 2,
    nChannels: 2,
    unshimmedVec: diagField,
    weights: diagW,
    bounds: diagBounds,
    method: "quad_prog",
  });
  assert.ok(Math.abs(qpInf[0] - -0.0001) < 1e-7, `diag unlimited x0=${qpInf[0]}`);
  assert.ok(Math.abs(qpInf[1] - -0.999996) < 1e-6, `diag unlimited x1=${qpInf[1]}`);

  const qpL1_2 = optimizeShimGroup({
    coilMat: diagMat,
    nVoxels: 2,
    nChannels: 2,
    unshimmedVec: diagField,
    weights: diagW,
    bounds: diagBounds,
    coilSumGroups: [{ indices: [0, 1], sumMax: 2 }],
    method: "quad_prog",
  });
  assert.ok(Math.abs(qpL1_2[0] - -0.0001) < 1e-7, `diag L1=2 x0=${qpL1_2[0]}`);
  assert.ok(Math.abs(qpL1_2[1] - -0.999996) < 1e-6, `diag L1=2 x1=${qpL1_2[1]}`);

  const qpL1_05 = optimizeShimGroup({
    coilMat: diagMat,
    nVoxels: 2,
    nChannels: 2,
    unshimmedVec: diagField,
    weights: diagW,
    bounds: diagBounds,
    coilSumGroups: [{ indices: [0, 1], sumMax: 0.5 }],
    method: "quad_prog",
  });
  assert.ok(Math.abs(qpL1_05[0] - -0.0001) < 1e-6, `diag L1=0.5 x0=${qpL1_05[0]}`);
  assert.ok(Math.abs(qpL1_05[1] - -0.4999) < 1e-5, `diag L1=0.5 x1=${qpL1_05[1]}`);
  assert.ok(Math.abs(qpL1_05[0]) + Math.abs(qpL1_05[1]) <= 0.5 + 1e-9);

  // Round-2 Blocker #2: zero field with bounds excluding zero must NOT bypass bounds
  const xZeroBound = optimizeShimGroup({
    coilMat: new Float64Array([1, 1]),
    nVoxels: 2,
    nChannels: 1,
    unshimmedVec: new Float64Array([0, 0]),
    weights: new Float64Array([1, 1]),
    bounds: [[1, 2]],
    method: "lin_lsq",
  });
  assert.ok(Math.abs(xZeroBound[0] - 1) < 1e-10, `zero-field bounded expected 1, got ${xZeroBound[0]}`);

  // Round-3 Blocker #2: nonzero regFactor=1 matches v1.5.0 across lin_lsq, pseudo_inverse, and quad_prog
  const regCoil = new Float64Array([1, 1, 1, 1]);
  const regUnsh = new Float64Array([1, 1, 1, 1]);
  const regW = new Float64Array([1, 1, 1, 1]);
  const regBounds = [[-10, 10]];
  const regLsq = optimizeShimGroup({
    coilMat: regCoil,
    nVoxels: 4,
    nChannels: 1,
    unshimmedVec: regUnsh,
    weights: regW,
    bounds: regBounds,
    method: "lin_lsq",
    regFactor: 1,
  });
  const regPinv = optimizeShimGroup({
    coilMat: regCoil,
    nVoxels: 4,
    nChannels: 1,
    unshimmedVec: regUnsh,
    weights: regW,
    bounds: regBounds,
    method: "pseudo_inverse",
    regFactor: 1,
  });
  const regQp = optimizeShimGroup({
    coilMat: regCoil,
    nVoxels: 4,
    nChannels: 1,
    unshimmedVec: regUnsh,
    weights: regW,
    bounds: regBounds,
    method: "quad_prog",
    regFactor: 1,
  });
  assert.ok(Math.abs(regLsq[0] - -0.5) < 1e-9, `reg lin_lsq expected -0.5, got ${regLsq[0]}`);
  assert.ok(Math.abs(regPinv[0] - -0.5) < 1e-9, `reg pinv expected -0.5, got ${regPinv[0]}`);
  assert.ok(Math.abs(regQp[0] - -0.952379138) < 1e-6, `reg quad_prog expected -0.952379, got ${regQp[0]}`);
});

test("constraint validation: infeasible L1, custom coefs_used, absolute order-0 guard, lin_lsq sum guard", () => {
  // Infeasible box [1, 2] with coef_sum_max = 0.1 must throw
  assert.throws(
    () =>
      projectBoxAndL1(
        new Float64Array([1.5]),
        new Float64Array([1]),
        new Float64Array([2]),
        0.1
      ),
    /infeasible/i
  );

  // Absolute Prisma f0 bounds without matching absolute coefs_used["0"] must throw
  assert.throws(
    () =>
      resolveScannerBounds("siemens_prisma_fit", [0], {
        externalConstraints: {
          coef_channel_minmax: { 0: [[123100100, 123263000]] },
        },
      }),
    /absolute/i
  );

  // Absolute Prisma ImagingFrequency shifts preset absoluteF0Bounds properly
  const bids = extractBidsScannerMetadata(
    {
      PatientPosition: "HFS",
      TablePosition: [0, 0, -50],
      ImagingFrequency: 123.2,
    },
    "siemens_prisma_fit"
  );
  assert.deepEqual(bids.isocenter, [0, 0, 50]);
  const f0Shifted = resolveScannerBounds("siemens_prisma_fit", [0], {
    coefsUsed: bids.coefsUsed,
  });
  assert.ok(f0Shifted.bounds[0][0] < 0 && f0Shifted.bounds[0][1] > 0);
  assert.ok(Math.abs(f0Shifted.bounds[0][0] - (123100100 - 123200000)) < 1);

  // Round-2 Blocker #2: BIDS ImagingFrequency + external delta bounds [-100, 100] must NOT subtract 123.2 MHz
  const deltaWithBidsFreq = resolveScannerBounds("siemens_prisma_fit", [0], {
    externalConstraints: { coef_channel_minmax: { 0: [[-100, 100]] } },
    coefsUsed: bids.coefsUsed,
  });
  assert.deepEqual(deltaWithBidsFreq.bounds, [[-100, 100]]);

  // Round-3 Blocker #1: one-sided absolute frequency bounds must normalize finite endpoints
  const oneSidedLo = resolveScannerBounds("siemens_prisma_fit", [0], {
    externalConstraints: { coef_channel_minmax: { 0: [[123199900, null]] } },
    coefsUsed: bids.coefsUsed,
  });
  assert.deepEqual(oneSidedLo.bounds, [[-100, Infinity]]);
  const oneSidedHi = resolveScannerBounds("siemens_prisma_fit", [0], {
    externalConstraints: { coef_channel_minmax: { 0: [[null, 123200010]] } },
    coefsUsed: bids.coefsUsed,
  });
  assert.deepEqual(oneSidedHi.bounds, [[-Infinity, 10]]);
  // Mixed delta + absolute endpoints must throw
  assert.throws(
    () =>
      resolveScannerBounds("siemens_prisma_fit", [0], {
        externalConstraints: { coef_channel_minmax: { 0: [[-100, 123200100]] } },
        coefsUsed: bids.coefsUsed,
      }),
    /Ambiguous/i
  );

  // Explicit mismatch inside same JSON (delta bounds + absolute coefs_used) must throw
  assert.throws(
    () =>
      resolveScannerBounds("siemens_prisma_fit", [0], {
        externalConstraints: {
          coef_channel_minmax: { 0: [[-100, 100]] },
          coefs_used: { 0: [123200000] },
        },
      }),
    /incompatible/i
  );

  // Round-2/3 BIDS geometry: HFDR + [10, 20, 30] -> [20, -10, -30]; unsupported PatientPosition throws even without TablePosition
  const hfdr = extractBidsScannerMetadata({
    PatientPosition: "HFDR",
    TablePosition: [10, 20, 30],
  });
  assert.deepEqual(hfdr.isocenter, [20, -10, -30]);
  assert.throws(
    () =>
      extractBidsScannerMetadata({
        PatientPosition: "UNKNOWN_POS",
        TablePosition: [10, 20, 30],
      }),
    /Unsupported BIDS PatientPosition/i
  );
  assert.throws(
    () =>
      extractBidsScannerMetadata({
        PatientPosition: "UNKNOWN_POS",
      }),
    /Unsupported BIDS PatientPosition/i
  );

  // Empty custom bound list and malformed coefs_used must throw
  const dimsTiny = [4, 4, 2];
  const affTiny = makeAffine([4, 4, 4], [-6, -6, -2]);
  const nTiny = 32;
  assert.throws(
    () =>
      runB0Shimming({
        fieldmapHz: new Float64Array(nTiny).fill(5),
        fmapDims: dimsTiny,
        fmapAffine: affTiny,
        maskData: new Uint8Array(nTiny).fill(1),
        customCoilFrames: [new Float64Array(nTiny).fill(1)],
        customCoilDims: dimsTiny,
        customCoilAffine: affTiny,
        customCoilConstraints: { coef_channel_minmax: { coil: [] } },
        options: { includeScannerCoil: false, orders: [], shimMode: "volume" },
      }),
    /define 0 channels/i
  );
  assert.throws(
    () =>
      runB0Shimming({
        fieldmapHz: new Float64Array(nTiny).fill(5),
        fmapDims: dimsTiny,
        fmapAffine: affTiny,
        maskData: new Uint8Array(nTiny).fill(1),
        customCoilFrames: [new Float64Array(nTiny).fill(1)],
        customCoilDims: dimsTiny,
        customCoilAffine: affTiny,
        customCoilConstraints: { coef_channel_minmax: { coil: [[-2, 2]] }, coefs_used: "invalid" },
        options: { includeScannerCoil: false, orders: [], shimMode: "volume" },
      }),
    /Invalid custom coil coefs_used/i
  );

  // Custom coil coefs_used must shift bounds ([-2, 2] with used=1.9 -> max delta 0.1)
  const dims = [4, 4, 2];
  const aff = makeAffine([4, 4, 4], [-6, -6, -2]);
  const n = 32;
  const coilFrame = new Float64Array(n).fill(1);
  const fmap = new Float64Array(n).fill(-5);
  const mask = new Uint8Array(n).fill(1);
  const resCustom = runB0Shimming({
    fieldmapHz: fmap,
    fmapDims: dims,
    fmapAffine: aff,
    maskData: mask,
    customCoilFrames: [coilFrame],
    customCoilDims: dims,
    customCoilAffine: aff,
    customCoilConstraints: {
      name: "TightCustom",
      coef_channel_minmax: { coil: [[-2, 2]] },
      coefs_used: [1.9],
      coef_sum_max: null,
    },
    options: {
      includeScannerCoil: false,
      orders: [],
      shimMode: "volume",
      optimizerMethod: "lin_lsq",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  assert.ok(
    resCustom.coefs[0][0] <= 0.1 + 1e-9,
    `expected custom coil delta <= 0.1, got ${resCustom.coefs[0][0]}`
  );

  // lin_lsq must reject finite coef_sum_max
  assert.throws(
    () =>
      runB0Shimming({
        fieldmapHz: fmap,
        fmapDims: dims,
        fmapAffine: aff,
        maskData: mask,
        customCoilFrames: [coilFrame],
        customCoilDims: dims,
        customCoilAffine: aff,
        customCoilConstraints: {
          name: "SumLimited",
          coef_channel_minmax: { coil: [[-2, 2]] },
          coef_sum_max: 1.0,
        },
        options: {
          includeScannerCoil: false,
          orders: [],
          shimMode: "volume",
          optimizerMethod: "lin_lsq",
          maskDilationKernel: "None",
          maskDilationSize: 1,
        },
      }),
    /quad_prog/i
  );
});

test("target-geometry resampling, NaN exclusion, 2D extension, per-coil TXT, and TSV sanitization", () => {
  // Regression #1: 4-slice field map [10, 20, 30, 40] with 2-slice target at 2x z-spacing
  const fmapDims = [4, 4, 4];
  const fmapAff = makeAffine([4, 4, 4], [0, 0, 0]);
  const targetDims = [4, 4, 2];
  const targetAff = makeAffine([4, 4, 8], [0, 0, 2]); // z=2 covers fmap z=0,1; z=10 covers fmap z=2,3
  const fmap = new Float64Array(4 * 4 * 4);
  const mask = new Uint8Array(4 * 4 * 4).fill(1);
  for (let k = 0; k < 4; k += 1) {
    const val = (k + 1) * 10;
    for (let j = 0; j < 4; j += 1) {
      for (let i = 0; i < 4; i += 1) fmap[i + 4 * (j + 4 * k)] = val;
    }
  }
  const resDiff = runB0Shimming({
    fieldmapHz: fmap,
    fmapDims,
    fmapAffine: fmapAff,
    targetDims,
    targetAffine: targetAff,
    maskData: mask,
    options: {
      orders: [0],
      scannerPreset: "generic_unconstrained",
      shimMode: "ascending",
      optimizerMethod: "lin_lsq",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  assert.equal(resDiff.sliceCoefs.length, 2);
  // Target slice 0 and slice 1 each average across the overlapping fmap slices -> residual RMSE is strictly nonzero (~6-8 Hz, NOT fake 0!)
  assert.ok(resDiff.metrics.overall.shimmed.rmse > 4.0 && resDiff.metrics.overall.shimmed.rmse < 10.0);
  assert.ok(resDiff.metrics.overall.rmseReductionPct < 85);

  // Regression #8: NaN sample excluded from ROI ([10, NaN] -> f0=10 Hz, NOT 5 Hz)
  const nanFmap = new Float64Array(4 * 4 * 1).fill(10);
  nanFmap[0] = Number.NaN;
  const nanMask = new Uint8Array(16).fill(1);
  const res2d = runB0Shimming({
    fieldmapHz: nanFmap,
    fmapDims: [4, 4, 1],
    fmapAffine: makeAffine([4, 4, 4], [0, 0, 0]),
    maskData: nanMask,
    options: {
      orders: [0],
      scannerPreset: "generic_unconstrained",
      shimMode: "volume",
      optimizerMethod: "lin_lsq",
      maskDilationKernel: "sphere",
      maskDilationSize: 3, // Also exercises thin-volume 2D extension!
    },
  });
  assert.equal(res2d.extendedDuringOptimization, true);
  assert.equal(res2d.metrics.overall.unshimmed.voxels, 15);
  assert.ok(Math.abs(res2d.coefs[0][0] - 10) < 1e-9, `expected 10 Hz, got ${res2d.coefs[0][0]}`);

  // Non-finite custom coil profile must throw
  const badCoil = new Float64Array(16).fill(1);
  badCoil[3] = Number.NaN;
  assert.throws(
    () =>
      runB0Shimming({
        fieldmapHz: new Float64Array(16).fill(10),
        fmapDims: [4, 4, 1],
        fmapAffine: makeAffine([4, 4, 4], [0, 0, 0]),
        maskData: nanMask,
        customCoilFrames: [badCoil],
        customCoilDims: [4, 4, 1],
        customCoilAffine: makeAffine([4, 4, 4], [0, 0, 0]),
        options: { includeScannerCoil: false, orders: [], shimMode: "volume" },
      }),
    /non-finite/i
  );

  // Per-coil TXT export for combined custom + scanner coils & TSV control-char rejection
  const goodCoil = new Float64Array(16).fill(2);
  const combined = runB0Shimming({
    fieldmapHz: new Float64Array(16).fill(10),
    fmapDims: [4, 4, 1],
    fmapAffine: makeAffine([4, 4, 4], [0, 0, 0]),
    maskData: nanMask,
    customCoilFrames: [goodCoil],
    customCoilDims: [4, 4, 1],
    customCoilAffine: makeAffine([4, 4, 4], [0, 0, 0]),
    customCoilConstraints: {
      name: "ACDC",
      coef_channel_minmax: { coil: [[-5, 5]] },
      Units: "A",
    },
    options: {
      includeScannerCoil: true,
      orders: [0],
      scannerPreset: "siemens_prisma_fit",
      shimMode: "volume",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  const perCoil = formatPerCoilTxtFiles(combined);
  assert.equal(perCoil.length, 2);
  assert.match(perCoil[0].fileName, /^coefs_coil0_ACDC\.txt$/);
  assert.match(perCoil[1].fileName, /^coefs_coil1_/);
  // Each file has exactly its own coil's channel count (1 column each)
  assert.equal(perCoil[0].content.trim().split(",").filter((s) => s.trim()).length, 1);
  assert.equal(perCoil[1].content.trim().split(",").filter((s) => s.trim()).length, 1);

  // Reversed target affine (same slice count, opposite z direction): TSV must NOT append misaligned coefs
  const revFmapAff = makeAffine([4, 4, 4], [0, 0, 0]);
  const revTargetAff = [
    [4, 0, 0, 0],
    [0, 4, 0, 0],
    [0, 0, -4, 4],
    [0, 0, 0, 1],
  ];
  const revFmap = new Float64Array(4 * 4 * 2);
  for (let i = 0; i < 16; i += 1) revFmap[i] = 10;
  for (let i = 16; i < 32; i += 1) revFmap[i] = 20;
  const resRev = runB0Shimming({
    fieldmapHz: revFmap,
    fmapDims: [4, 4, 2],
    fmapAffine: revFmapAff,
    targetDims: [4, 4, 2],
    targetAffine: revTargetAff,
    maskData: new Uint8Array(32).fill(1),
    options: {
      orders: [0],
      scannerPreset: "generic_unconstrained",
      shimMode: "ascending",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  assert.equal(resRev.gridsAligned, false);
  assert.ok(resRev.metrics.overall.shimmed.rmse < 1e-9);
  const revTsvHeader = formatSliceMetricsTsv(resRev).split("\n")[0];
  assert.ok(!revTsvHeader.includes("f0_"), `reversed target must not append coefs to fmap TSV: ${revTsvHeader}`);

  // Empty slice group under bounds excluding zero must clamp to feasible bound (not 0)
  const emptySliceMask = new Uint8Array(32);
  for (let i = 0; i < 16; i += 1) emptySliceMask[i] = 1; // slice 1 is completely empty
  const resEmptyBound = runB0Shimming({
    fieldmapHz: revFmap,
    fmapDims: [4, 4, 2],
    fmapAffine: revFmapAff,
    maskData: emptySliceMask,
    options: {
      orders: [0],
      scannerPreset: "generic_unconstrained",
      externalScannerConstraints: { coef_channel_minmax: { 0: [[2, 50]] } },
      shimMode: "ascending",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  assert.ok(resEmptyBound.sliceCoefs[1][0] >= 2 - 1e-9, `empty slice bypassed bound: ${resEmptyBound.sliceCoefs[1][0]}`);

  // Control characters in Units must be rejected
  assert.throws(
    () =>
      runB0Shimming({
        fieldmapHz: new Float64Array(16).fill(10),
        fmapDims: [4, 4, 1],
        fmapAffine: makeAffine([4, 4, 4], [0, 0, 0]),
        maskData: nanMask,
        customCoilFrames: [goodCoil],
        customCoilDims: [4, 4, 1],
        customCoilAffine: makeAffine([4, 4, 4], [0, 0, 0]),
        customCoilConstraints: {
          name: "BadUnit",
          coef_channel_minmax: { coil: [[-5, 5]] },
          Units: "A\t=HYPERLINK(\"http://bad\")",
        },
        options: { includeScannerCoil: false, orders: [], shimMode: "volume" },
      }),
    /control character/i
  );
});

test("independent Shimming Toolbox v1.5.0 container reference fixtures (oblique static, soft QP, diff-grid dynamic)", () => {
  // Constants recorded verbatim from CVMFS shimming-toolbox v1.5.0 Python container
  const dims = [6, 6, 4];
  const aff = [
    [3.0, 0.5, 0.0, -9.0],
    [-0.5, 3.0, 0.0, -8.5],
    [0.0, 0.0, 4.0, -6.0],
    [0.0, 0.0, 0.0, 1.0],
  ];
  const { x, y, z } = generateMeshgrid(dims, aff);
  const n = dims[0] * dims[1] * dims[2];
  const field = new Float64Array(n);
  const mask = new Float64Array(n);
  const softMask = new Float64Array(n);
  let idx = 0;
  for (let k = 0; k < dims[2]; k += 1) {
    for (let j = 0; j < dims[1]; j += 1) {
      for (let i = 0; i < dims[0]; i += 1) {
        field[idx] = 45.0 + 18.0 * Math.sin(0.15 * x[idx]) - 14.0 * Math.cos(0.12 * y[idx]) + 0.8 * z[idx] + 0.06 * x[idx] * z[idx];
        const m = i === 0 || j === 5 ? 0 : 1;
        mask[idx] = m;
        softMask[idx] = m * (0.25 + 0.75 * Math.exp(-((x[idx] / 12) ** 2 + (y[idx] / 12) ** 2)));
        idx += 1;
      }
    }
  }

  // Case 1: oblique static volume (lin_lsq)
  const refStaticCoefs = [
    32.007218523732156, 57.50168980267303, 5.354998717450982, 18.789276111430834,
    426.0573779416558, -704.5978541785928, -8.20782266620412e-13, 1323.905909766373,
    12.351940039556737,
  ];
  const res1 = runB0Shimming({
    fieldmapHz: field,
    fmapDims: dims,
    fmapAffine: aff,
    maskData: mask,
    options: {
      orders: [0, 1, 2],
      scannerPreset: "siemens_prisma_fit",
      shimMode: "volume",
      optimizerMethod: "lin_lsq",
      maskDilationKernel: "sphere",
      maskDilationSize: 3,
    },
  });
  for (let c = 0; c < 9; c += 1) {
    assert.ok(
      Math.abs(res1.coefs[0][c] - refStaticCoefs[c]) < 1e-6,
      `static ch ${c}: got ${res1.coefs[0][c]}, ref ${refStaticCoefs[c]}`
    );
  }
  assert.ok(Math.abs(res1.metrics.overall.unshimmed.rmse - 38.09769641132441) < 1e-9);
  assert.ok(Math.abs(res1.metrics.overall.shimmed.rmse - 0.743146669170718) < 1e-9);

  // Case 2: oblique soft weighted mask + quad_prog (verifies 3D EDT dilation + exact 2e-6 QP objective)
  const refSoftQp = [
    31.322646761612106, 50.83590579421129, 15.478624530998312, 18.559002679578075,
    0.1947310140215642, -0.6726495868872591, -0.12810572187609212, 0.4681189189591194,
    -0.5523176645610921,
  ];
  const res2 = runB0Shimming({
    fieldmapHz: field,
    fmapDims: dims,
    fmapAffine: aff,
    maskData: softMask,
    options: {
      orders: [0, 1, 2],
      scannerPreset: "siemens_prisma_fit",
      shimMode: "volume",
      optimizerMethod: "quad_prog",
      maskDilationKernel: "sphere",
      maskDilationSize: 3,
    },
  });
  for (let c = 0; c < 9; c += 1) {
    assert.ok(
      Math.abs(res2.coefs[0][c] - refSoftQp[c]) < 1e-3,
      `soft QP ch ${c}: got ${res2.coefs[0][c]}, ref ${refSoftQp[c]}`
    );
  }

  // Case 3: different-grid 3-slice target at 2x z-spacing on 6-slice fieldmap (dynamic ascending)
  const d6 = [6, 6, 6];
  const aff6 = makeAffine([3, 3, 4], [-9, -8.5, -10]);
  const { x: x6, y: y6, z: z6 } = generateMeshgrid(d6, aff6);
  const f6 = new Float64Array(6 * 6 * 6);
  const m6 = new Float64Array(6 * 6 * 6);
  let i6 = 0;
  for (let k = 0; k < 6; k += 1) {
    for (let j = 0; j < 6; j += 1) {
      for (let i = 0; i < 6; i += 1) {
        f6[i6] = 45.0 + 18.0 * Math.sin(0.15 * x6[i6]) - 14.0 * Math.cos(0.12 * y6[i6]) + 0.8 * z6[i6] + 0.06 * x6[i6] * z6[i6] + 0.02 * z6[i6] * z6[i6];
        m6[i6] = i === 0 || j === 5 ? 0 : 1;
        i6 += 1;
      }
    }
  }
  const t3Dims = [6, 6, 3];
  const t3Aff = makeAffine([3, 3, 8], [-9, -8.5, -8]);
  const refDyn3 = [
    [
      32.35492264234896, 56.413468050566514, 4.59613452090014, 12.342201840026071,
      336.1523811396522, -704.5978541785936, -7.843198313040034e-12, 1077.716299409755,
      -4.97029560890375e-13,
    ],
    [
      32.96423343174774, 56.41346805056523, 6.174673993210071, 18.78927611142914,
      -295.2634077843427, -704.5978541785933, -1.3703611397118837e-13, 1077.7162994097575,
      5.942752293031926e-13,
    ],
    [
      32.35492264234896, 56.41346805056754, 4.596134520900122, 25.23635038283232,
      336.1523811396494, -704.5978541785937, 3.229749800937043e-12, 1077.7162994097523,
      9.182540048265338e-13,
    ],
  ];
  const res3 = runB0Shimming({
    fieldmapHz: f6,
    fmapDims: d6,
    fmapAffine: aff6,
    targetDims: t3Dims,
    targetAffine: t3Aff,
    maskData: m6,
    options: {
      orders: [0, 1, 2],
      scannerPreset: "siemens_prisma_fit",
      shimMode: "ascending",
      optimizerMethod: "lin_lsq",
      maskDilationKernel: "sphere",
      maskDilationSize: 3,
    },
  });
  assert.equal(res3.coefs.length, 3);
  for (let s = 0; s < 3; s += 1) {
    for (let c = 0; c < 9; c += 1) {
      assert.ok(
        Math.abs(res3.coefs[s][c] - refDyn3[s][c]) < 1e-6,
        `diff-grid slice ${s} ch ${c}: got ${res3.coefs[s][c]}, ref ${refDyn3[s][c]}`
      );
    }
  }
});

test("quad_prog respects both box bounds and per-coil sum-of-currents L1 limit", () => {
  const proj = projectBoxAndL1(
    new Float64Array([3, -4, 2, -1]),
    new Float64Array([-2.5, -2.5, -2.5, -2.5]),
    new Float64Array([2.5, 2.5, 2.5, 2.5]),
    4.0
  );
  const sumAbs = proj.reduce((acc, v) => acc + Math.abs(v), 0);
  assert.ok(Math.abs(sumAbs - 4.0) < 1e-10);
  for (const v of proj) assert.ok(v >= -2.5 - 1e-12 && v <= 2.5 + 1e-12);

  const dims = [8, 8, 4];
  const affine = makeAffine([4, 4, 5], [-14, -14, -8]);
  const n = dims[0] * dims[1] * dims[2];
  const { x, y, z } = generateMeshgrid(dims, affine);
  const customFrames = [x, y, z].map((arr) => Float64Array.from(arr, (v) => v * 0.5));
  const fieldmapHz = new Float64Array(n);
  const mask = new Uint8Array(n).fill(1);
  for (let i = 0; i < n; i += 1) {
    fieldmapHz[i] = -(2.0 * customFrames[0][i] - 3.0 * customFrames[1][i] + 1.5 * customFrames[2][i]);
  }
  const res = runB0Shimming({
    fieldmapHz,
    fmapDims: dims,
    fmapAffine: affine,
    maskData: mask,
    customCoilFrames: customFrames,
    customCoilDims: dims,
    customCoilAffine: affine,
    customCoilConstraints: {
      name: "TestArray",
      coef_channel_minmax: { coil: [[-2.5, 2.5], [-2.5, 2.5], [-2.5, 2.5]] },
      coef_sum_max: 3.0,
    },
    options: {
      includeScannerCoil: false,
      orders: [],
      shimMode: "volume",
      optimizerMethod: "quad_prog",
      maskDilationKernel: "None",
      maskDilationSize: 1,
    },
  });
  const c = res.coefs[0];
  const l1 = c.reduce((s, v) => s + Math.abs(v), 0);
  assert.ok(l1 <= 3.0 + 1e-6, `Expected L1 sum <= 3.0, got ${l1}`);
  for (const v of c) assert.ok(v >= -2.5 - 1e-6 && v <= 2.5 + 1e-6);
  assert.ok(res.metrics.overall.shimmed.rmse < res.metrics.overall.unshimmed.rmse);

  // Verify exports and coefsUsed bound shifting
  const txt = formatSlicewiseCoilTxt(res.sliceCoefs);
  assert.equal(txt.trim().split("\n").length, dims[2]);
  const tsv = formatSliceMetricsTsv(res);
  assert.equal(tsv.trim().split("\n").length, dims[2] + 1);
  const parsedJson = JSON.parse(formatShimJson(res, { inputMode: "fieldmap_hz" }));
  assert.equal(parsedJson.schema, "neurodesk.shim-toolbox.v1");
  assert.equal(parsedJson.provenance.inputMode, "fieldmap_hz");

  const shifted = resolveScannerBounds("siemens_prisma_fit", [1], {
    coefsUsed: { 1: [1000, -500, 0] },
  });
  assert.deepEqual(shifted.bounds, [
    [-3300, 1300],
    [-1800, 2800],
    [-2300, 2300],
  ]);
});
