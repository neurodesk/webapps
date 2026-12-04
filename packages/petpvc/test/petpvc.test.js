import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';

import {
  ITK_DIVIDE_EPS,
  MAX_FWHM_VOXELS,
  computeRegionStats,
  createGaussianConvolver,
  formatNativeGtmTsv,
  formatRegionalCsv,
  fwhmToVarianceMm,
  generateItkGaussianKernel,
  gridMismatchRefusal,
  methodRequiresMask,
  petpvcNativeCommands,
  readMaskNifti,
  readPetNifti,
  resolveVoxelVariances,
  runGtm,
  runIy,
  runPetpvc,
  runRbv,
  runRl,
  solveSvd,
  writeCorrectedPetNifti,
} from '../src/index.js';

function makeNifti1({
  dims,
  pixdim = [1, 2, 2, 2, 1],
  datatype = 16,
  data,
  sclSlope = 1,
  sclInter = 0,
  sformCode = 1,
  qformCode = 0,
  srow = null,
  quatern = [0, 0, 0, 0, 0, 0],
  xyztUnits = 2,
  littleEndian = true,
  gzip = false,
}) {
  const bytesPerVoxel = datatype === 2 ? 1 : datatype === 4 ? 2 : datatype === 16 ? 4 : datatype === 64 ? 8 : 4;
  const totalVoxels = dims.slice(1, dims[0] + 1).reduce((a, b) => a * b, 1);
  const voxOffset = 352;
  const buf = new ArrayBuffer(voxOffset + totalVoxels * bytesPerVoxel);
  const view = new DataView(buf);
  view.setInt32(0, 348, littleEndian);
  for (let i = 0; i < dims.length; i++) view.setInt16(40 + i * 2, dims[i], littleEndian);
  view.setInt16(70, datatype, littleEndian);
  view.setInt16(72, bytesPerVoxel * 8, littleEndian);
  for (let i = 0; i < pixdim.length; i++) view.setFloat32(76 + i * 4, pixdim[i], littleEndian);
  view.setFloat32(108, voxOffset, littleEndian);
  view.setFloat32(112, sclSlope, littleEndian);
  view.setFloat32(116, sclInter, littleEndian);
  view.setUint8(123, xyztUnits);
  view.setInt16(252, qformCode, littleEndian);
  view.setInt16(254, sformCode, littleEndian);
  for (let i = 0; i < 6; i++) view.setFloat32(256 + i * 4, quatern[i], littleEndian);

  const mat = srow ?? [
    [pixdim[1], 0, 0, 0],
    [0, pixdim[2], 0, 0],
    [0, 0, pixdim[3], 0],
  ];
  if (sformCode > 0) {
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 4; c++) {
        view.setFloat32(280 + (r * 4 + c) * 4, mat[r][c], littleEndian);
      }
    }
  }
  const magic = [0x6e, 0x2b, 0x31, 0x00];
  for (let i = 0; i < 4; i++) view.setUint8(344 + i, magic[i]);

  for (let i = 0; i < totalVoxels; i++) {
    const off = voxOffset + i * bytesPerVoxel;
    const v = data[i];
    if (datatype === 2) view.setUint8(off, v);
    else if (datatype === 4) view.setInt16(off, v, littleEndian);
    else if (datatype === 16) view.setFloat32(off, v, littleEndian);
    else if (datatype === 64) view.setFloat64(off, v, littleEndian);
  }
  const bytes = new Uint8Array(buf);
  return gzip ? new Uint8Array(gzipSync(bytes)) : bytes;
}

function makeDiscreteMask(dims, labels) {
  const seen = new Set(labels);
  const labelIds = [...seen].sort((a, b) => a - b);
  return {
    kind: 'discrete',
    dims,
    voxels: labels.length,
    labels: new Int16Array(labels),
    labelIds,
    indexByLabel: new Map(labelIds.map((id, idx) => [id, idx])),
    regionCount: labelIds.length,
  };
}

function makeFuzzyMask(dims, channels) {
  const R = channels.length;
  const n = dims[0] * dims[1] * dims[2];
  const data = new Float32Array(R * n);
  for (let r = 0; r < R; r++) data.set(channels[r], r * n);
  return {
    kind: 'fuzzy',
    dims,
    voxels: n,
    data,
    labelIds: Array.from({ length: R }, (_, i) => i + 1),
    regionCount: R,
  };
}

