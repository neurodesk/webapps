import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import * as samsrf from '../src/node.js';
import { main as cliMain, parseCommandLine } from '../src/cli.js';
import {
  createInspector,
  createNiftiRunAccumulator,
  decompressNifti,
  exportNiis,
  indexToVoxel,
  invertAffine,
  mmToVoxel,
  parseNiftiHeader,
  preprocessNiftiRuns,
  readLossless,
  readNiftiMask,
  readNiftiRun,
  readNiftiScalar,
  sameNiftiGrid,
  validateVolumeDescriptor,
  volumeDescriptor,
  voxelToIndex,
  voxelToMm,
  writeFloat32Nifti,
  writeLossless,
} from '../src/index.js';
import { matFile } from './fixtures.js';

/** Builds a synthetic NIfTI-1 file in memory with configurable datatype, endianness, scaling, and affine. */
function makeNifti({
  dims,
  data,
  datatype = 16,
  littleEndian = true,
  slope = 1,
  inter = 0,
  sform = null,
  qform = null,
  sformCode = null,
  qformCode = null,
  xyztUnits = 2,
  magic = 'n+1',
}) {
  const rank = dims.length;
  const stride = { 2: 1, 4: 2, 8: 4, 16: 4, 64: 8, 256: 1, 512: 2, 768: 4 }[datatype];
  const out = new Uint8Array(352 + data.length * stride);
  const view = new DataView(out.buffer);
  view.setInt32(0, 348, littleEndian);
  view.setInt16(40, rank, littleEndian);
  for (let i = 0; i < rank; i += 1) view.setInt16(42 + i * 2, dims[i], littleEndian);
  for (let i = rank; i < 7; i += 1) view.setInt16(42 + i * 2, 1, littleEndian);
  view.setInt16(70, datatype, littleEndian);
  view.setInt16(72, stride * 8, littleEndian);
  view.setFloat32(76, qform?.qfac ?? 1, littleEndian);
  view.setFloat32(80, qform?.pixDims?.[0] ?? 2, littleEndian);
  view.setFloat32(84, qform?.pixDims?.[1] ?? 2, littleEndian);
  view.setFloat32(88, qform?.pixDims?.[2] ?? 3, littleEndian);
  view.setFloat32(108, 352, littleEndian);
  view.setFloat32(112, slope, littleEndian);
  view.setFloat32(116, inter, littleEndian);
  view.setUint8(123, xyztUnits);
  if (qform) {
    view.setInt16(252, qformCode ?? 1, littleEndian);
    view.setFloat32(256, qform.b ?? 0, littleEndian);
    view.setFloat32(260, qform.c ?? 0, littleEndian);
    view.setFloat32(264, qform.d ?? 0, littleEndian);
    view.setFloat32(268, qform.offset?.[0] ?? 0, littleEndian);
    view.setFloat32(272, qform.offset?.[1] ?? 0, littleEndian);
    view.setFloat32(276, qform.offset?.[2] ?? 0, littleEndian);
  }
  if (sform) {
    view.setInt16(254, sformCode ?? 1, littleEndian);
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        view.setFloat32(280 + (r * 4 + c) * 4, sform[r][c], littleEndian);
      }
    }
  }
  for (let i = 0; i < 3; i += 1) out[344 + i] = magic.charCodeAt(i);
  for (let i = 0; i < data.length; i += 1) {
    const off = 352 + i * stride;
    if (datatype === 2) view.setUint8(off, data[i]);
    else if (datatype === 4) view.setInt16(off, data[i], littleEndian);
    else if (datatype === 8) view.setInt32(off, data[i], littleEndian);
    else if (datatype === 16) view.setFloat32(off, data[i], littleEndian);
    else if (datatype === 64) view.setFloat64(off, data[i], littleEndian);
    else if (datatype === 256) view.setInt8(off, data[i]);
    else if (datatype === 512) view.setUint16(off, data[i], littleEndian);
    else if (datatype === 768) view.setUint32(off, data[i], littleEndian);
  }
  return out;
}

function syntheticBarsMat(side = 4, volumes = 24) {
  const movie = new Array(side * side * volumes).fill(0);
  for (let t = 0; t < volumes; t += 1) {
    const bar = t % (side + 1);
    for (let y = 0; y < side; y += 1) {
      if (bar < side) movie[y + side * (bar + side * t)] = 1;
    }
  }
  return matFile({ ApFrm: { dims: [side, side, volumes], data: movie } });
}

