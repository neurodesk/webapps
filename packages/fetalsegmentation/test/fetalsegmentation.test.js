import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOUNTI_LABELS,
  BOUNTI_NORMATIVE_CURVES,
  LR_FLIP_LABEL_MAP,
  buildBetColormap,
  buildBountiColormap,
  computeNormativePercentile,
} from '../src/labels.js';
import {
  computeVoxelVolumeMm3,
  invert4x4,
  multiply4x4,
  parseNifti3D,
  spacingFromAffine,
  writeLabelNiftiGz,
} from '../src/nifti.js';
import {
  accumulateFlippedLrLogits,
  cOrderToNiftiOrder,
  computeBoundingBox,
  cropVolumeToBox,
  dilate26,
  erode26,
  flipXAxisCOrder,
  keepLargestComponent26,
  prepareForMonai,
  preprocessToStandardSpace,
  resampleLabels,
  resampleNearest,
  resampleTrilinear,
  sanitizeVolume,
  volumePhysicalCenter,
} from '../src/preprocess.js';
import {
  buildVolumetryCsv,
  buildVolumetryJson,
  computeBountiVolumetry,
} from '../src/volumetry.js';
import {
  PROTOCOLS,
  resolveSegmentationPlan,
} from '../src/models.js';
import {
  FetalSegmentationInputError,
  accumulateSlidingWindowPass,
  argmaxLogitsCOrder,
  computeAxisPatchPlan,
  extractTightForegroundCropCOrder,
  segmentFetalBrain,
} from '../src/pipeline.js';

test('LR_FLIP_LABEL_MAP is an exact involution swapping every paired L/R tissue and fixing midline labels', () => {
  assert.equal(LR_FLIP_LABEL_MAP.length, 20);
  assert.equal(LR_FLIP_LABEL_MAP[0], 0);
  for (let i = 0; i < 20; i++) {
    assert.equal(LR_FLIP_LABEL_MAP[LR_FLIP_LABEL_MAP[i]], i, `involution failed at label ${i}`);
  }
  for (const label of BOUNTI_LABELS) {
    const partnerId = LR_FLIP_LABEL_MAP[label.id];
    const partner = BOUNTI_LABELS.find((l) => l.id === partnerId);
    assert.ok(partner, `missing partner for label ${label.id}`);
    if (label.side === 'midline') {
      assert.equal(partnerId, label.id);
    } else {
      assert.notEqual(partnerId, label.id);
      assert.notEqual(partner.side, label.side);
      assert.equal(partner.group, label.group);
    }
  }
});

test('computeNormativePercentile reproduces SVRTK quadratic mean/SD centiles and rejects out-of-range GA', () => {
  const ga = 30;
  const c = BOUNTI_NORMATIVE_CURVES.cortical_gm;
  const mean = c.a * ga * ga + c.b * ga + c.c;
  const sd = c.a5 * ga * ga + c.b5 * ga + c.c5;

  const atMean = computeNormativePercentile('cortical_gm', ga, mean);
  assert.ok(atMean);
  assert.equal(atMean.zScore, 0);
  assert.equal(atMean.percentile, 50);

  const atP95 = computeNormativePercentile('cortical_gm', ga, mean + 1.64485 * sd);
  assert.ok(Math.abs(atP95.percentile - 95) < 0.2, `expected ~95%, got ${atP95.percentile}`);

  const atP05 = computeNormativePercentile('cortical_gm', ga, mean - 1.64485 * sd);
  assert.ok(Math.abs(atP05.percentile - 5) < 0.2, `expected ~5%, got ${atP05.percentile}`);

  assert.equal(computeNormativePercentile('cortical_gm', 18, mean), null);
  assert.equal(computeNormativePercentile('cortical_gm', 42, mean), null);
  assert.equal(computeNormativePercentile('unknown_roi', ga, mean), null);
});

test('buildBountiColormap and buildBetColormap produce valid NiiVue label tables', () => {
  const bounti = buildBountiColormap();
  assert.equal(bounti.I.length, 20);
  assert.equal(bounti.labels.length, 20);
  assert.equal(bounti.A[0], 0);
  assert.equal(bounti.R[1], 235);
  assert.equal(bounti.labels[19], 'Fourth Ventricle');

  const bet = buildBetColormap();
  assert.deepEqual(bet.I, [0, 1]);
  assert.equal(bet.A[0], 0);
  assert.ok(bet.A[1] > 0);
});

