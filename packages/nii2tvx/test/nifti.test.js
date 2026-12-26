import assert from 'node:assert/strict';
import test from 'node:test';
import { toTsv } from '../src/index.js';
import {
  inspectLesionData,
  matchAxisReorientation,
  parseNifti1,
  prepareLesionNifti,
} from '../src/nifti.js';

const LAS_GRID = {
  dim: [6, 5, 4],
  sform: [
    [-1, 0, 0, 5],
    [0, 1, 0, -2],
    [0, 0, 1, -1],
    [0, 0, 0, 1],
  ],
};

const RAS_SAME_CENTRES_SFORM = [
  [1, 0, 0, 0],
  [0, 1, 0, -2],
  [0, 0, 1, -1],
  [0, 0, 0, 1],
];

function buildNifti1({
  dims = [6, 5, 4],
  extraDim = 1,
  datatype = 2,
  values,
  sform = LAS_GRID.sform,
  sformCode = 4,
  littleEndian = true,
  sclSlope = 1,
  sclInter = 0,
}) {
  const bpp = { 2: 1, 4: 2, 8: 4, 16: 4, 64: 8, 256: 1, 512: 2 }[datatype];
  const nvox = dims[0] * dims[1] * dims[2] * extraDim;
  const buf = new Uint8Array(352 + nvox * bpp);
  const view = new DataView(buf.buffer);
  view.setInt32(0, 348, littleEndian);
  view.setInt16(40, extraDim > 1 ? 4 : 3, littleEndian);
  view.setInt16(42, dims[0], littleEndian);
  view.setInt16(44, dims[1], littleEndian);
  view.setInt16(46, dims[2], littleEndian);
  view.setInt16(48, extraDim, littleEndian);
  view.setInt16(70, datatype, littleEndian);
  view.setInt16(72, bpp * 8, littleEndian);
  view.setFloat32(108, 352, littleEndian);
  view.setFloat32(112, sclSlope, littleEndian);
  view.setFloat32(116, sclInter, littleEndian);
  view.setInt16(254, sformCode, littleEndian);
  for (let c = 0; c < 4; c += 1) {
    view.setFloat32(280 + c * 4, sform[0][c], littleEndian);
    view.setFloat32(296 + c * 4, sform[1][c], littleEndian);
    view.setFloat32(312 + c * 4, sform[2][c], littleEndian);
  }
  for (let i = 0; i < values.length; i += 1) {
    const off = 352 + i * bpp;
    if (datatype === 2) view.setUint8(off, values[i]);
    else if (datatype === 4) view.setInt16(off, values[i], littleEndian);
    else if (datatype === 8) view.setInt32(off, values[i], littleEndian);
    else if (datatype === 16) view.setFloat32(off, values[i], littleEndian);
    else if (datatype === 64) view.setFloat64(off, values[i], littleEndian);
    else if (datatype === 256) view.setInt8(off, values[i]);
    else if (datatype === 512) view.setUint16(off, values[i], littleEndian);
  }
  return buf;
}

test('prepareLesionNifti ignores NaN background and thresholds spline ringing at > 0.5', () => {
  const nvox = 6 * 5 * 4;
  // Float32 mask with NaN outside the brain and a 3-voxel lesion.
  const nanVals = new Float32Array(nvox).fill(NaN);
  nanVals[0] = 0;
  nanVals[1] = 4;
  nanVals[2] = 4;
  nanVals[3] = 4;
  const nanPrepared = prepareLesionNifti(buildNifti1({ datatype: 16, values: nanVals }), LAS_GRID);
  const nanMask = parseNifti1(nanPrepared.nii).data;
  assert.equal(nanMask.reduce((a, b) => a + b, 0), 3);
  assert.equal(nanPrepared.thresholded, false);
  assert.ok(nanPrepared.warnings.some((w) => /NaN/.test(w)));

  // Spline-resampled mask: ringing +/-0.05 across volume, only 4 voxels > 0.5.
  const splineVals = new Float32Array(nvox).fill(0.002);
  splineVals[0] = -0.04;
  splineVals[10] = 0.98;
  splineVals[11] = 1.03;
  splineVals[12] = 0.72;
  splineVals[13] = 0.51;
  splineVals[14] = 0.49;
  const splinePrepared = prepareLesionNifti(buildNifti1({ datatype: 16, values: splineVals }), LAS_GRID);
  const splineMask = parseNifti1(splinePrepared.nii).data;
  assert.equal(splineMask.reduce((a, b) => a + b, 0), 4);
  assert.equal(splinePrepared.thresholded, true);
  assert.ok(splinePrepared.warnings.some((w) => /0\.5/.test(w)));
});