test('ITK Gaussian operator: narrow, zero-variance, wide 65-tap cap, and >29-voxel refusal', () => {
  // Zero variance -> null (identity pass)
  assert.equal(generateItkGaussianKernel(0), null);

  // Small variance still yields min radius 1 (3 taps)
  const kTiny = generateItkGaussianKernel(1e-4);
  assert.equal(kTiny.length, 3);
  assert.ok(Math.abs(kTiny.reduce((a, b) => a + b, 0) - 1) < 1e-12);

  // Wide FWHM=30 mm on 1 mm spacing -> ITK 5.4.8 half-kernel cap 32 -> 65 taps, symmetric, normalized
  const [v30] = fwhmToVarianceMm([30, 0, 0]);
  const k30 = generateItkGaussianKernel(v30);
  assert.equal(k30.length, 65);
  assert.ok(Math.abs(k30.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.ok(Math.abs(k30[32 + 16] - 0.01439076) < 1e-6);
  for (let i = 0; i < 32; i++) {
    assert.equal(k30[i], k30[64 - i]);
  }

  // Refuses FWHM > 29 voxels (truncation guard)
  assert.throws(
    () => resolveVoxelVariances([MAX_FWHM_VOXELS + 1, 5, 5], [1, 1, 1]),
    /exceeds the 29-voxel limit/,
  );

  // Refuses negative or NaN FWHM
  assert.throws(() => resolveVoxelVariances([-1, 4, 4], [2, 2, 2]), /finite non-negative/);
  assert.throws(() => resolveVoxelVariances([Number.NaN, 4, 4], [2, 2, 2]), /finite non-negative/);

  // Convolver preserves constant image exactly under ZeroFluxNeumann boundary
  const dims = [8, 7, 6];
  const n = dims[0] * dims[1] * dims[2];
  const conv = createGaussianConvolver(dims, [2, 2, 3], [5, 5, 6]);
  const constant = new Float32Array(n).fill(42.5);
  const out = new Float32Array(n);
  conv.blur(constant, out);
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(out[i] - 42.5) < 1e-4);
  }
});

test('solveSvd solves well-conditioned systems and refuses singular or ill-conditioned matrices', () => {
  const A = new Float64Array([
    3, 1,
    1, 2,
  ]);
  const b = new Float64Array([9, 8]);
  const res = solveSvd(A, b, 2);
  assert.ok(Math.abs(res.solution[0] - 2) < 1e-12);
  assert.ok(Math.abs(res.solution[1] - 3) < 1e-12);
  assert.equal(res.rank, 2);
  assert.ok(res.conditionNumber < 5);

  // Exact rank-deficient matrix -> refused (no silent Tikhonov)
  const singular = new Float64Array([
    1, 2,
    2, 4,
  ]);
  assert.throws(() => solveSvd(singular, b, 2), /rank-deficient|ill-conditioned/i);

  // Ill-conditioned matrix (cond = 1e8 > 1e6) -> refused
  const illCond = new Float64Array([
    1, 0,
    0, 1e-8,
  ]);
  assert.throws(() => solveSvd(illCond, b, 2), /ill-conditioned/i);
});