test('NIfTI label write/read roundtrip preserves LAS affine, voxel volume, and labels', () => {
  const dims = [10, 12, 8];
  const affine = [
    [-0.5, 0, 0, 2.5],
    [0, 0.75, 0, -4.0],
    [0, 0, 0.8, -3.2],
    [0, 0, 0, 1],
  ];
  const labels = new Uint8Array(dims[0] * dims[1] * dims[2]);
  for (let z = 0; z < dims[2]; z++) {
    for (let y = 0; y < dims[1]; y++) {
      for (let x = 0; x < dims[0]; x++) {
        labels[x + y * dims[0] + z * dims[0] * dims[1]] = (x + y + z) % 20;
      }
    }
  }
  const gz = writeLabelNiftiGz(labels, dims, affine);
  const parsed = parseNifti3D(gz);
  assert.deepEqual(parsed.dims, dims);
  assert.ok(Math.abs(parsed.voxelVolumeMm3 - 0.5 * 0.75 * 0.8) < 1e-6);
  const sp = spacingFromAffine(parsed.affine);
  assert.ok(Math.abs(sp[0] - 0.5) < 1e-5);
  assert.ok(Math.abs(sp[1] - 0.75) < 1e-5);
  assert.ok(Math.abs(sp[2] - 0.8) < 1e-5);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      assert.ok(Math.abs(parsed.affine[r][c] - affine[r][c]) < 1e-5);
    }
  }
  for (let i = 0; i < labels.length; i++) {
    assert.equal(parsed.data[i], labels[i]);
  }
});

test('invert4x4 and multiply4x4 invert sheared oblique affines accurately', () => {
  const affine = [
    [-0.6, 0.1, 0.05, 42.0],
    [0.02, 0.65, -0.04, -55.5],
    [-0.03, 0.06, 0.7, -38.25],
    [0, 0, 0, 1],
  ];
  const inv = invert4x4(affine);
  const prod = multiply4x4(affine, inv);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      assert.ok(Math.abs(prod[r][c] - (r === c ? 1 : 0)) < 1e-10);
    }
  }
  assert.ok(computeVoxelVolumeMm3(affine) > 0.2);
});

test('sanitizeVolume, cropVolumeToBox, and physical affine origin stay aligned', () => {
  const dims = [8, 9, 10];
  const affine = [
    [-0.8, 0, 0, 3.2],
    [0, 0.8, 0, -4.0],
    [0, 0, 0.8, -5.0],
    [0, 0, 0, 1],
  ];
  const raw = new Float32Array(dims[0] * dims[1] * dims[2]);
  raw[0] = NaN;
  raw[1] = -50;
  raw[2] = 2e6;
  const idx = (x, y, z) => x + y * dims[0] + z * dims[0] * dims[1];
  for (let z = 3; z <= 6; z++) {
    for (let y = 2; y <= 5; y++) {
      for (let x = 1; x <= 4; x++) {
        raw[idx(x, y, z)] = 100 + x + y * 10 + z * 100;
      }
    }
  }
  const clean = sanitizeVolume(raw, 1e6);
  assert.equal(clean[0], 0);
  assert.equal(clean[1], 0);
  assert.equal(clean[2], 0);
  assert.equal(clean[idx(2, 3, 4)], 100 + 2 + 30 + 400);

  const mask = Uint8Array.from(clean, (v) => (v > 0.005 ? 1 : 0));
  const box = computeBoundingBox(mask, dims);
  assert.deepEqual(box, { x1: 1, x2: 4, y1: 2, y2: 5, z1: 3, z2: 6 });

  const cropped = cropVolumeToBox(clean, dims, affine, box);
  assert.deepEqual(cropped.dims, [4, 4, 4]);
  // Physical world point of cropped (0,0,0) must equal original (1,2,3)
  for (let r = 0; r < 3; r++) {
    const origXyz = affine[r][0] * 1 + affine[r][1] * 2 + affine[r][2] * 3 + affine[r][3];
    assert.ok(Math.abs(cropped.affine[r][3] - origXyz) < 1e-6);
  }
  assert.equal(cropped.data[0], clean[idx(1, 2, 3)]);
});