test('gzip allows all frames in a run but refuses excess data beyond its declared extent', async () => {
  const run = makeNifti({ dims: [16, 16, 16, 6], data: new Float32Array(16 * 16 * 16 * 6).fill(2.5) });
  const gzip = gzipSync(run);
  assert.deepEqual(await decompressNifti(gzip), run);
  const prefix = await decompressNifti(gzip, { maxBytes: 352 });
  assert.ok(prefix.length < run.length);
  assert.equal(parseNiftiHeader(prefix).dims[4], 6);
  new DataView(run.buffer).setInt16(48, 1, true);
  await assert.rejects(decompressNifti(gzipSync(run)), /NIfTI.*declared/);
});

test('parseNiftiHeader handles endianness, scaling, qform/sform precedence, LAS affines, and rejections', async () => {
  // LAS oblique affine (flipped X axis!)
  const lasAffine = [
    [-2.5, 0.2, 0, 12],
    [0.1, 2.5, 0, -8],
    [0, 0, 3.0, -4],
    [0, 0, 0, 1],
  ];
  const rawBe = makeNifti({
    dims: [3, 4, 2],
    data: Array.from({ length: 24 }, (_, i) => i - 5),
    datatype: 4, // INT16 big-endian
    littleEndian: false,
    slope: 0.5,
    inter: 10,
    sform: lasAffine,
    qform: { pixDims: [9, 9, 9], offset: [99, 99, 99] },
  });
  const header = parseNiftiHeader(rawBe);
  assert.equal(header.littleEndian, false);
  assert.deepEqual([header.nx, header.ny, header.nz], [3, 4, 2]);
  // sform takes precedence over qform
  assert.ok(Math.abs(header.affine[0][0] - (-2.5)) < 1e-5);
  assert.ok(Math.abs(header.affine[0][3] - 12) < 1e-5);

  // Round-trip LAS affine inverse and native voxel indexing
  const inv = invertAffine(header.affine);
  for (let k = 0; k < 2; k += 1) {
    for (let j = 0; j < 4; j += 1) {
      for (let i = 0; i < 3; i += 1) {
        const mm = voxelToMm(i, j, k, header.affine);
        assert.deepEqual(mmToVoxel(mm, inv, [3, 4, 2]), [i, j, k]);
        const idx = voxelToIndex(i, j, k, [3, 4, 2]);
        assert.deepEqual(indexToVoxel(idx, [3, 4, 2]), [i, j, k]);
      }
    }
  }

  // Zero slope ignores nonzero intercept
  const zeroSlope = makeNifti({ dims: [2, 2, 1], data: [1, 2, 3, 4], datatype: 16, slope: 0, inter: 999 });
  assert.deepEqual([...readNiftiScalar(zeroSlope).data], [1, 2, 3, 4]);

  // Float64 high-offset small-signal preserves full double precision (no premature float32 rounding!)
  const highOffset = [1e9 + 1e-4, 1e9 + 2e-4, 1e9 + 3e-4, 1e9 + 4e-4];
  const f64Nii = makeNifti({ dims: [2, 2, 1], data: highOffset, datatype: 64 });
  assert.deepEqual([...readNiftiScalar(f64Nii).data], highOffset);

  // Gzipped decompression matches uncompressed bytes
  const gz = gzipSync(zeroSlope);
  assert.deepEqual(await decompressNifti(gz), zeroSlope);

  // Negative nonzero mask values are selected; NaN masks and empty masks are rejected
  const negMask = makeNifti({ dims: [3, 2, 1], data: [0, -1, 0, 2, 0, 0], datatype: 4 });
  assert.deepEqual([...readNiftiMask(negMask).indices], [1, 3]);
  const nanMask = makeNifti({ dims: [2, 1, 1], data: [1, NaN], datatype: 16 });
  assert.throws(() => readNiftiMask(nanMask), /contains NaN/);
  const emptyMask = makeNifti({ dims: [2, 1, 1], data: [0, 0], datatype: 2 });
  assert.throws(() => readNiftiMask(emptyMask), /selects 0 voxels/);

  // Rejects NIfTI-2, ni1 pairs, and truncated payloads
  const nii2 = new Uint8Array(540);
  new DataView(nii2.buffer).setInt32(0, 540, true);
  assert.throws(() => parseNiftiHeader(nii2), /NIfTI-2/);
  const ni1 = makeNifti({ dims: [2, 1, 1], data: [1, 2], magic: 'ni1' });
  assert.throws(() => parseNiftiHeader(ni1), /ni1/);
  assert.throws(() => readNiftiScalar(zeroSlope.subarray(0, 356)), /Truncated/);

  // sameNiftiGrid rejects flipped affine even with identical voxel counts
  const flipped = makeNifti({
    dims: [3, 4, 2],
    data: new Array(24).fill(0),
    sform: [[2.5, 0.2, 0, 12], [0.1, 2.5, 0, -8], [0, 0, 3.0, -4], [0, 0, 0, 1]],
  });
  assert.equal(sameNiftiGrid(header, parseNiftiHeader(flipped)), false);
});