test('GTM exact interior analytical recovery and edge-touching blurred denominator D_i != sum(M_i)', () => {
  const dims = [16, 16, 16];
  const spacing = [2, 2, 2];
  const fwhm = [5, 5, 5];
  const n = dims[0] * dims[1] * dims[2];

  // Part A: Interior regions away from grid faces -> exact analytical recovery
  const interiorLabels = new Int16Array(n);
  for (let z = 4; z < 12; z++) {
    for (let y = 4; y < 12; y++) {
      for (let x = 4; x < 12; x++) {
        const idx = x + 16 * (y + 16 * z);
        interiorLabels[idx] = x < 8 ? 1 : 2;
      }
    }
  }
  const interiorMask = makeDiscreteMask(dims, interiorLabels);
  const trueMeans = [1.0, 5.0, 12.0];
  const truth = new Float32Array(n);
  for (let i = 0; i < n; i++) truth[i] = trueMeans[interiorLabels[i]];

  const conv = createGaussianConvolver(dims, spacing, fwhm);
  const blurredPet = new Float32Array(n);
  conv.blur(truth, blurredPet);

  const gtmInterior = runGtm({ pet: blurredPet, mask: interiorMask, dims, spacingMm: spacing, fwhmMm: fwhm });
  for (let r = 0; r < 3; r++) {
    assert.ok(
      Math.abs(gtmInterior.correctedMeans[r] - trueMeans[r]) < 1e-4,
      `Interior GTM region ${r}: got ${gtmInterior.correctedMeans[r]}, expected ${trueMeans[r]}`,
    );
  }

  // Part B: Thin (1-voxel) region touching x=0 -> ZeroFluxNeumann makes D_1 > sum(M_1),
  // so gtmObservations[1] differs from rawMeans[1] even on a constant PET volume (matching PETPVC).
  const edgeLabels = new Int16Array(n);
  for (let z = 0; z < 6; z++) {
    for (let y = 0; y < 6; y++) {
      edgeLabels[0 + 16 * (y + 16 * z)] = 1;
    }
  }
  const edgeMask = makeDiscreteMask(dims, edgeLabels);
  const constPet = new Float32Array(n).fill(10.0);
  const gtmEdge = runGtm({ pet: constPet, mask: edgeMask, dims, spacingMm: spacing, fwhmMm: fwhm });
  assert.ok(gtmEdge.blurredRegionSums[1] > gtmEdge.regionSums[1] + 2, 'Edge-touching D_1 must exceed sum(M_1)');
  assert.ok(Math.abs(gtmEdge.rawMeans[1] - 10.0) < 1e-6);
  assert.ok(gtmEdge.gtmObservations[1] < 9.5, 'Edge region gtmObservation must differ from rawMean');
});

test('RBV and IY zero-denominator safety: writes 0 instead of FLT_MAX/Inf/NaN and counts voxels', () => {
  // 4D mask lacking background -> far voxels have blurredPseudoPet = 0 while PET > 0
  const dims = [16, 16, 16];
  const spacing = [2, 2, 2];
  const fwhm = [2, 2, 2];
  const n = dims[0] * dims[1] * dims[2];

  const c1 = new Float32Array(n);
  const c2 = new Float32Array(n);
  for (let z = 6; z < 10; z++) {
    for (let y = 6; y < 10; y++) {
      for (let x = 6; x < 8; x++) c1[x + 16 * (y + 16 * z)] = 1.0;
      for (let x = 8; x < 10; x++) c2[x + 16 * (y + 16 * z)] = 1.0;
    }
  }
  const mask = makeFuzzyMask(dims, [c1, c2]);
  const pet = new Float32Array(n).fill(5.0);
  for (let i = 0; i < n; i++) {
    if (c1[i] > 0) pet[i] = 20.0;
    if (c2[i] > 0) pet[i] = 10.0;
  }

  const rbv = runRbv({ pet, mask, dims, spacingMm: spacing, fwhmMm: fwhm });
  assert.ok(rbv.zeroDenominatorVoxels > 0, 'Expected zero-denominator voxels outside mask reach');
  assert.ok(rbv.warnings.some((w) => w.includes('near-zero blurred pseudo-PET')));
  for (let i = 0; i < n; i++) {
    assert.ok(Number.isFinite(rbv.correctedPet[i]), `RBV voxel ${i} must stay finite`);
  }
  // Far corner voxel (0,0,0) has 0 blurred pseudo-PET -> safely 0 (not FLT_MAX * 5 = Inf)
  assert.equal(rbv.correctedPet[0], 0);

  const iy = runIy({ pet, mask, dims, spacingMm: spacing, fwhmMm: fwhm, iterations: 10 });
  assert.ok(iy.zeroDenominatorVoxels > 0);
  assert.ok(iy.warnings.some((w) => w.includes('near-zero blurred pseudo-PET')));
  for (let i = 0; i < n; i++) {
    assert.ok(Number.isFinite(iy.correctedPet[i]), `IY voxel ${i} must stay finite (no NaN cascade)`);
  }
  assert.equal(iy.correctedPet[0], 0);
  assert.ok(ITK_DIVIDE_EPS > 1e-8 && ITK_DIVIDE_EPS < 1.3e-8);
});