test('dilate26, erode26, and keepLargestComponent26 match 26-connectivity geometry', () => {
  const dims = [7, 7, 7];
  const idx = (x, y, z) => x + y * 7 + z * 49;
  const seed = new Uint8Array(7 * 7 * 7);
  seed[idx(3, 3, 3)] = 1;

  const dil1 = dilate26(seed, dims, 1);
  let sumDil1 = 0;
  for (const v of dil1) sumDil1 += v;
  assert.equal(sumDil1, 27, '1 iteration of 26-connected dilation of a voxel gives a 3x3x3 cube');

  const ero1 = erode26(dil1, dims, 1);
  let sumEro1 = 0;
  for (const v of ero1) sumEro1 += v;
  assert.equal(sumEro1, 1);
  assert.equal(ero1[idx(3, 3, 3)], 1);

  // MIRTK BinaryVoxelFunction.h border invariance: boundary voxels are copied unchanged
  const borderMask = new Uint8Array(7 * 7 * 7);
  borderMask[idx(0, 3, 3)] = 1; // on boundary
  borderMask[idx(1, 3, 3)] = 0;
  const dilBorder = dilate26(borderMask, dims, 1);
  assert.equal(dilBorder[idx(0, 3, 3)], 1, 'boundary voxel stays 1 on dilation');
  assert.equal(dilBorder[idx(0, 2, 3)], 0, 'neighboring boundary voxel stays 0 on dilation');
  assert.equal(dilBorder[idx(1, 3, 3)], 1, 'interior neighbor of boundary voxel dilates to 1');

  const eroBorder = erode26(borderMask, dims, 1);
  assert.equal(eroBorder[idx(0, 3, 3)], 1, 'boundary voxel stays 1 on erosion (MIRTK IsBoundary)');

  // Two components: a 3-voxel diagonal 26-connected chain vs a 1-voxel island
  const ccMask = new Uint8Array(7 * 7 * 7);
  ccMask[idx(1, 1, 1)] = 1;
  ccMask[idx(2, 2, 2)] = 1;
  ccMask[idx(3, 3, 3)] = 1;
  ccMask[idx(6, 6, 6)] = 1;
  const kept = keepLargestComponent26(ccMask, dims);
  assert.equal(kept[idx(1, 1, 1)], 1);
  assert.equal(kept[idx(2, 2, 2)], 1);
  assert.equal(kept[idx(3, 3, 3)], 1);
  assert.equal(kept[idx(6, 6, 6)], 0);
});

test('resampleTrilinear and resampleNearest preserve physical coordinates across RAS/LAS orientation changes', () => {
  const rasDims = [16, 16, 16];
  const rasAffine = [
    [1, 0, 0, -7.5],
    [0, 1, 0, -7.5],
    [0, 0, 1, -7.5],
    [0, 0, 0, 1],
  ];
  const lasDims = [16, 16, 16];
  const lasAffine = [
    [-1, 0, 0, 7.5],
    [0, 1, 0, -7.5],
    [0, 0, 1, -7.5],
    [0, 0, 0, 1],
  ];
  const data = new Float32Array(16 * 16 * 16);
  const labels = new Uint8Array(16 * 16 * 16);
  // Put a marker at RAS world (+2.5, +1.5, -1.5) -> ras ijk = (10, 9, 6), las ijk = (5, 9, 6)
  const idx = (x, y, z) => x + y * 16 + z * 256;
  data[idx(10, 9, 6)] = 250;
  labels[idx(10, 9, 6)] = 14;

  const resData = resampleTrilinear(data, rasDims, rasAffine, lasDims, lasAffine);
  const resLab = resampleNearest(labels, rasDims, rasAffine, lasDims, lasAffine);
  const resMirtk = resampleLabels(labels, rasDims, rasAffine, lasDims, lasAffine);
  assert.ok(Math.abs(resData[idx(5, 9, 6)] - 250) < 1e-4);
  assert.equal(resLab[idx(5, 9, 6)], 14);
  assert.equal(resLab[idx(10, 9, 6)], 0);
  assert.equal(resMirtk[idx(5, 9, 6)], 14);

  // Verify MIRTK -labels >0.5 linear probability winner vs nearest-neighbor tie fallback
  const tinyDims = [4, 4, 4];
  const tinyIdx = (x, y, z) => x + y * 4 + z * 16;
  const tinyLab = new Uint8Array(64);
  // 2x2x2 cube at x in [1,2], y in [1,2], z in [1,2]: label 7 on 6 corners, label 8 on 2 corners
  for (let z = 1; z <= 2; z++) {
    for (let y = 1; y <= 2; y++) {
      for (let x = 1; x <= 2; x++) {
        tinyLab[tinyIdx(x, y, z)] = (x === 1 && y === 1) ? 8 : 7;
      }
    }
  }
  const srcAff = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  // Sample at (1.3, 1.3, 1.5): nearest is (1,1,2)=8, but trilinear weight of label 7 is 1 - 0.7*0.7 = 0.51 > 0.5!
  const dstAff = [[1, 0, 0, 1.3], [0, 1, 0, 1.3], [0, 0, 1, 1.5], [0, 0, 0, 1]];
  const mirtkOut = resampleLabels(tinyLab, tinyDims, srcAff, [1, 1, 1], dstAff);
  const nnOut = resampleNearest(tinyLab, tinyDims, srcAff, [1, 1, 1], dstAff);
  assert.equal(nnOut[0], 8);
  assert.equal(mirtkOut[0], 7, 'MIRTK -labels chooses the unique label whose linear weight exceeds 0.5');
});