test('volumetric pRF & RC fit matches identical courses, round-trips lossless + NIfTI exports, and rejects flipped comparison', () => {
  const dims = [3, 2, 2]; // 12 voxels, asymmetric
  const totalVoxels = 12;
  const volumes = 24;
  const apMat = syntheticBarsMat(4, volumes);
  const ap = samsrf.readApertures(apMat, 'mat');
  const apBytes = ap.serialize();
  const xy = ap.scaledXy(1);
  const kernel = samsrf.hrf.spmCanonical(1);
  const synth = (x0, y0, s, offset) => {
    const rfp = samsrf.prfProfile('@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)', [x0, y0, s], xy);
    const conv = samsrf.hrf.convolve(samsrf.predictTimecourse(rfp, ap), kernel, 1);
    return Array.from(conv, (v, t) => 1e6 + 5 * v + 0.002 * Math.sin(t * 1.3 + offset));
  };

  // Pick two noncontiguous voxels: (1, 0, 0) -> index 1 and (2, 1, 1) -> index 11
  const vA = voxelToIndex(1, 0, 0, dims);
  const vB = voxelToIndex(2, 1, 1, dims);
  const lasAffine = [
    [-2, 0, 0, 10],
    [0, 2, 0, -4],
    [0, 0, 3, 1],
    [0, 0, 0, 1],
  ];
  const makeRun = (phase) => {
    const frameMajor = new Float64Array(totalVoxels * volumes);
    const cA = synth(-0.3, 0.2, 0.35, phase);
    const cB = synth(0.4, -0.25, 0.4, phase + 1);
    for (let t = 0; t < volumes; t += 1) {
      frameMajor[t * totalVoxels + vA] = cA[t];
      frameMajor[t * totalVoxels + vB] = cB[t];
    }
    return makeNifti({ dims: [...dims, volumes], data: frameMajor, datatype: 64, sform: lasAffine });
  };
  let run1;
  let run2;
  try {
    run1 = makeRun(0.1);
    run2 = makeRun(0.2);
  } finally {
    ap.free();
  }
  const maskVals = new Int16Array(totalVoxels);
  maskVals[vA] = 1;
  maskVals[vB] = -2; // negative nonzero mask voxel
  const maskNii = makeNifti({ dims, data: maskVals, datatype: 4, sform: lasAffine });
  const mask = readNiftiMask(maskNii);
  assert.deepEqual([...mask.indices], [vA, vB]);

  const prep = preprocessNiftiRuns([run1, run2], { mask, normalise: 'zscore', combine: 'average', noiseCeiling: true });
  assert.equal(prep.totalVertices, totalVoxels);
  assert.deepEqual([...prep.kept], [vA, vB]);
  assert.equal(prep.volumes, volumes);
  assert.ok(prep.noiseCeiling instanceof Float64Array && prep.noiseCeiling.length === 2);
  assert.ok(prep.noiseCeiling[0] > 0.99);
  assert.ok(prep.mean instanceof Float32Array && prep.mean.length === totalVoxels);

  const model = {
    Name: 'VolPRF', TR: 1, Scaling_Factor: 1, Hrf: 0, Aperture_File: 'aps',
    Prf_Function: '@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)',
    Param_Names: ['x0', 'y0', 'Sigma'], Scaled_Param: [1, 1, 1], Only_Positive: [0, 0, 1],
    Param1: [-0.5, 0, 0.5], Param2: [-0.5, 0, 0.5], Param3: [0.3, 0.5], Fine_Fit_Threshold: 0,
  };
  const spec = {
    kind: 'prf',
    model: JSON.stringify(model),
    apertures: apBytes,
    data: { volumes, vertices: prep.kept, courses: prep.data, arithmeticReference: 'current' },
    noiseCeiling: prep.noiseCeiling,
    totalVertices: totalVoxels,
    volume: prep.volume,
  };
  const job = samsrf.createJob(spec);
  let merged;
  try { merged = samsrf.runJob(job, 2); } finally { job.free(); }

  // Export 3D float32 NIfTIs and verify zero outside mask, finite fitted values inside mask, and exact affine preservation
  const niis = exportNiis(merged.maps, 'vol_VolPRF', prep.volume);
  const r2File = niis.find((f) => f.name === 'vol_VolPRF_r^2.nii');
  const polFile = niis.find((f) => f.name === 'vol_VolPRF_pol.nii');
  assert.ok(r2File && polFile);
  const r2Read = readNiftiScalar(r2File.bytes);
  assert.equal(sameNiftiGrid(r2Read.header, prep.volume), true);
  assert.equal(r2Read.data[0], 0, 'outside mask stays 0');
  assert.ok(r2Read.data[vA] > 0.4, `vA R^2=${r2Read.data[vA]}`);
  assert.ok(r2Read.data[vB] > 0.4, `vB R^2=${r2Read.data[vB]}`);
  // Without detrending the short HRF ramp, high-offset float64 courses recover R^2 > 0.999
  const rawPrep = preprocessNiftiRuns([run1, run2], { mask, normalise: 'none', combine: 'average', noiseCeiling: true });
  const rawJob = samsrf.createJob({ ...spec, data: { volumes, vertices: rawPrep.kept, courses: rawPrep.data, arithmeticReference: 'current' }, noiseCeiling: rawPrep.noiseCeiling });
  try {
    const rawMerged = samsrf.runJob(rawJob, 1);
    const rawR2Row = rawMerged.maps.data.subarray(0, totalVoxels);
    assert.ok(rawR2Row[vA] > 0.999, `raw vA R^2=${rawR2Row[vA]}`);
    assert.ok(rawR2Row[vB] > 0.999, `raw vB R^2=${rawR2Row[vB]}`);
  } finally {
    rawJob.free();
  }

  // Lossless round-trip preserves volume geometry descriptor
  const losslessBytes = writeLossless(merged, { precision: 'double', volume: prep.volume });
  const reloaded = readLossless(losslessBytes);
  assert.equal(sameNiftiGrid(reloaded.volume, prep.volume), true);

  // Inspector works on volumetric results, computes ijk/mm, replays timecourse exactly, and rejects flipped grid comparison
  const ins = createInspector(spec, reloaded, { analysis: 'prf', model, hemisphere: 'vol', space: 'volume', volume: reloaded.volume });
  const flippedVol = { ...reloaded.volume, affine: [[2, 0, 0, 10], [0, 2, 0, -4], [0, 0, 3, 1], [0, 0, 0, 1]] };
  const otherIns = createInspector(null, { ...reloaded, volume: flippedVol }, { analysis: 'prf', model, hemisphere: 'vol', space: 'volume', volume: flippedVol });
  try {
    assert.equal(ins.space, 'volume');
    const pB = ins.parameters(vB);
    assert.deepEqual(pB.ijk, [2, 1, 1]);
    assert.deepEqual(pB.mm, voxelToMm(2, 1, 1, lasAffine));
    const tc = ins.timecourse(vA);
    assert.equal(tc.parity, 'exact');
    assert.ok(Math.abs(tc.traceR2 - tc.savedR2) < 1e-12);
    assert.throws(() => ins.compareWith(otherIns, 'R^2'), /different grids/);
  } finally {
    ins.free();
    otherIns.free();
  }

  // writeFloat32Nifti round-trips header bytes cleanly
  const bgBytes = writeFloat32Nifti(prep.mean, prep.volume);
  assert.equal(sameNiftiGrid(parseNiftiHeader(bgBytes), prep.volume), true);
});