test('IY with overlapping 4D fuzzy mask and negative PET voxels converges cleanly without NaN', () => {
  const dims = [12, 12, 12];
  const spacing = [2, 2, 2];
  const fwhm = [4, 4, 4];
  const n = dims[0] * dims[1] * dims[2];

  const c0 = new Float32Array(n);
  const c1 = new Float32Array(n);
  const c2 = new Float32Array(n);
  const pet = new Float32Array(n);
  for (let z = 0; z < 12; z++) {
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 12; x++) {
        const i = x + 12 * (y + 12 * z);
        if (x >= 3 && x < 7 && y >= 3 && y < 9 && z >= 3 && z < 9) {
          c1[i] = 0.75;
          c2[i] = 0.25;
          pet[i] = 15.0;
        } else if (x >= 7 && x < 10 && y >= 3 && y < 9 && z >= 3 && z < 9) {
          c1[i] = 0.2;
          c2[i] = 0.8;
          pet[i] = 8.0;
        } else {
          c0[i] = 1.0;
          pet[i] = x === 0 && y === 0 && z === 0 ? -3.0 : 1.0;
        }
      }
    }
  }
  const mask = makeFuzzyMask(dims, [c0, c1, c2]);
  const iy = runIy({ pet, mask, dims, spacingMm: spacing, fwhmMm: fwhm, iterations: 5 });
  assert.ok(iy.conditionNumber > 1.0 && iy.conditionNumber < 20.0);
  for (let i = 0; i < n; i++) assert.ok(Number.isFinite(iy.correctedPet[i]));
  assert.ok(iy.correctedMeans[1] > iy.rawMeans[1], 'Hot region should increase after IY PVC');
});

test('RL clips negative PET, preserves non-negativity, increases hot-spot contrast, and works mask-free', () => {
  const dims = [16, 16, 16];
  const spacing = [2, 2, 2];
  const fwhm = [4, 4, 4];
  const n = dims[0] * dims[1] * dims[2];

  const truth = new Float32Array(n).fill(1.0);
  for (let z = 6; z < 10; z++) {
    for (let y = 6; y < 10; y++) {
      for (let x = 6; x < 10; x++) {
        truth[x + 16 * (y + 16 * z)] = 10.0;
      }
    }
  }
  const conv = createGaussianConvolver(dims, spacing, fwhm);
  const blurred = new Float32Array(n);
  conv.blur(truth, blurred);
  blurred[0] = -2.5; // Negative reconstruction noise voxel

  const rl = runRl({ pet: blurred, dims, spacingMm: spacing, fwhmMm: fwhm, iterations: 10 });
  assert.equal(rl.logLikelihoods.length, 10);
  assert.ok(rl.warnings.some((w) => w.includes('Clipped 1 negative PET voxels')));
  assert.equal(rl.correctedPet[0], 0);
  const centerIdx = 7 + 16 * (7 + 16 * 7);
  assert.ok(rl.correctedPet[centerIdx] > blurred[centerIdx], 'RL should restore blurred hot-spot peak');
  for (let i = 0; i < n; i++) {
    assert.ok(Number.isFinite(rl.correctedPet[i]) && rl.correctedPet[i] >= 0);
  }
});