test('prepareLesionNifti refuses continuous anatomical scans (T1w intensities)', () => {
  const nvox = 6 * 5 * 4;
  const t1 = new Float32Array(nvox);
  for (let i = 0; i < nvox; i += 1) t1[i] = i * 25;
  assert.equal(inspectLesionData(t1).kind, 'continuous');
  assert.throws(
    () => prepareLesionNifti(buildNifti1({ datatype: 16, values: t1 }), LAS_GRID),
    /continuous intensities/i,
  );
});

test('prepareLesionNifti accepts float64, int32, int8 and big-endian int16 masks identically', () => {
  const nvox = 6 * 5 * 4;
  const base = new Array(nvox).fill(0);
  base[7] = 1;
  base[22] = 1;
  for (const spec of [
    { datatype: 64, littleEndian: true },
    { datatype: 8, littleEndian: true },
    { datatype: 256, littleEndian: true },
    { datatype: 4, littleEndian: false },
  ]) {
    const nii = buildNifti1({ ...spec, values: base });
    const prepared = prepareLesionNifti(nii, LAS_GRID);
    const decoded = parseNifti1(prepared.nii);
    assert.equal(decoded.datatype, 2);
    assert.equal(decoded.littleEndian, true);
    assert.equal(decoded.data[7], 1);
    assert.equal(decoded.data[22], 1);
    assert.equal(decoded.data.reduce((a, b) => a + b, 0), 2);
  }
});

test('prepareLesionNifti reorients exact RAS-stored masks onto the LAS atlas grid', () => {
  const match = matchAxisReorientation(LAS_GRID.dim, RAS_SAME_CENTRES_SFORM, LAS_GRID.dim, LAS_GRID.sform);
  assert.ok(match && !match.identity);
  assert.deepEqual(match.perm, [0, 1, 2]);
  assert.deepEqual(match.sign, [-1, 1, 1]);

  const nvox = 6 * 5 * 4;
  const rasVals = new Uint8Array(nvox);
  // Put a single voxel at RAS (x=1, y=2, z=3) -> physical x = 1.0 -> LAS x = 5 - 1 = 4.
  rasVals[1 + 6 * (2 + 5 * 3)] = 1;
  const prepared = prepareLesionNifti(
    buildNifti1({ datatype: 2, values: rasVals, sform: RAS_SAME_CENTRES_SFORM }),
    LAS_GRID,
  );
  assert.equal(prepared.reoriented, true);
  assert.ok(prepared.notices.some((n) => /RAS to LAS/.test(n)));
  const out = parseNifti1(prepared.nii);
  assert.equal(out.data[4 + 6 * (2 + 5 * 3)], 1);
  assert.equal(out.data[1 + 6 * (2 + 5 * 3)], 0);
});

test('prepareLesionNifti refuses 4D volumes instead of silently scoring volume 0', () => {
  const nvox = 6 * 5 * 4 * 2;
  const vals = new Uint8Array(nvox);
  vals[1] = 1;
  vals[6 * 5 * 4 + 2] = 1;
  assert.throws(
    () => prepareLesionNifti(buildNifti1({ datatype: 2, extraDim: 2, values: vals }), LAS_GRID),
    /4D lesion files.*not supported/i,
  );
});

test('prepareLesionNifti accepts >16 discrete integer labels and toTsv prefixes threshold notes only when requested', () => {
  const nvox = 6 * 5 * 4;
  const labels20 = new Uint16Array(nvox);
  for (let i = 0; i < 100; i += 1) labels20[i] = 1 + (i % 20);
  const info = inspectLesionData(labels20);
  assert.equal(info.kind, 'discrete');
  assert.equal(info.labels.length, 20);

  const prepared = prepareLesionNifti(buildNifti1({ datatype: 512, values: labels20 }), LAS_GRID);
  assert.equal(prepared.thresholded, false);
  assert.ok(prepared.warnings.some((w) => /20 labels: 1\.\.20/.test(w)));

  // Standard binary TSV has no comment header; thresholded TSV includes the > 0.5 note.
  const plainTsv = toTsv(['AF_L'], [{ id: 'case1', fractions: new Float32Array([0.5]) }]);
  assert.equal(plainTsv, 'id\tAF_L\ncase1\t0.5\n');
  const notedTsv = toTsv(['AF_L'], [{ id: 'case1', fractions: new Float32Array([0.5]) }], {
    notes: ['Non-binary lesion map; thresholded at > 0.5.'],
  });
  assert.equal(notedTsv, '# Non-binary lesion map; thresholded at > 0.5.\nid\tAF_L\ncase1\t0.5\n');
});

