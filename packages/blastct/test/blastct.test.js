import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_NATIVE_VOXELS,
  MAX_WORKING_VOXELS,
  createReferenceReoriented,
  createRescaledGeometry,
  niftiRasToSitkLps,
  prepareVolume1mm,
  resampleLabelsNearest,
  resampleLinear,
  roundHalfToEven,
} from '../src/geometry.js';
import {
  CLASSES,
  CPU_OUTPUT_PATCH,
  WEBGPU_OUTPUT_PATCH,
  checkHounsfieldUnits,
  extractPaddedPatch,
  intensityWindowNormalize,
  planPatches,
  segmentHeadCt,
  writePatchArgmax,
} from '../src/pipeline.js';
import {
  compareMultiClassLabels,
  lesionsCsv,
  measureLesions,
  writeLabelNifti,
} from '../src/results.js';

test('roundHalfToEven matches Python round() half-to-even convention', () => {
  assert.equal(roundHalfToEven(2.5), 2);
  assert.equal(roundHalfToEven(3.5), 4);
  assert.equal(roundHalfToEven(186.5), 186);
  assert.equal(roundHalfToEven(187.5), 188);
});

test('niftiRasToSitkLps and createReferenceReoriented handle flipped and oblique affines', () => {
  // Standard RAS positive diagonal -> LPS has -1 on X and Y, so reorientation flips X and Y.
  const rasIdentity = [
    [1, 0, 0, -10],
    [0, 1, 0, -20],
    [0, 0, 2, 5],
    [0, 0, 0, 1],
  ];
  const lps = niftiRasToSitkLps([16, 12, 8], rasIdentity);
  assert.deepEqual(lps.spacing, [1, 1, 2]);
  assert.deepEqual(lps.origin, [10, 20, 5]);
  assert.deepEqual(lps.direction, [[-1, 0, 0], [0, -1, 0], [0, 0, 1]]);

  const reor = createReferenceReoriented(lps);
  assert.deepEqual(reor.size, [16, 12, 8]);
  assert.deepEqual(reor.direction, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  // Origin shifted by new_dir @ (new_size * new_spacing * flip): [10 - 16, 20 - 12, 5] = [-6, 8, 5]
  assert.deepEqual(reor.origin, [-6, 8, 5]);

  const iso = createRescaledGeometry(reor, [1, 1, 1]);
  assert.deepEqual(iso.size, [16, 12, 15]); // (8 - 1) * 2 + 1 = 15
});

test('prepareVolume1mm checks 1 mm working bound and accepts thin-slice clinical head CTs > 32M native voxels', () => {
  const hugeIsoGeom = {
    size: [500, 500, 200],
    spacing: [1, 1, 1],
    origin: [0, 0, 0],
    direction: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  };
  assert.ok(500 * 500 * 200 > MAX_WORKING_VOXELS);
  assert.throws(() => prepareVolume1mm(new Float32Array(1), hugeIsoGeom), /exceeding the 32M-voxel browser limit/);

  const hugeNativeGeom = {
    size: [1000, 1000, 200],
    spacing: [0.1, 0.1, 0.5],
    origin: [0, 0, 0],
    direction: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  };
  assert.ok(1000 * 1000 * 200 > MAX_NATIVE_VOXELS);
  assert.throws(() => prepareVolume1mm(new Float32Array(1), hugeNativeGeom), /exceeding the 150M-voxel browser limit/);

  // Thin-slice 512 x 512 x 125 at 0.45 x 0.45 x 0.625 mm = 32.8M native voxels, 231 x 231 x 78 = 4.2M at 1 mm (78.5 rounds to even 78)
  const thinSliceGeom = {
    size: [512, 512, 125],
    spacing: [0.45, 0.45, 0.625],
    origin: [0, 0, 0],
    direction: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  };
  const thinData = new Float32Array(512 * 512 * 125);
  const { data: isoData, isoGeom } = prepareVolume1mm(thinData, thinSliceGeom);
  assert.deepEqual(isoGeom.size, [231, 231, 78]);
  assert.equal(isoData.length, 231 * 231 * 78);

  // Zero-copy shortcut when geometry is unchanged and input is already Float32Array
  const sameOut = resampleLinear(thinData, thinSliceGeom, thinSliceGeom, 0, MAX_NATIVE_VOXELS);
  assert.equal(sameOut, thinData);
});

test('writeLabelNifti preserves geometry and resets CT display/metadata header fields', () => {
  const hdr = new Uint8Array(352);
  const dv = new DataView(hdr.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, 4, true);
  dv.setInt16(44, 4, true);
  dv.setInt16(46, 4, true);
  dv.setInt16(68, 0, true);
  dv.setInt16(70, 16, true);
  dv.setInt16(72, 32, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(124, 2000, true); // CT cal_max
  dv.setFloat32(128, -1000, true); // CT cal_min
  hdr.set(Buffer.from('CT scanner descrip'), 148);
  dv.setInt16(252, 1, true);
  dv.setInt16(254, 1, true);
  hdr.set([0x6e, 0x2b, 0x31, 0x00], 344);

  const labels = new Uint8Array(64).fill(2);
  const out = writeLabelNifti(labels, [4, 4, 4], hdr.buffer);
  const outDv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  assert.equal(outDv.getInt16(68, true), 1002); // NIFTI_INTENT_LABEL
  assert.equal(outDv.getInt16(70, true), 2); // uint8
  assert.equal(outDv.getFloat32(124, true), 4); // cal_max
  assert.equal(outDv.getFloat32(128, true), 0); // cal_min
  assert.equal(outDv.getInt16(252, true), 1); // qform_code preserved
  assert.equal(outDv.getInt16(254, true), 1); // sform_code preserved
  const descrip = Buffer.from(out.subarray(148, 228)).toString('ascii').replace(/\0+$/, '');
  assert.equal(descrip, 'BLAST-CT TBI lesion segmentation');
});

test('intensityWindowNormalize clamps [-15, 100] HU and maps linearly to [-1, 1]', () => {
  const input = new Float32Array([-1024, -15, 42.5, 100, 2000]);
  const out = intensityWindowNormalize(input);
  assert.ok(Math.abs(out[0] - (-1)) < 1e-6);
  assert.ok(Math.abs(out[1] - (-1)) < 1e-6);
  assert.ok(Math.abs(out[2] - 0) < 1e-6);
  assert.ok(Math.abs(out[3] - 1) < 1e-6);
  assert.ok(Math.abs(out[4] - 1) < 1e-6);
});

test('planPatches aligns every tile to multiples of 15 and shrinks edge tiles cleanly', () => {
  const patches = planPatches([149, 201, 201], CPU_OUTPUT_PATCH);
  assert.equal(patches.length, 18); // 2 * 3 * 3
  for (const p of patches) {
    for (let a = 0; a < 3; a++) {
      assert.equal(p.outStart[a] % 15, 0);
      assert.equal(p.outSize[a] % 15, 0);
      assert.equal(p.inSize[a], p.outSize[a] + 80);
    }
  }
  const edge = patches.at(-1);
  assert.deepEqual(edge.outStart, [75, 150, 150]);
  assert.deepEqual(edge.outSize, [75, 60, 60]);
  assert.deepEqual(edge.inSize, [155, 140, 140]);

  const gpuPatches = planPatches([149, 201, 201], WEBGPU_OUTPUT_PATCH);
  assert.equal(gpuPatches.length, 100); // 4 * 5 * 5
});

test('extractPaddedPatch uses edge padding and writePatchArgmax maps 5-class logits', () => {
  const shape = [10, 10, 10];
  const vol = new Float32Array(1000);
  vol[0] = 0.25;
  vol[999] = 0.75;
  const patch = extractPaddedPatch(vol, shape, [0, 0, 0], [15, 15, 15]);
  assert.equal(patch.length, 95 * 95 * 95);
  // Corner (-40, -40, -40) clamps to (0, 0, 0) -> 0.25
  assert.equal(patch[0], 0.25);
  // Far corner (+54, +54, +54) clamps to (9, 9, 9) -> 0.75
  assert.equal(patch[patch.length - 1], 0.75);

  const outSize = [15, 15, 15];
  const patchVox = 15 * 15 * 15;
  const logits = new Float32Array(5 * patchVox);
  // Set class 2 highest at (1, 2, 3)
  logits[2 * patchVox + 1 * 225 + 2 * 15 + 3] = 5.0;
  const dst = new Uint8Array(1000);
  writePatchArgmax(logits, outSize, [0, 0, 0], dst, shape);
  assert.equal(dst[1 * 100 + 2 * 10 + 3], 2);
});

test('segmentHeadCt, resampleLabelsNearest, measureLesions, and lesionsCsv integrate end to end', async () => {
  const dims = [16, 16, 10];
  const rasAffine = [
    [-1, 0, 0, 0],
    [0, -1, 0, 0],
    [0, 0, 2, 0],
    [0, 0, 0, 1],
  ];
  const data = new Float32Array(dims[0] * dims[1] * dims[2]).fill(-500);
  const res = await segmentHeadCt({
    data,
    dimsXYZ: dims,
    rasAffine,
    maxOutputPatch: 15,
    runModel: async (_patch, [, , iz, iy, ix]) => {
      const oz = iz - 80;
      const oy = iy - 80;
      const ox = ix - 80;
      const n = oz * oy * ox;
      const logits = new Float32Array(5 * n);
      // Mark class 1 (IPH) at voxel (0, 0, 0) and class 4 (IVH) at (1, 1, 1)
      logits[1 * n + 0] = 3.0;
      logits[4 * n + 1 * oy * ox + 1 * ox + 1] = 3.0;
      return logits;
    },
  });
  assert.equal(res.patches, 8); // iso is 16x16x19 -> 2 x 2 x 2 tiles at maxOutputPatch=15
  assert.equal(res.labels.length, dims[0] * dims[1] * dims[2]);
  assert.equal(res.labels[0], 1);

  const summary = measureLesions(res.labels, res.nativeGeom.spacing);
  assert.equal(summary.classes.length, CLASSES.length);
  assert.ok(summary.classes[0].voxels >= 1);
  assert.ok(Math.abs(summary.voxelMl - 0.002) < 1e-9);

  const csv = lesionsCsv(summary, 'head_ct.nii.gz');
  assert.match(csv, /^scan,class_id,class_key,class_label,voxels,volume_ml\n/);
  assert.match(csv, /"head_ct\.nii\.gz",1,iph,"Intraparenchymal haemorrhage"/);
  assert.match(csv, /"head_ct\.nii\.gz",all,total,"Total lesion burden"/);

  const cmp = compareMultiClassLabels(res.labels, res.labels);
  assert.equal(cmp.diffVoxels, 0);
  assert.equal(cmp.perClass.iph.dice, 1);

  // Verify nearest-neighbor label round-trip on identical geometry
  const same = resampleLabelsNearest(res.labels, res.nativeGeom, res.nativeGeom);
  assert.deepEqual(same, res.labels);
});

test('checkHounsfieldUnits accepts head CTs in HU and refuses HU+1024, 8-bit windowed CT, and MRI', () => {
  // Real head CT distribution: air ~-1000, brain ~35, skull ~1200
  const ct = new Float32Array(1000);
  ct.fill(-1000, 0, 350);
  ct.fill(35, 350, 850);
  ct.fill(1200, 850, 1000);
  assert.equal(checkHounsfieldUnits(ct).ok, true);

  // HU + 1024 (lost DICOM rescale intercept): air ~24, brain ~1059, bone ~2224
  const plus1024 = Float32Array.from(ct, (v) => v + 1024);
  const res1024 = checkHounsfieldUnits(plus1024);
  assert.equal(res1024.ok, false);
  assert.match(res1024.reason, /1024|Hounsfield/i);

  // 8-bit brain window [0, 255]
  const win8 = new Float32Array(1000);
  win8.fill(0, 0, 350);
  win8.fill(130, 350, 850);
  win8.fill(255, 850, 1000);
  const res8 = checkHounsfieldUnits(win8);
  assert.equal(res8.ok, false);
  assert.match(res8.reason, /8-bit|windowed/i);

  // Magnitude MRI [0, 800]
  const mri = new Float32Array(1000);
  mri.fill(0, 0, 300);
  for (let i = 300; i < 1000; i++) mri[i] = 150 + (i % 500);
  const resMri = checkHounsfieldUnits(mri);
  assert.equal(resMri.ok, false);
  assert.match(resMri.reason, /Hounsfield|MRI/i);

  // 512x512x391 thin-slice CT whose length/200000 is 512 must not sample a single air column.
  const thin512 = new Float32Array(512 * 512 * 391);
  for (let i = 0; i < thin512.length; i++) {
    const x = i % 512;
    thin512[i] = x > 100 && x < 400 ? 35 : -1000;
  }
  assert.equal(checkHounsfieldUnits(thin512).ok, true);

  // Interior head crop (min -710), skull-stripped CT (0 or NaN background), and clipped [-100, 300] CT.
  const crop = new Float32Array(1000);
  crop.fill(-710, 0, 5);
  crop.fill(32, 5, 900);
  crop.fill(1500, 900, 1000);
  const cropRes = checkHounsfieldUnits(crop);
  assert.equal(cropRes.ok, true);
  assert.equal(cropRes.warning, null);

  const skullStripped0 = new Float32Array(1000);
  skullStripped0.fill(0, 0, 400);
  for (let i = 400; i < 1000; i++) skullStripped0[i] = 20 + (i % 30);
  const ss0Res = checkHounsfieldUnits(skullStripped0);
  assert.equal(ss0Res.ok, true);
  assert.match(ss0Res.warning, /no air/i);

  const skullStrippedNan = Float32Array.from(skullStripped0, (v) => (v === 0 ? NaN : v));
  const ssNanRes = checkHounsfieldUnits(skullStrippedNan);
  assert.equal(ssNanRes.ok, true);
  assert.match(ssNanRes.warning, /no air/i);

  const clipped = Float32Array.from(ct, (v) => Math.min(300, Math.max(-100, v)));
  const clipRes = checkHounsfieldUnits(clipped);
  assert.equal(clipRes.ok, true);
  assert.match(clipRes.warning, /no air/i);

  // Zero-padded HU + 1024 CT with noisy shifted air (20..28), brain (~1059), and bone (2224):
  // must be refused with the HU + 1024 message rather than mistaking shifted air for brain tissue.
  const paddedPlus1024 = new Float32Array(10000);
  for (let i = 0; i < paddedPlus1024.length; i++) {
    if (i < 2000) paddedPlus1024[i] = 0;
    else if (i < 7000) paddedPlus1024[i] = 20 + (i % 9);
    else if (i < 9500) paddedPlus1024[i] = 1052 + (i % 15);
    else paddedPlus1024[i] = 2224;
  }
  const paddedPlus1024Res = checkHounsfieldUnits(paddedPlus1024);
  assert.equal(paddedPlus1024Res.ok, false);
  assert.match(paddedPlus1024Res.reason, /HU \+ 1024/);

  // Unpadded HU + 1024 CT with variable air (0..24), brain (~1059), and bone (2224): refused.
  const unpaddedPlus1024 = new Float32Array(10000);
  for (let i = 0; i < unpaddedPlus1024.length; i++) {
    if (i < 6500) unpaddedPlus1024[i] = i % 25;
    else if (i < 9300) unpaddedPlus1024[i] = 1052 + (i % 15);
    else unpaddedPlus1024[i] = 2224;
  }
  const unpaddedPlus1024Res = checkHounsfieldUnits(unpaddedPlus1024);
  assert.equal(unpaddedPlus1024Res.ok, false);
  assert.match(unpaddedPlus1024Res.reason, /HU \+ 1024/);

  // Wide-FOV unpadded HU + 1024 CT with noisy air (24 +/- 8, 60%), brain (~1059, 10%), and bone:
  // refused with the HU + 1024 message even when noisy air spreads above 30.
  const wideFovPlus1024 = new Float32Array(10000);
  for (let i = 0; i < wideFovPlus1024.length; i++) {
    if (i < 6000) wideFovPlus1024[i] = 16 + (i % 17);
    else if (i < 7000) wideFovPlus1024[i] = 1059;
    else wideFovPlus1024[i] = 2224;
  }
  const wideFovPlus1024Res = checkHounsfieldUnits(wideFovPlus1024);
  assert.equal(wideFovPlus1024Res.ok, false);
  assert.match(wideFovPlus1024Res.reason, /HU \+ 1024/);

  // Skull-stripped CT in HU (0 outside, brain 25..45): accepted with warning.
  const strippedBrain = new Float32Array(10000);
  for (let i = 0; i < strippedBrain.length; i++) {
    strippedBrain[i] = i < 6500 ? 0 : 25 + (i % 21);
  }
  const strippedBrainRes = checkHounsfieldUnits(strippedBrain);
  assert.equal(strippedBrainRes.ok, true);
  assert.match(strippedBrainRes.warning, /no air/i);

  // Air clipped to 0 with skull kept (brain 25..45, bone 300..1900 up to 20% of voxels): accepted with warning.
  const clippedWithSkull = new Float32Array(10000);
  for (let i = 0; i < clippedWithSkull.length; i++) {
    if (i < 5000) clippedWithSkull[i] = 0;
    else if (i < 8000) clippedWithSkull[i] = 25 + (i % 21);
    else clippedWithSkull[i] = 300 + ((i - 8000) % 1601);
  }
  const clippedWithSkullRes = checkHounsfieldUnits(clippedWithSkull);
  assert.equal(clippedWithSkullRes.ok, true);
  assert.match(clippedWithSkullRes.warning, /no air/i);

  // Normal head CT with air at -1000: accepted without warning.
  const normalCt = new Float32Array(10000);
  for (let i = 0; i < normalCt.length; i++) {
    if (i < 5500) normalCt[i] = -1000;
    else if (i < 8500) normalCt[i] = 25 + (i % 21);
    else normalCt[i] = 300 + ((i - 8500) % 1601);
  }
  const normalCtRes = checkHounsfieldUnits(normalCt);
  assert.equal(normalCtRes.ok, true);
  assert.equal(normalCtRes.warning, null);

  // Saturated 8-bit windowed image (50% zero, 40% 40..59, 10% at 255) must be refused before no-air fallback.
  const win8DarkBg = new Float32Array(10000);
  for (let i = 0; i < win8DarkBg.length; i++) {
    if (i < 5000) win8DarkBg[i] = 0;
    else if (i < 9000) win8DarkBg[i] = 40 + (i % 20);
    else win8DarkBg[i] = 255;
  }
  const win8DarkBgRes = checkHounsfieldUnits(win8DarkBg);
  assert.equal(win8DarkBgRes.ok, false);
  assert.match(win8DarkBgRes.reason, /8-bit|windowed/i);

  // All-NaN volume must be refused.
  const allNan = new Float32Array(1000).fill(NaN);
  assert.equal(checkHounsfieldUnits(allNan).ok, false);

  // Skull-stripped CT with NaN background reports the non-finite count in its warning.
  assert.match(ssNanRes.warning, /400.*non-finite|non-finite.*400/i);
});

test('segmentHeadCt replaces non-finite background voxels with -1000 HU before normalisation and refuses all-NaN volumes', async () => {
  const dims = [16, 16, 10];
  const n = dims[0] * dims[1] * dims[2];
  const rasAffine = [
    [-1, 0, 0, 0],
    [0, -1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const nanBg = new Float32Array(n);
  for (let i = 0; i < n; i++) nanBg[i] = i < 1000 ? NaN : 35;

  let nonFiniteInPatches = 0;
  const res = await segmentHeadCt({
    data: nanBg,
    dimsXYZ: dims,
    rasAffine,
    maxOutputPatch: 15,
    runModel: async (patch, [, , iz, iy, ix]) => {
      for (let i = 0; i < patch.length; i++) {
        if (!Number.isFinite(patch[i])) nonFiniteInPatches += 1;
      }
      return new Float32Array(5 * (iz - 80) * (iy - 80) * (ix - 80));
    },
  });
  assert.equal(nonFiniteInPatches, 0);
  assert.equal(res.nonFiniteReplaced, 1000);

  await assert.rejects(
    () => segmentHeadCt({
      data: new Float32Array(n).fill(NaN),
      dimsXYZ: dims,
      rasAffine,
      maxOutputPatch: 15,
      runModel: async () => new Float32Array(0),
    }),
    /no finite voxel/i,
  );
});