test('NIfTI reader/writer edge cases and strict input refusals', async () => {
  const dims3 = [3, 6, 6, 6];
  const n = 216;
  const petData = new Float32Array(n).fill(5.0);
  const maskLabels = new Int16Array(n);
  for (let i = 0; i < n; i++) maskLabels[i] = i < 100 ? 0 : 1;

  // 1. 4D dynamic PET refused
  const dynPetBytes = makeNifti1({
    dims: [4, 4, 4, 4, 3],
    data: new Float32Array(4 * 4 * 4 * 3).fill(1),
  });
  await assert.rejects(() => readPetNifti(dynPetBytes), /3 dynamic frames/);

  // 2. Singleton trailing 4th dim on PET accepted
  const petSingleton4d = makeNifti1({ dims: [4, 6, 6, 6, 1], data: petData, gzip: true });
  const petParsed = await readPetNifti(petSingleton4d);
  assert.deepEqual(petParsed.dims, [6, 6, 6]);
  assert.deepEqual(petParsed.spacingMm, [2, 2, 2]);

  // 3. Zero scl_slope + non-zero scl_inter treated as unscaled (NIfTI spec)
  const zeroSlopePet = makeNifti1({
    dims: dims3,
    data: new Float32Array(n).fill(7.0),
    sclSlope: 0,
    sclInter: 1000,
  });
  const parsedZeroSlope = await readPetNifti(zeroSlopePet);
  assert.equal(parsedZeroSlope.data[0], 7.0);

  // 4. Qform-only PET (sform_code = 0) accepted
  const qformPet = makeNifti1({
    dims: dims3,
    data: petData,
    sformCode: 0,
    qformCode: 1,
    quatern: [0, 0, 0, -10, -20, -30],
  });
  const parsedQform = await readPetNifti(qformPet);
  assert.deepEqual(parsedQform.spacingMm, [2, 2, 2]);
  assert.equal(parsedQform.affine[0][3], -10);

  // 5. Non-mm spatial units (xyzt_units = 1 = meters) converted to mm by shared reader
  const meterPet = makeNifti1({
    dims: dims3,
    pixdim: [1, 0.002, 0.002, 0.002, 1],
    srow: [
      [0.002, 0, 0, 0],
      [0, 0.002, 0, 0],
      [0, 0, 0.002, 0],
    ],
    xyztUnits: 1,
    data: petData,
  });
  const parsedMeter = await readPetNifti(meterPet);
  assert.ok(Math.abs(parsedMeter.spacingMm[0] - 2.0) < 1e-5);

  // 6. Non-finite PET voxel refused
  const nanData = new Float32Array(petData);
  nanData[10] = Number.NaN;
  const nanPet = makeNifti1({ dims: dims3, data: nanData });
  await assert.rejects(() => readPetNifti(nanPet), /non-finite/i);

  // 7. 3D mask with fractional floats refused
  const fracMask = makeNifti1({ dims: dims3, datatype: 16, data: new Float32Array(n).fill(0.5) });
  await assert.rejects(() => readMaskNifti(fracMask), /signed 16-bit integer/);

  // 8. 3D mask with out-of-int16 range refused
  const bigMaskData = new Float32Array(n);
  bigMaskData[0] = 40000;
  const bigMask = makeNifti1({ dims: dims3, datatype: 16, data: bigMaskData });
  await assert.rejects(() => readMaskNifti(bigMask), /signed 16-bit integer/);

  // 9. 3D mask with single label refused
  const oneLabelMask = makeNifti1({ dims: dims3, datatype: 4, data: new Int16Array(n).fill(1) });
  await assert.rejects(() => readMaskNifti(oneLabelMask), /at least 2 distinct regions/);

  // 10. 4D mask: negative value, empty channel, sum > 1 all refused
  const neg4d = new Float32Array(n * 2);
  neg4d.fill(0.5, 0, n);
  neg4d.fill(0.5, n, n * 2);
  neg4d[5] = -0.2;
  await assert.rejects(
    () => readMaskNifti(makeNifti1({ dims: [4, 6, 6, 6, 2], data: neg4d })),
    /negative values/,
  );

  const empty4d = new Float32Array(n * 2);
  empty4d.fill(1.0, 0, n);
  await assert.rejects(
    () => readMaskNifti(makeNifti1({ dims: [4, 6, 6, 6, 2], data: empty4d })),
    /zero sum/,
  );

  const sumGt1 = new Float32Array(n * 2).fill(0.7);
  await assert.rejects(
    () => readMaskNifti(makeNifti1({ dims: [4, 6, 6, 6, 2], data: sumGt1 })),
    /sum to 1\.4000/,
  );

  // 11. 4D mask with uncovered voxels allowed with warning (never normalized)
  const partial4d = new Float32Array(n * 2);
  for (let i = 0; i < 40; i++) partial4d[i] = 1.0;
  for (let i = 40; i < 80; i++) partial4d[n + i] = 0.5;
  const parsedPartial = await readMaskNifti(makeNifti1({ dims: [4, 6, 6, 6, 2], data: partial4d }));
  assert.equal(parsedPartial.uncoveredVoxels, n - 80);
  assert.equal(parsedPartial.incompleteCoverageVoxels, 40);
  assert.equal(parsedPartial.warnings.length, 2);

  // 12. Grid / affine mismatch refusal
  const shiftedMaskBytes = makeNifti1({
    dims: dims3,
    datatype: 4,
    data: maskLabels,
    srow: [
      [2, 0, 0, 5],
      [0, 2, 0, 0],
      [0, 0, 2, 0],
    ],
  });
  const shiftedMask = await readMaskNifti(shiftedMaskBytes);
  assert.match(gridMismatchRefusal(petParsed, shiftedMask), /affine\/orientation does not match/);

  // 13. Round-trip writeCorrectedPetNifti preserves dims & affine
  const outBytes = writeCorrectedPetNifti(petParsed.data, petParsed, 'test');
  const roundTripped = await readPetNifti(outBytes);
  assert.deepEqual(roundTripped.dims, petParsed.dims);
  assert.deepEqual(roundTripped.affine, petParsed.affine);
});

