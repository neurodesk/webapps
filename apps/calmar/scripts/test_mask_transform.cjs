#!/usr/bin/env node
// Manual lesion-mask refinement: pure native <-> MNI160 mask resampling
// helpers. The app uses the prealign sampling affine to edit on the native T1
// while writing the confirmed mask with the fixed lnm-mni160 header.

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const root = path.resolve(__dirname, '..');
  const niftiModule = await import('nifti-reader-js');
  const nifti = niftiModule.default || niftiModule;
  const {
    binarizeMaskData,
    countMaskVoxels,
    inspectAndBinarizeMask,
    resampleBinaryMask,
    writeBinaryMaskNifti
  } = await import(pathToFileURL(path.join(root, 'web/js/modules/mask-transform.js')).href);

  const nativeDims = [5, 5, 5];
  const nativeAffine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const prealignSamplingAffine = [
    [1, 0, 0, -1],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
  ];
  const fixedMniAffine = [
    [1, 0, 0, -4],
    [0, 1, 0, -4],
    [0, 0, 1, -4],
    [0, 0, 0, 1]
  ];

  const native = new Uint8Array(125);
  native[2 + 1 * 5 + 1 * 25] = 1;
  native[2 + 2 * 5 + 1 * 25] = 1;

  const mni = resampleBinaryMask({
    data: native,
    srcDims: nativeDims,
    srcAffine: nativeAffine,
    dstDims: nativeDims,
    dstAffine: prealignSamplingAffine
  });
  assert.equal(mni[3 + 1 * 5 + 1 * 25], 1,
    'native voxel must move through the prealign sampling affine into MNI grid coordinates');
  assert.equal(mni[2 + 1 * 5 + 1 * 25], 0,
    'mask transform must not ignore the prealign sampling affine');

  const roundtrip = resampleBinaryMask({
    data: mni,
    srcDims: nativeDims,
    srcAffine: prealignSamplingAffine,
    dstDims: nativeDims,
    dstAffine: nativeAffine
  });
  assert.deepEqual(Array.from(roundtrip), Array.from(native),
    'native -> MNI sampling grid -> native must roundtrip the binary mask');

  const niftiBuffer = writeBinaryMaskNifti(mni, {
    dims: nativeDims,
    affine: fixedMniAffine,
    spacing: [1, 1, 1],
    description: 'test confirmed mask'
  });
  const header = nifti.readHeader(niftiBuffer);
  assert.equal(header.dims[1], 5);
  assert.equal(header.dims[2], 5);
  assert.equal(header.dims[3], 5);
  assert.deepEqual(header.affine.slice(0, 3).map(row => row.slice(0, 4)), fixedMniAffine.slice(0, 3),
    'confirmed MNI mask must be written with the fixed MNI160 affine, not the sampling affine');

  // Spline-resampled or probabilistic masks are thresholded at >= 0.5 with a warning, ignoring NaN/ringing.
  const spline = new Float32Array([NaN, -0.05, 0.001, 0.49, 0.5, 0.98, 1.04]);
  const inspected = inspectAndBinarizeMask(spline);
  assert.equal(inspected.isBinary, false);
  assert.equal(inspected.keptCount, 3);
  assert.equal(countMaskVoxels(inspected.mask), 3);
  assert.deepEqual(Array.from(inspected.mask), [0, 0, 0, 0, 1, 1, 1]);
  assert.match(inspected.warning, /not binary.*thresholded at >= 0\.5/i);
  assert.match(inspected.warning, /NaN/i);
  assert.deepEqual(Array.from(binarizeMaskData(spline)), [0, 0, 0, 0, 1, 1, 1]);

  // Probability maps stored as 0-100 or 0-255 integers threshold at 50 or 127.5 rather than keeping > 0.
  const pctMap = new Uint8Array(200);
  for (let i = 0; i < 100; i += 1) pctMap[i] = i + 1;
  const pctInspected = inspectAndBinarizeMask(pctMap);
  assert.equal(pctInspected.appliedThreshold, 50);
  assert.equal(pctInspected.keptCount, 51);
  assert.match(pctInspected.warning, /0–100 probability map.*thresholded at >= 50/i);

  const u8ProbMap = new Uint8Array(300);
  for (let i = 0; i < 255; i += 1) u8ProbMap[i] = i + 1;
  const u8Inspected = inspectAndBinarizeMask(u8ProbMap);
  assert.equal(u8Inspected.appliedThreshold, 127.5);
  assert.equal(u8Inspected.keptCount, 128);
  assert.match(u8Inspected.warning, /0–255 probability map.*thresholded at >= 127\.5/i);

  // Compact contiguous 1..60 integer instance masks (runs separated by background) combine all labels.
  const inst60 = new Uint8Array(60 * 12);
  for (let lbl = 1; lbl <= 60; lbl += 1) {
    const base = (lbl - 1) * 12;
    for (let k = 0; k < 10; k += 1) inst60[base + k] = lbl;
  }
  const inst60Res = inspectAndBinarizeMask(inst60);
  assert.equal(inst60Res.appliedThreshold, 0.5);
  assert.equal(inst60Res.keptCount, 600);
  assert.match(inst60Res.warning, /60 labels \(1\.\.60\), all counted as lesion/i);

  // Smooth integer percent map holding every value 1..80 (low equal-neighbour ratio) must still cut at 50.
  const smooth80 = new Uint8Array(240);
  for (let i = 0; i < 80; i += 1) smooth80[i] = i + 1;
  for (let i = 0; i < 80; i += 1) smooth80[80 + i] = 80 - i;
  const smooth80Res = inspectAndBinarizeMask(smooth80);
  assert.equal(smooth80Res.appliedThreshold, 50);
  assert.equal(smooth80Res.keptCount, 62);
  assert.match(smooth80Res.warning, /0–100 probability map.*thresholded at >= 50/i);

  // Smooth integer percent map peaking below 50 (0..49) still cuts at 50 and reports 0 kept voxels.
  const smooth49 = new Uint8Array(100);
  for (let i = 0; i < 49; i += 1) smooth49[i] = i + 1;
  const smooth49Res = inspectAndBinarizeMask(smooth49);
  assert.equal(smooth49Res.appliedThreshold, 50);
  assert.equal(smooth49Res.keptCount, 0);
  assert.match(smooth49Res.warning, /0–100 probability map.*thresholded at >= 50/i);

  // Compact quantized integer blocks (0, 25, 50, 75, 100) stay discrete labels with an explicit warning.
  const compactBlocks = new Uint8Array(400);
  for (let i = 0; i < 80; i += 1) compactBlocks[i] = 25;
  for (let i = 80; i < 160; i += 1) compactBlocks[i] = 50;
  for (let i = 160; i < 240; i += 1) compactBlocks[i] = 75;
  for (let i = 240; i < 320; i += 1) compactBlocks[i] = 100;
  const blocksRes = inspectAndBinarizeMask(compactBlocks);
  assert.equal(blocksRes.appliedThreshold, 0.5);
  assert.equal(blocksRes.keptCount, 320);
  assert.match(blocksRes.warning, /4 labels \(25, 50, 75, 100\), all counted as lesion; threshold the map first if these are percentages/i);

  // Clean binary mask (0/1 or 0/255) produces no warning and preserves exact voxels.
  const cleanBinary = inspectAndBinarizeMask(new Uint8Array([0, 1, 0, 1]));
  assert.equal(cleanBinary.isBinary, true);
  assert.equal(cleanBinary.warning, null);
  assert.equal(cleanBinary.keptCount, 2);

  const binary255 = inspectAndBinarizeMask(new Uint8Array([0, 255, 0, 255]));
  assert.equal(binary255.isBinary, true);
  assert.equal(binary255.warning, null);
  assert.equal(binary255.keptCount, 2);

  console.log('mask-transform OK: native/MNI sampling-affine roundtrip + >=0.5 binarization + fixed-header NIfTI.');
})();