test('prepareForMonai, cOrderToNiftiOrder, and L/R flip TTA maintain spatial center and hemisphere symmetry', () => {
  const dims = [16, 20, 16];
  const affine = [
    [-0.6, 0, 0, 4.5],
    [0, 0.6, 0, -5.7],
    [0, 0, 0.6, -4.5],
    [0, 0, 0, 1],
  ];
  const vol = new Float32Array(dims[0] * dims[1] * dims[2]);
  const idx = (x, y, z) => x + y * dims[0] + z * dims[0] * dims[1];
  for (let z = 4; z <= 11; z++) {
    for (let y = 5; y <= 14; y++) {
      for (let x = 4; x <= 11; x++) {
        vol[idx(x, y, z)] = 200;
      }
    }
  }
  const prep = prepareForMonai(vol, dims, affine, 16);
  assert.deepEqual(prep.dims, [16, 16, 16]);
  assert.equal(prep.tensorData.length, 16 * 16 * 16);
  let mn = Infinity, mx = -Infinity;
  for (const v of prep.tensorData) {
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  assert.ok(Math.abs(mn) < 1e-5 && Math.abs(mx - 1) < 1e-5);
  const inCenter = volumePhysicalCenter(dims, affine);
  const outCenter = volumePhysicalCenter(prep.dims, prep.affine);
  for (let r = 0; r < 3; r++) {
    assert.ok(Math.abs(inCenter[r] - outCenter[r]) < 1e-5);
  }

  // Test C-order <-> NIfTI-order conversion
  const cLab = new Uint8Array(4 * 5 * 6);
  cLab[2 * (5 * 6) + 3 * 6 + 4] = 17; // (x=2, y=3, z=4)
  const nLab = cOrderToNiftiOrder(cLab, [4, 5, 6]);
  assert.equal(nLab[2 + 3 * 4 + 4 * 4 * 5], 17);

  // Test flipXAxisCOrder and accumulateFlippedLrLogits
  const nx = 4, ny = 3, nz = 2;
  const src = new Float32Array(nx * ny * nz);
  src[0 * (ny * nz) + 1 * nz + 1] = 1.0; // x=0
  const fl = flipXAxisCOrder(src, nx, ny, nz);
  assert.equal(fl[3 * (ny * nz) + 1 * nz + 1], 1.0); // x=3

  const volSize = nx * ny * nz;
  const flippedLogits = new Float32Array(20 * volSize);
  // Put logit 5.0 at class 4 (Cortical GM Right) at x=3 in flipped space
  flippedLogits[4 * volSize + 3 * (ny * nz) + 1 * nz + 1] = 5.0;
  const accum = new Float32Array(20 * volSize);
  accumulateFlippedLrLogits(accum, flippedLogits, 20, nx, ny, nz, 0.5);
  // Unflipped should land in class 3 (Cortical GM Left) at x=0 with value 2.5
  assert.equal(accum[3 * volSize + 0 * (ny * nz) + 1 * nz + 1], 2.5);
  assert.equal(accum[4 * volSize + 3 * (ny * nz) + 1 * nz + 1], 0);
});

test('preprocessToStandardSpace transforms an RAS volume into LAS 0.6 mm standard space', () => {
  const dims = [20, 24, 20];
  const affine = [
    [1.0, 0, 0, -10],
    [0, 1.0, 0, -12],
    [0, 0, 1.0, -10],
    [0, 0, 0, 1],
  ];
  const data = new Float32Array(dims[0] * dims[1] * dims[2]);
  const idx = (x, y, z) => x + y * dims[0] + z * dims[0] * dims[1];
  for (let z = 5; z <= 14; z++) {
    for (let y = 6; y <= 17; y++) {
      for (let x = 5; x <= 14; x++) {
        data[idx(x, y, z)] = 500;
      }
    }
  }
  const std = preprocessToStandardSpace(data, dims, affine);
  assert.ok(std.affine[0][0] < 0, 'standard space X axis must be LAS (negative)');
  assert.ok(Math.abs(Math.abs(std.affine[0][0]) - 0.6) < 1e-6);
  assert.ok(std.dims[0] > 10 && std.dims[1] > 12 && std.dims[2] > 10);
});

test('computeBountiVolumetry, buildVolumetryCsv, and buildVolumetryJson compute exact volumes and summaries', () => {
  const labels = new Uint8Array(1000);
  const img = new Float32Array(1000);
  // 200 voxels of label 3 (Cortical GM L), 100 voxels of label 4 (Cortical GM R), 50 voxels of label 5 (WM L)
  for (let i = 0; i < 200; i++) { labels[i] = 3; img[i] = 100; }
  for (let i = 200; i < 300; i++) { labels[i] = 4; img[i] = 200; }
  for (let i = 300; i < 350; i++) { labels[i] = 5; img[i] = 300; }

  const affine = [
    [-0.5, 0, 0, 0],
    [0, 0.5, 0, 0],
    [0, 0, 0.5, 0],
    [0, 0, 0, 1],
  ]; // 0.125 mm^3 per voxel
  const vol = computeBountiVolumetry({ labels, imageData: img, affine, gaWeeks: 30 });
  assert.equal(vol.detectedCount, 3);
  assert.equal(vol.voxelVolumeMm3, 0.125);

  const l3 = vol.structures.find((s) => s.id === 3);
  assert.equal(l3.voxels, 200);
  assert.equal(l3.volumeMm3, 25);
  assert.equal(l3.volumeMl, 0.025);
  assert.equal(l3.meanIntensity, 100);
  assert.equal(l3.sdIntensity, 0);

  const cgm = vol.composites.find((c) => c.id === 'cortical_gm');
  assert.equal(cgm.voxels, 300);
  assert.equal(cgm.volumeMm3, 37.5);
  assert.ok(cgm.normative !== null);

  const supra = vol.composites.find((c) => c.id === 'supratentorial_brain');
  assert.equal(supra.voxels, 350);

  // Verify 3rd and 4th ventricle normative curves (M2) and 16-19w early GA handling (M3)
  const v3 = vol.structures.find((s) => s.id === 18);
  const v4 = vol.structures.find((s) => s.id === 19);
  assert.ok(v3.normative !== null && Number.isFinite(v3.normative.percentile));
  assert.ok(v4.normative !== null && Number.isFinite(v4.normative.percentile));
  assert.ok(vol.composites.find((c) => c.id === 'third_ventricle').normative !== null);
  assert.ok(vol.composites.find((c) => c.id === 'fourth_ventricle').normative !== null);
  assert.equal(vol.centilesAvailable, true);

  const earlyVol = computeBountiVolumetry({ labels, imageData: img, affine, gaWeeks: 18 });
  assert.equal(earlyVol.gaWeeks, 18);
  assert.equal(earlyVol.centilesAvailable, false);
  assert.equal(earlyVol.composites.find((c) => c.id === 'cortical_gm').normative, null);

  const csv = buildVolumetryCsv(vol);
  assert.ok(csv.includes('label_id,structure,side,group,voxels,volume_mm3,volume_ml'));
  assert.ok(csv.includes('3,Cortical GM Left,left,Cortical GM,200,25.00,0.0250'));

  const parsedJson = JSON.parse(buildVolumetryJson(vol, { inputFile: 'test.nii.gz' }));
  assert.equal(parsedJson.schema, 'neurodesk.fetalsegmentation.bounti.v1');
  assert.equal(parsedJson.inputFile, 'test.nii.gz');
  assert.equal(parsedJson.volumetry.structures.length, 19);
});

test('resolveSegmentationPlan selects pinned WebGPU-native AttentionUNet models for standard, flip-tta, early, and BET protocols', () => {
  assert.equal(PROTOCOLS.length, 3);
  const stdPlan = resolveSegmentationPlan({ protocol: 'bounti', mode: 'standard' });
  assert.deepEqual(stdPlan.allModels.map((m) => m.id), ['bet-attunet-1lab', 'bounti-attunet-19lab']);
  assert.equal(stdPlan.useBet, true);
  assert.equal(stdPlan.lrFlipTta, false);

  const flipPlan = resolveSegmentationPlan({ protocol: 'bounti', mode: 'flip-tta', skipBet: true });
  assert.deepEqual(flipPlan.allModels.map((m) => m.id), ['bounti-attunet-19lab']);
  assert.equal(flipPlan.useBet, false);
  assert.equal(flipPlan.lrFlipTta, true);

  const earlyFlip = resolveSegmentationPlan({ protocol: 'bounti-early', mode: 'flip-tta' });
  assert.deepEqual(earlyFlip.allModels.map((m) => m.id), ['bet-attunet-1lab', 'early-bounti-attunet-19lab']);
  assert.equal(earlyFlip.lrFlipTta, true);

  const betOnly = resolveSegmentationPlan({ protocol: 'bet', mode: 'flip-tta', skipBet: true });
  assert.deepEqual(betOnly.allModels.map((m) => m.id), ['bet-attunet-1lab']);
  assert.equal(betOnly.useBet, true);
  assert.equal(betOnly.lrFlipTta, false);

  assert.throws(() => resolveSegmentationPlan({ protocol: 'invalid' }), /Unknown protocol/);
  assert.throws(() => resolveSegmentationPlan({ protocol: 'bounti', mode: 'ensemble' }), /Unknown mode/);
});

test('extractTightForegroundCropCOrder rounds up to multiples of 16 and shifts affine origin accurately', () => {
  const dims = [64, 64, 64];
  const affine = [
    [-0.5, 0, 0, 16],
    [0, 0.5, 0, -16],
    [0, 0, 0.5, -16],
    [0, 0, 0, 1],
  ];
  const data = new Float32Array(64 * 64 * 64);
  for (let x = 20; x <= 40; x++) {
    for (let y = 16; y <= 48; y++) {
      for (let z = 22; z <= 38; z++) {
        data[x * 64 * 64 + y * 64 + z] = 0.75;
      }
    }
  }
  const crop = extractTightForegroundCropCOrder(data, dims, affine, { margin: 8 });
  assert.equal(crop.dims[0] % 16, 0);
  assert.equal(crop.dims[1] % 16, 0);
  assert.equal(crop.dims[2] % 16, 0);
  assert.ok(crop.dims[0] >= 21 && crop.dims[0] <= 64);
  // World coordinate of cropped (0,0,0) must equal original (starts[0], starts[1], starts[2])
  const [sx, sy, sz] = crop.starts;
  assert.ok(Math.abs(crop.affine[0][3] - (affine[0][0] * sx + affine[0][3])) < 1e-6);
  assert.ok(Math.abs(crop.affine[1][3] - (affine[1][1] * sy + affine[1][3])) < 1e-6);
  assert.ok(Math.abs(crop.affine[2][3] - (affine[2][2] * sz + affine[2][3])) < 1e-6);
});

test('computeAxisPatchPlan and accumulateSlidingWindowPass blend overlapping patches accurately', async () => {
  const p = computeAxisPatchPlan(48, 32);
  assert.equal(p.patchLen, 32);
  assert.deepEqual(p.starts, [0, 16]);

  const volDims = [32, 32, 32];
  const volSize = 32 * 32 * 32;
  const volData = new Float32Array(volSize);
  for (let x = 0; x < 32; x++) {
    for (let y = 0; y < 32; y++) {
      for (let z = 0; z < 32; z++) {
        volData[x * 1024 + y * 32 + z] = x < 16 ? 0.2 : 0.9;
      }
    }
  }
  const accum = new Float32Array(20 * volSize);
  const nPatches = await accumulateSlidingWindowPass({
    volData,
    volDims,
    numClasses: 20,
    patchSize: [16, 16, 16],
    accumLogits: accum,
    passWeight: 1,
    flipX: false,
    inferPatch: async (patch, [pd, ph, pw]) => {
      const sz = pd * ph * pw;
      const logits = new Float32Array(20 * sz);
      for (let i = 0; i < sz; i++) {
        logits[3 * sz + i] = patch[i] < 0.5 ? 5.0 : -1.0;
        logits[4 * sz + i] = patch[i] >= 0.5 ? 5.0 : -1.0;
      }
      return logits;
    },
  });
  assert.ok(nPatches >= 8);
  const labels = argmaxLogitsCOrder(accum, 20, volSize);
  assert.equal(labels[2 * 1024 + 16 * 32 + 16], 3);
  assert.equal(labels[29 * 1024 + 16 * 32 + 16], 4);
});

test('segmentFetalBrain executes end-to-end BET + BOUNTI pipeline and restores original input geometry', async () => {
  const dims = [24, 28, 24];
  const affine = [
    [-0.8, 0, 0, 9.6],
    [0, 0.8, 0, -11.2],
    [0, 0, 0.8, -9.6],
    [0, 0, 0, 1],
  ];
  const data = new Float32Array(dims[0] * dims[1] * dims[2]);
  const idx = (x, y, z) => x + y * dims[0] + z * dims[0] * dims[1];
  for (let z = 6; z <= 17; z++) {
    for (let y = 6; y <= 21; y++) {
      for (let x = 6; x <= 17; x++) {
        data[idx(x, y, z)] = 400;
      }
    }
  }
  const volume = { dims, affine, data, voxelVolumeMm3: 0.8 ** 3 };
  const plan = resolveSegmentationPlan({ protocol: 'bounti', mode: 'standard', patchSize: [32, 32, 32] });

  const stages = [];
  const res = await segmentFetalBrain({
    volume,
    plan,
    gaWeeks: 30,
    betGridDim: 32,
    bountiGridDim: 32,
    onProgress: (p) => stages.push(p.stage),
    runModel: async (model, fn) => fn(async (patch, [pd, ph, pw]) => {
      const sz = pd * ph * pw;
      const numClasses = model.num_classes;
      const logits = new Float32Array(numClasses * sz);
      if (model.stage === 'bet') {
        for (let i = 0; i < sz; i++) {
          logits[i] = patch[i] > 0.2 ? -2 : 2;
          logits[sz + i] = patch[i] > 0.2 ? 2 : -2;
        }
      } else {
        for (let i = 0; i < sz; i++) {
          logits[0 * sz + i] = patch[i] > 0.2 ? -2 : 2;
          logits[5 * sz + i] = patch[i] > 0.2 ? 4 : -2;
        }
      }
      return logits;
    }),
  });

  assert.deepEqual(res.dims, dims);
  assert.equal(res.labels.length, dims[0] * dims[1] * dims[2]);
  assert.ok(res.betMask instanceof Uint8Array);
  assert.ok(res.volumetry);
  assert.ok(res.volumetry.structures.find((s) => s.id === 5).voxels > 100);
  assert.ok(stages.includes('preprocess') && stages.includes('bet-infer') && stages.includes('bounti-infer') && stages.includes('done'));
});

test('segmentFetalBrain rejects empty/all-zero scans before inference even with skipBet', async () => {
  const dims = [16, 16, 16];
  const affine = [[-1, 0, 0, 8], [0, 1, 0, -8], [0, 0, 1, -8], [0, 0, 0, 1]];
  const empty = { dims, affine, data: new Float32Array(16 * 16 * 16), voxelVolumeMm3: 1 };
  const plan = resolveSegmentationPlan({ protocol: 'bounti', mode: 'standard', skipBet: true, patchSize: [16, 16, 16] });
  let modelCalled = false;
  await assert.rejects(
    () => segmentFetalBrain({
      volume: empty,
      plan,
      runModel: async () => { modelCalled = true; },
    }),
    (err) => err instanceof FetalSegmentationInputError && err.code === 'INVALID_INPUT',
  );
  assert.equal(modelCalled, false, 'empty scan must fail before running model inference');

  // Non-finite model outputs must raise a standard runtime Error (eligible for WebGPU->CPU fallback), not INVALID_INPUT
  const valid = { dims, affine, data: new Float32Array(16 * 16 * 16).fill(100), voxelVolumeMm3: 1 };
  await assert.rejects(
    () => segmentFetalBrain({
      volume: valid,
      plan,
      betGridDim: 16,
      bountiGridDim: 16,
      runModel: async (_model, fn) => fn(async (_patch, [pd, ph, pw]) => new Float32Array(20 * pd * ph * pw).fill(Number.NaN)),
    }),
    (err) => !(err instanceof FetalSegmentationInputError) && /non-finite/i.test(err.message),
  );
});