test('End-to-end runPetpvc, CSV/TSV formatting, and native CLI provenance commands', async () => {
  const dims = [3, 10, 10, 10];
  const n = 1000;
  const labels = new Int16Array(n);
  const pet = new Float32Array(n).fill(2.0);
  for (let z = 3; z < 7; z++) {
    for (let y = 3; y < 7; y++) {
      for (let x = 3; x < 7; x++) {
        const i = x + 10 * (y + 10 * z);
        labels[i] = 1;
        pet[i] = 12.0;
      }
    }
  }
  const petBytes = makeNifti1({ dims, data: pet, gzip: true });
  const maskBytes = makeNifti1({ dims, datatype: 4, data: labels, gzip: true });

  assert.equal(methodRequiresMask('IY'), true);
  assert.equal(methodRequiresMask('RBV'), true);
  assert.equal(methodRequiresMask('GTM'), true);
  assert.equal(methodRequiresMask('RL'), false);

  // Missing mask refused for IY/RBV/GTM
  await assert.rejects(() => runPetpvc({ petBytes, method: 'IY' }), /requires a 3D integer parcellation/);

  // End-to-end GTM produces CSV, native TSV, and GTM matrix JSON (no NIfTI)
  const gtmRes = await runPetpvc({
    petBytes,
    maskBytes,
    method: 'GTM',
    fwhmMm: [4, 4, 4],
    labelNames: { 0: 'Background', 1: 'Hot ROI' },
  });
  assert.equal(gtmRes.correctedNiftiBytes, null);
  assert.ok(gtmRes.regionalCsv.includes('gtm_observation,gtm_corrected_mean'));
  assert.ok(gtmRes.regionalCsv.includes('Hot ROI'));
  assert.ok(gtmRes.nativeGtmTsv.startsWith('REGION\tMEAN\n1\t'));
  const matJson = JSON.parse(gtmRes.gtmMatrixJson);
  assert.equal(matJson.matrix.length, 2);
  assert.ok(matJson.conditionNumber >= 1);

  // End-to-end IY produces corrected NIfTI + regional CSV
  const iyRes = await runPetpvc({
    petBytes,
    maskBytes,
    method: 'IY',
    fwhmMm: [4, 4, 4],
    iterations: 6,
  });
  assert.ok(iyRes.correctedNiftiBytes instanceof Uint8Array);
  assert.equal(iyRes.nativeGtmTsv, null);
  assert.ok(iyRes.regionalCsv.includes('region_index,label_id,region,voxels,raw_mean,corrected_mean,change_pct'));
  assert.equal(computeRegionStats(pet, makeDiscreteMask([10, 10, 10], labels)).sums[1], 64);

  // End-to-end mask-free RL produces corrected NIfTI and no regional CSV
  const rlRes = await runPetpvc({
    petBytes,
    method: 'RL',
    fwhmMm: [4, 4, 4],
    iterations: 5,
  });
  assert.ok(rlRes.correctedNiftiBytes instanceof Uint8Array);
  assert.equal(rlRes.regionalCsv, null);

  // Native CLI provenance includes pvc_make4d for 3D discrete masks, omits -m for RL
  const cmds3d = petpvcNativeCommands({
    petName: 'sub 01_pet.nii.gz',
    maskName: 'parc.nii.gz',
    maskKind: 'discrete',
    outputName: 'sub 01_pet_iy.nii.gz',
    method: 'IY',
    fwhmMm: [2.5, 2.5, 2.5],
    iterations: 10,
  });
  assert.equal(cmds3d.length, 2);
  assert.equal(cmds3d[0], 'pvc_make4d -i parc.nii.gz -o parc_4d.nii.gz');
  assert.match(cmds3d[1], /petpvc -i 'sub 01_pet\.nii\.gz' -m parc_4d\.nii\.gz -o 'sub 01_pet_iy\.nii\.gz' -p IY -x 2\.5 -y 2\.5 -z 2\.5 -n 10/);

  const cmdsRl = petpvcNativeCommands({
    petName: 'pet.nii.gz',
    outputName: 'pet_rl.nii.gz',
    method: 'RL',
    fwhmMm: [4, 4, 4],
    iterations: 15,
  });
  assert.equal(cmdsRl.length, 1);
  assert.equal(cmdsRl[0], 'petpvc -i pet.nii.gz -o pet_rl.nii.gz -p RL -x 4 -y 4 -z 4 -k 15');

  // Direct formatting helpers sanity check
  const csv = formatRegionalCsv(gtmRes.regionalRows, 'GTM');
  const tsv = formatNativeGtmTsv(gtmRes.regionalRows);
  assert.equal(csv, gtmRes.regionalCsv);
  assert.equal(tsv, gtmRes.nativeGtmTsv);
});