test('prepareLesionNifti keeps background zero under nibabel int16 scl_slope/scl_inter scaling residuals', () => {
  const nvox = 6 * 5 * 4;
  // Float mask with tiny scl_inter = 1e-6 offset: only voxel 0 is foreground.
  const fVals = new Float32Array(nvox);
  fVals[0] = 1;
  const withTinyInter = prepareLesionNifti(
    buildNifti1({ datatype: 16, values: fVals, sclSlope: 1, sclInter: 1e-6 }),
    LAS_GRID,
  );
  assert.equal(withTinyInter.info.kind, 'binary');
  const outInter = parseNifti1(withTinyInter.nii);
  let fgInter = 0;
  for (const v of outInter.data) if (v > 0) fgInter += 1;
  assert.equal(fgInter, 1);

  // Nibabel-style int16 binary mask with scl_slope = 1/65535, scl_inter = 0.5:
  // raw -32767 maps to +7.63e-6 (~0), raw 32767 maps to +0.999992 (~1).
  const i16Vals = new Int16Array(nvox).fill(-32767);
  i16Vals[5] = 32767;
  i16Vals[12] = 32767;
  const nibabelScaled = prepareLesionNifti(
    buildNifti1({ datatype: 4, values: i16Vals, sclSlope: 1 / 65535, sclInter: 0.5 }),
    LAS_GRID,
  );
  assert.equal(nibabelScaled.info.kind, 'binary');
  const outNib = parseNifti1(nibabelScaled.nii);
  let fgNib = 0;
  for (const v of outNib.data) if (v > 0) fgNib += 1;
  assert.equal(fgNib, 2);
});

test('prepareLesionNifti keeps sub-0.5 single-value masks', () => {
  const nvox = 6 * 5 * 4;
  // Binary 0/1 mask scaled by slope 0.0039 -> single positive value 0.0039 (< 0.5).
  const u8Vals = new Uint8Array(nvox);
  for (let i = 0; i < 15; i += 1) u8Vals[i] = 1;
  const sloped = prepareLesionNifti(
    buildNifti1({ datatype: 2, values: u8Vals, sclSlope: 0.0039, sclInter: 0 }),
    LAS_GRID,
  );
  assert.equal(sloped.info.kind, 'binary');
  const outSloped = parseNifti1(sloped.nii);
  let fgSloped = 0;
  for (const v of outSloped.data) if (v > 0) fgSloped += 1;
  assert.equal(fgSloped, 15);

  // Float mask with single lesion value 0.4 (< 0.5) keeps all lesion voxels.
  const f4 = new Float32Array(nvox);
  for (let i = 0; i < 12; i += 1) f4[i] = 0.4;
  const float04 = prepareLesionNifti(
    buildNifti1({ datatype: 16, values: f4 }),
    LAS_GRID,
  );
  assert.equal(float04.info.kind, 'binary');
  const out04 = parseNifti1(float04.nii);
  let fg04 = 0;
  for (const v of out04.data) if (v > 0) fg04 += 1;
  assert.equal(fg04, 12);
});

test('prepareLesionNifti warns on empty masks while keeping zero output', () => {
  const nvox = 6 * 5 * 4;
  const empty = prepareLesionNifti(
    buildNifti1({ datatype: 2, values: new Uint8Array(nvox) }),
    LAS_GRID,
  );
  assert.equal(empty.info.kind, 'empty');
  assert.ok(empty.warnings.some((w) => /no lesion voxels/i.test(w)));
  const outEmpty = parseNifti1(empty.nii);
  let fgEmpty = 0;
  for (const v of outEmpty.data) if (v > 0) fgEmpty += 1;
  assert.equal(fgEmpty, 0);
});