test('CLI supports volumetric NIfTI runs and ROI masks in single and multi-shard modes and refuses invalid combos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'samsrf-vol-cli-'));
  try {
    const dims = [2, 2, 2];
    const volumes = 16;
    const apMat = syntheticBarsMat(2, volumes);
    const frameMajor = new Float32Array(8 * volumes);
    for (let t = 0; t < volumes; t += 1) {
      frameMajor[t * 8 + 1] = Math.sin(t * 0.7) + (t % 3 === 0 ? 1 : 0);
      frameMajor[t * 8 + 5] = Math.cos(t * 0.5) + (t % 3 === 1 ? 1 : 0);
    }
    const runPath = join(dir, 'sub-01_task-bars_bold.nii.gz');
    const maskPath = join(dir, 'sub-01_roi_mask.nii.gz');
    const apPath = join(dir, 'aps.mat');
    const modelPath = join(dir, 'rc.json');
    writeFileSync(runPath, gzipSync(makeNifti({ dims: [...dims, volumes], data: frameMajor, datatype: 16 })));
    writeFileSync(maskPath, gzipSync(makeNifti({ dims, data: [0, 1, 0, 0, 0, 1, 0, 0], datatype: 2 })));
    writeFileSync(apPath, apMat);
    writeFileSync(modelPath, JSON.stringify({ Name: 'VolRC', TR: 1, Scaling_Factor: 1, Hrf: 1, Aperture_File: 'aps' }));

    // Refuses CF with volumetric runs, mixed GIfTI/NIfTI, and .label ROI with NIfTI runs
    assert.throws(() => parseCommandLine(['cf', modelPath, join(dir, 'bad'), '--runs', runPath, '--seed', 'lh.s.label', '--template', 'lh_t.gii']), /surface GIfTI/);
    assert.throws(() => parseCommandLine(['rc', modelPath, join(dir, 'bad'), '--runs', runPath, 'lh_r.gii', '--apertures', apPath]), /Cannot mix/);
    assert.throws(() => parseCommandLine(['rc', modelPath, join(dir, 'bad'), '--runs', runPath, '--roi', 'lh.V1.label', '--apertures', apPath]), /NIfTI ROI mask/);

    const out1 = join(dir, 'out1');
    const out2 = join(dir, 'out2');
    let err = '';
    const capture = { write: (s) => { err += s; } };
    const code1 = await cliMain(['rc', modelPath, out1, '--runs', runPath, '--roi', maskPath, '--apertures', apPath, '--shards', '1'], { stdout: { write() {} }, stderr: capture });
    assert.equal(code1, 0, err);
    const code2 = await cliMain(['rc', modelPath, out2, '--runs', runPath, '--roi', maskPath, '--apertures', apPath, '--shards', '2'], { stdout: { write() {} }, stderr: capture });
    assert.equal(code2, 0, err);

    const prov = JSON.parse(readFileSync(join(out1, 'vol_VolRC_Rcp_provenance.json'), 'utf8'));
    assert.equal(prov.space, 'volume');
    assert.deepEqual(prov.volume.dims, dims);
    assert.equal(prov.options.hemisphere, 'vol');
    assert.equal(prov.analysedVertices, 2);
    assert.ok(prov.outputs.includes('vol_VolRC_Rcp_r^2.nii'));
    assert.ok(prov.outputs.includes('vol_VolRC_Rcp_pol.nii'));

    // Single-shard and 2-shard outputs are byte-identical
    assert.deepEqual(
      readFileSync(join(out1, 'vol_VolRC_Rcp_r^2.nii')),
      readFileSync(join(out2, 'vol_VolRC_Rcp_r^2.nii')),
    );
    assert.deepEqual(
      readFileSync(join(out1, 'vol_VolRC_Rcp_lossless.bin')),
      readFileSync(join(out2, 'vol_VolRC_Rcp_lossless.bin')),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('volumetric edge cases: near-180 qform, viewerSafe sform, arithmeticReference refusal, mask size/transform checks, and meter-to-mm readout', () => {
  // 1. Near-180 deg rotation about [1, 1, 0] in qform matches equivalent sform.
  const b = Math.fround(Math.SQRT1_2);
  const c = Math.fround(Math.SQRT1_2);
  const q180 = makeNifti({
    dims: [2, 2, 2],
    data: new Float32Array(8),
    qformCode: 1,
    qform: { b, c, d: 0, pixDims: [2, 2, 2], offset: [5, -3, 1] },
  });
  const s180 = makeNifti({
    dims: [2, 2, 2],
    data: new Float32Array(8),
    sformCode: 1,
    sform: [[0, 2, 0, 5], [2, 0, 0, -3], [0, 0, -2, 1], [0, 0, 0, 1]],
  });
  assert.equal(sameNiftiGrid(parseNiftiHeader(q180), parseNiftiHeader(s180)), true);

  // 2. viewerSafe writes qform_code=0 + authoritative sform even when source had qform_code > sform_code.
  const dual = makeNifti({
    dims: [2, 2, 1],
    data: new Float32Array(4),
    sformCode: 1,
    sform: [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]],
    qformCode: 2,
    qform: { b: 0, c: 0, d: 0, pixDims: [2, 2, 2], offset: [100, 0, 0] },
  });
  const desc = volumeDescriptor(parseNiftiHeader(dual));
  const viewerBytes = writeFloat32Nifti(new Float32Array(4), desc, { viewerSafe: true });
  const viewerHdr = parseNiftiHeader(viewerBytes);
  assert.equal(viewerHdr.qformCode, 0);
  assert.equal(viewerHdr.sformCode, 1);
  assert.equal(viewerHdr.affine[0][3], 0);
  // Exported map preserves both original codes.
  const exportBytes = writeFloat32Nifti(new Float32Array(4), desc);
  const exportHdr = parseNiftiHeader(exportBytes);
  assert.equal(exportHdr.qformCode, 2);
  assert.equal(exportHdr.sformCode, 1);

  // 3. validateVolumeDescriptor rejects contradictory headerBase64 vs stored affine.
  const tampered = { ...desc, affine: [[-2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]] };
  assert.throws(() => validateVolumeDescriptor(tampered), /headerBase64 disagrees/);

  // 4. Non-current Arithmetic_Reference is refused for volumetric runs.
  const run2x2x1 = makeNifti({ dims: [2, 2, 1, 4], data: new Float32Array(16).fill(1) });
  assert.throws(
    () => createNiftiRunAccumulator({ runCount: 1, arithmeticReference: 'matlab-intel' }),
    /supports only Arithmetic_Reference "current"/,
  );
  assert.throws(
    () => preprocessNiftiRuns([run2x2x1], { arithmeticReference: 'matlab-amd' }),
    /supports only Arithmetic_Reference "current"/,
  );

  // 5. Mask larger than run gives a clear dimension mismatch error (not raw DataView RangeError).
  const bigMask = readNiftiMask(makeNifti({ dims: [4, 4, 2], data: new Uint8Array(32).fill(1), datatype: 2 }));
  assert.throws(() => preprocessNiftiRuns([run2x2x1], { mask: bigMask }), /ROI mask dimensions \(4x4x2\) do not match functional run dimensions \(2x2x1\)/);

  // 6. Mask with no spatial transform (sformCode=0, qformCode=0) and matching dims is accepted.
  const noXformMask = readNiftiMask(makeNifti({ dims: [2, 2, 1], data: [1, 0, 1, 0], datatype: 2, sformCode: 0, qformCode: 0 }));
  const prep = preprocessNiftiRuns([run2x2x1], { mask: noXformMask, normalise: 'none' });
  assert.deepEqual([...prep.kept], [0, 2]);

  // 7. Inspector converts meters (xyztUnits=1) to millimetres in parameters(v).mm.
  const meterVol = {
    dims: [2, 1, 1],
    pixDims: [0.002, 0.002, 0.002],
    xyztUnits: 1,
    qformCode: 0,
    sformCode: 1,
    affine: [[0.002, 0, 0, 0.012], [0, 0.002, 0, 0], [0, 0, 0.002, 0], [0, 0, 0, 1]],
    headerBase64: null,
  };
  const meterMerged = { maps: { values: ['R^2'], vertices: 2, data: Float64Array.of(0.5, 0.8) }, raw: null, analysed: null, imaginary: null };
  const ins = createInspector(null, meterMerged, { analysis: 'prf', hemisphere: 'vol', space: 'volume', volume: meterVol });
  try {
    const p1 = ins.parameters(1);
    assert.ok(Math.abs(p1.mm[0] - 14) < 1e-9, `expected 14 mm, got ${p1.mm[0]}`);
  } finally {
    ins.free();
  }
});