test('Hardening checks: 8-corner rotation, pixdim/shear, singleton 4D, int64 precision, float32 overflow, SVD cond limit, 2-element FWHM, and RL float32 threshold', async () => {
  // 1. 2-element FWHM refused (no silent zero Z blur)
  assert.throws(() => resolveVoxelVariances([4, 4], [2, 2, 2]), /3-element/);
  assert.throws(() => resolveVoxelVariances([4, 4, 4], [2, 2]), /3-element/);

  // 2. Custom maxConditionNumber in solveSvd honors caller's limit (cond = 1e7 passes with 1e8, fails with 1e6)
  const A = new Float64Array([1, 0, 0, 1e-7]);
  const b = new Float64Array([2, 3e-7]);
  assert.throws(() => solveSvd(A, b, 2), /ill-conditioned/);
  const solved = solveSvd(A, b, 2, { maxConditionNumber: 1e8 });
  assert.ok(Math.abs(solved.solution[0] - 2) < 1e-9);
  assert.ok(Math.abs(solved.solution[1] - 3) < 1e-6);

  // 3. 8-corner physical displacement catches 0.009 rad rotation on 256x256 grid (~3.25 mm at corner)
  const theta = 0.009;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const petGeom = {
    dims: [256, 256, 16],
    spacingMm: [1, 1, 1],
    affine: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ],
  };
  const rotatedMaskGeom = {
    dims: [256, 256, 16],
    spacingMm: [1, 1, 1],
    affine: [
      [c, -s, 0, 0],
      [s, c, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ],
  };
  assert.match(gridMismatchRefusal(petGeom, rotatedMaskGeom), /max corner displacement/);

  // 4. pixdim vs affine spacing disagreement refused
  const dims3 = [3, 6, 6, 6];
  const n = 216;
  const mismatchedPixdim = makeNifti1({
    dims: dims3,
    pixdim: [1, 3, 2, 2, 1],
    srow: [
      [2, 0, 0, 0],
      [0, 2, 0, 0],
      [0, 0, 2, 0],
    ],
    data: new Float32Array(n).fill(5),
  });
  await assert.rejects(() => readPetNifti(mismatchedPixdim), /pixdim.*disagrees with affine/);

  // 5. Sheared (non-orthogonal) affine refused
  const shearedPet = makeNifti1({
    dims: dims3,
    pixdim: [1, 2, Math.hypot(0.2, 2), 2, 1],
    srow: [
      [2, 0.2, 0, 0],
      [0, 2, 0, 0],
      [0, 0, 2, 0],
    ],
    data: new Float32Array(n).fill(5),
  });
  await assert.rejects(() => readPetNifti(shearedPet), /sheared/);

  // 6. Singleton 4D mask (X, Y, Z, 1) explicitly refused (not converted into 2-region 3D label map)
  const singleton4dMask = makeNifti1({
    dims: [4, 6, 6, 6, 1],
    datatype: 4,
    data: new Int16Array(n).map((_, i) => (i < 100 ? 0 : 1)),
  });
  await assert.rejects(() => readMaskNifti(singleton4dMask), /4D mask has only 1 region channel/);

  // 7. 64-bit integer labels with exact BigInt offset preserve 2^53, 2^53+1, 2^53+2 distinctly
  const makeInt64Mask = (values, sclSlope = 1, sclInter = 0) => {
    const voxOffset = 352;
    const buf = new ArrayBuffer(voxOffset + n * 8);
    const view = new DataView(buf);
    view.setInt32(0, 348, true);
    [3, 6, 6, 6].forEach((d, i) => view.setInt16(40 + i * 2, d, true));
    view.setInt16(70, 1024, true); // DT_INT64
    view.setInt16(72, 64, true);
    [1, 2, 2, 2, 1].forEach((p, i) => view.setFloat32(76 + i * 4, p, true));
    view.setFloat32(108, voxOffset, true);
    view.setFloat32(112, sclSlope, true);
    view.setFloat32(116, sclInter, true);
    view.setUint8(123, 2);
    view.setInt16(254, 1, true);
    view.setFloat32(280, 2, true);
    view.setFloat32(300, 2, true);
    view.setFloat32(320, 2, true);
    [0x6e, 0x2b, 0x31, 0x00].forEach((b, i) => view.setUint8(344 + i, b));
    for (let i = 0; i < n; i++) view.setBigInt64(voxOffset + i * 8, values[i], true);
    return new Uint8Array(buf);
  };
  const baseBig = 2n ** 53n;
  const int64Vals = Array.from({ length: n }, (_, i) => baseBig + BigInt(i % 3));
  const parsedInt64 = await readMaskNifti(makeInt64Mask(int64Vals, 1, -(2 ** 53)));
  assert.deepEqual(parsedInt64.labelIds, [0, 1, 2]);
  // Unsafe non-unit scaling on >2^53 int64 values is refused
  await assert.rejects(() => readMaskNifti(makeInt64Mask(int64Vals, 0.5, -(2 ** 52))), /outside exact IEEE-754 integer precision/);

  // 8. Float32 overflow in RBV (1e38 / 2e38 phantom) fails with numerical-range error instead of returning NaN NIfTI
  const ovDims = [4, 2, 2];
  const ovN = 16;
  const ovPet = new Float32Array(ovN);
  const ovLabels = new Int16Array(ovN);
  for (let i = 0; i < ovN; i++) {
    const x = i % 4;
    ovLabels[i] = x < 2 ? 0 : 1;
    ovPet[i] = x < 2 ? 1e38 : 3e38;
  }
  const ovPetBytes = makeNifti1({ dims: [3, ...ovDims], pixdim: [1, 1, 1, 1, 1], data: ovPet });
  const ovMaskBytes = makeNifti1({ dims: [3, ...ovDims], pixdim: [1, 1, 1, 1, 1], datatype: 4, data: ovLabels });
  await assert.rejects(
    () => runPetpvc({ petBytes: ovPetBytes, maskBytes: ovMaskBytes, method: 'RBV', fwhmMm: [3, 0, 0] }),
    /overflow/i,
  );

  // 9. RL float32 zero-threshold exact boundary parity (strictly > float32(max * float32(1e-4)))
  const rlMax = Math.fround(0.00103);
  const rlBoundary = Math.fround(rlMax * Math.fround(1e-4));
  const rlPet = new Float32Array(8).fill(0);
  rlPet[0] = rlMax;
  rlPet[1] = rlBoundary; // exactly equal to float32 threshold -> must be zeroed (strict >)
  const rlRes = runRl({ pet: rlPet, dims: [2, 2, 2], spacingMm: [1, 1, 1], fwhmMm: [0, 0, 0], iterations: 1 });
  assert.equal(rlRes.correctedPet[1], 0);
  assert.ok(rlRes.correctedPet[0] > 0);
});
