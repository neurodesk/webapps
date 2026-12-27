import test from "node:test";
import assert from "node:assert/strict";
import { analyze, normalizeBackgroundToUint8, selectPeakChangeSlice } from "../src/analyze.js";

function makeNifti1(dims, data, { datatype = 2, xyztUnits = 2, affine = null } = {}) {
  const is4d = dims.length === 4;
  const [nx, ny, nz] = dims;
  const nt = is4d ? dims[3] : 1;
  const bytesPerVox = datatype === 64 ? 8 : datatype === 16 ? 4 : datatype === 512 || datatype === 4 ? 2 : 1;
  const buf = new ArrayBuffer(352 + data.length * bytesPerVox);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, is4d ? 4 : 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, nt, true);
  dv.setInt16(70, datatype, true);
  dv.setInt16(72, bytesPerVox * 8, true);
  dv.setFloat32(76, 1, true);
  const aff = affine ?? [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
  ];
  dv.setFloat32(80, Math.hypot(aff[0][0], aff[1][0], aff[2][0]), true);
  dv.setFloat32(84, Math.hypot(aff[0][1], aff[1][1], aff[2][1]), true);
  dv.setFloat32(88, Math.hypot(aff[0][2], aff[1][2], aff[2][2]), true);
  dv.setFloat32(92, 1, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setUint8(123, xyztUnits);
  dv.setInt16(252, 0, true);
  dv.setInt16(254, 1, true);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      dv.setFloat32(280 + (r * 4 + c) * 4, aff[r][c], true);
    }
  }
  const magic = "n+1\0";
  for (let i = 0; i < 4; i += 1) dv.setUint8(344 + i, magic.charCodeAt(i));
  for (let i = 0; i < data.length; i += 1) {
    if (datatype === 2) dv.setUint8(352 + i, data[i]);
    else if (datatype === 64) dv.setFloat64(352 + i * 8, data[i], true);
    else if (datatype === 512) dv.setUint16(352 + i * 2, data[i], true);
    else if (datatype === 4) dv.setInt16(352 + i * 2, data[i], true);
  }
  return new File([buf], "test.nii");
}

function drawBox(arr, shape, offset, x0, x1, y0, y1, z0, z1, val = 2) {
  const [nx, ny] = shape;
  const nxy = nx * ny;
  for (let k = z0; k <= z1; k += 1) {
    for (let j = y0; j <= y1; j += 1) {
      for (let i = x0; i <= x1; i += 1) {
        arr[offset + i + nx * j + nxy * k] = val;
      }
    }
  }
}

test("missing optional thresholds use defaults while an explicit zero keeps small lesions", async () => {
  const data = new Uint8Array(8 * 8 * 3 * 2).fill(2);
  const masks = [makeNifti1([8, 8, 3, 2], data)];
  const run = (minMeasurableMm, maxTargets) =>
    analyze({ masks }, { timepoints: "0,30", minMeasurableMm, maxTargets });
  const standard = await run(10, 5);
  assert.equal(standard.details.baselineTargets.length, 0);
  for (const missing of [null, "  ", NaN, "n/a", false]) {
    const result = await run(missing, missing);
    assert.deepEqual(result.details.baselineTargets, standard.details.baselineTargets);
    assert.deepEqual(result.details.warnings, standard.details.warnings);
  }
  assert.equal((await run("0", "1")).details.baselineTargets.length, 1);
  await assert.rejects(run(-1, 5), /non-negative/);
  await assert.rejects(run(10, 6), /between 1 and 5/);
});

test("analyze accepts 4D NIfTI, multi-3D NIfTI list, and micron spatial units without double-scaling", async () => {
  const shape = [30, 30, 10];
  const nVol = shape[0] * shape[1] * shape[2];
  const data4d = new Uint8Array(nVol * 3);
  drawBox(data4d, shape, 0, 5, 16, 5, 16, 2, 5, 2);
  drawBox(data4d, shape, nVol, 5, 18, 5, 18, 2, 6, 2);
  drawBox(data4d, shape, 2 * nVol, 5, 21, 5, 21, 2, 7, 2);

  const f4d = makeNifti1([...shape, 3], data4d, { xyztUnits: 10 });
  const ref = makeNifti1(shape, new Int16Array(nVol), { datatype: 4, xyztUnits: 2 });

  const r4d = await analyze(
    { masks: [f4d], reference: [ref] },
    { timepoints: "0, 30, 60", timeUnit: "days", targetLabels: "2" }
  );
  assert.equal(r4d.details.responseSummary.recist1d.finalResponse, "PD");
  assert.ok(r4d.images.change_map);
  assert.ok(r4d.tables.metrics.rows.length >= 10);

  // Equivalent ordered 3D masks produce identical volumes and categories
  const f3ds = [0, 1, 2].map((t) =>
    makeNifti1(shape, data4d.subarray(t * nVol, (t + 1) * nVol), { xyztUnits: 2 })
  );
  const r3d = await analyze(
    { masks: f3ds },
    { timepoints: "0, 30, 60", timeUnit: "days", targetLabels: "2" }
  );
  assert.equal(r3d.details.spatial.baselineVolumeMl, r4d.details.spatial.baselineVolumeMl);
  assert.equal(r3d.details.spatial.finalVolumeMl, r4d.details.spatial.finalVolumeMl);

  // Equivalent micron encoding (1000 um = 1 mm, xyztUnits=3 -> spatial unit code 3 = um) must NOT double-scale
  const umAff = [
    [1000, 0, 0, 0],
    [0, 1000, 0, 0],
    [0, 0, 1000, 0],
  ];
  const fUm = makeNifti1([...shape, 3], data4d, { xyztUnits: 3, affine: umAff });
  const rUm = await analyze(
    { masks: [fUm] },
    { timepoints: "0, 30, 60", timeUnit: "days", targetLabels: "2" }
  );
  assert.ok(Math.abs(rUm.details.spatial.baselineVolumeMl - r4d.details.spatial.baselineVolumeMl) < 1e-9);
});

test("analyze rejects Float64 fractional labels, unitless headers, and mismatched reference grids", async () => {
  const shape = [8, 8, 4];
  const nVol = 8 * 8 * 4;
  const badFloat = new Float64Array(nVol * 2);
  badFloat[10] = 1.00000001;
  const fBad = makeNifti1([...shape, 2], badFloat, { datatype: 64, xyztUnits: 10 });
  await assert.rejects(
    () => analyze({ masks: [fBad] }, { timepoints: "0, 10", targetLabels: "1" }),
    /non-integer/
  );

  const fBadUnits = makeNifti1([...shape, 2], new Uint8Array(nVol * 2), { xyztUnits: 4 });
  await assert.rejects(
    () => analyze({ masks: [fBadUnits] }, { timepoints: "0, 10" }),
    /spatial units/
  );

  // xyzt_units=0 (nibabel/MATLAB default) is assumed mm and noted in warnings.
  const u0Data = new Uint8Array(nVol * 2);
  u0Data[10] = 1;
  u0Data[nVol + 10] = 1;
  const fUnitless = makeNifti1([...shape, 2], u0Data, { xyztUnits: 0 });
  const rUnitless = await analyze({ masks: [fUnitless] }, { timepoints: "0, 10" });
  assert.ok(rUnitless.details.warnings.some((w) => /xyzt_units=0.*millimetres/i.test(w)));

  const fGood = makeNifti1([...shape, 2], new Uint8Array(nVol * 2), { xyztUnits: 10 });
  const refMismatch = makeNifti1([8, 8, 5], new Int16Array(8 * 8 * 5), { datatype: 4, xyztUnits: 2 });
  await assert.rejects(
    () => analyze({ masks: [fGood], reference: [refMismatch] }, { timepoints: "0, 10" }),
    /spatial dimensions/
  );
});

test("analyze warns on conflicting sform/qform, strips conflicting qform on export, and sorts multi-3D masks naturally", async () => {
  const shape = [20, 20, 6];
  const nVol = 20 * 20 * 6;
  const d0 = new Uint8Array(nVol);
  const d1 = new Uint8Array(nVol);
  const d2 = new Uint8Array(nVol);
  drawBox(d0, shape, 3, 14, 3, 14, 1, 4, 2);
  drawBox(d1, shape, 3, 15, 3, 15, 1, 4, 2);
  drawBox(d2, shape, 3, 17, 3, 17, 1, 4, 2);

  // Deliberately pass out-of-order filenames (visit10, visit2, visit1)
  const makeNamed = (buf, name, conflictQform = false) => {
    const f = makeNifti1(shape, buf, { xyztUnits: 2 });
    return f.arrayBuffer().then((ab) => {
      if (conflictQform) {
        const dv = new DataView(ab);
        dv.setInt16(252, 1, true); // qform_code = 1
        dv.setFloat32(268, 5.0, true); // qoffset_x shifted 5 mm from sform!
      }
      return new File([ab], name);
    });
  };
  const f10 = await makeNamed(d2, "visit10.nii");
  const f2 = await makeNamed(d1, "visit2.nii");
  const f1 = await makeNamed(d0, "visit1.nii", true);

  const res = await analyze(
    { masks: [f10, f2, f1] },
    { timepoints: "0, 30, 60", targetLabels: "2" }
  );
  assert.deepEqual(res.details.maskFileOrder, ["visit1.nii", "visit2.nii", "visit10.nii"]);
  assert.ok(res.details.warnings.some((w) => /sform\/qform disagreement/i.test(w)));
  // Exported change_map omits the conflicting qform
  const rawBytes = res.images.change_map.bytes;
  const outDv =
    rawBytes instanceof ArrayBuffer
      ? new DataView(rawBytes)
      : new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  assert.equal(outDv.getInt16(252, true), 0);
  // Visits table includes Source File column in sorted numeric order
  assert.equal(res.tables.visits.rows[0][1], "visit1.nii");
  assert.equal(res.tables.visits.rows[2][1], "visit10.nii");
});

test("selectPeakChangeSlice picks the peak lesion axial plane, breaks ties deterministically, and falls back to mid-slice", () => {
  const dims = [16, 16, 155];
  const plane = dims[0] * dims[1];
  const sparse = new Uint8Array(plane * dims[2]);
  // Cerebellar-like lesion in slices 11..40, peaking at z = 25 (far from mid-slice 77)
  drawBox(sparse, dims, 0, 4, 7, 4, 7, 11, 24, 1);
  drawBox(sparse, dims, 0, 2, 11, 2, 11, 25, 25, 2);
  drawBox(sparse, dims, 0, 4, 8, 4, 8, 26, 40, 3);
  assert.equal(selectPeakChangeSlice(sparse, dims), 25);

  // Empty volume falls back to mid-slice
  const empty = new Uint8Array(plane * dims[2]);
  assert.equal(selectPeakChangeSlice(empty, dims), 77);

  // Tie-breaking: closer to mid-slice wins; equidistant tie picks lower index
  const tiedDims = [8, 8, 100];
  const tiedPlane = 64;
  const tied = new Uint8Array(tiedPlane * 100);
  drawBox(tied, tiedDims, 0, 1, 3, 1, 3, 20, 20, 1);
  drawBox(tied, tiedDims, 0, 1, 3, 1, 3, 40, 40, 2);
  assert.equal(selectPeakChangeSlice(tied, tiedDims), 40);

  const equidistant = new Uint8Array(tiedPlane * 100);
  drawBox(equidistant, tiedDims, 0, 1, 3, 1, 3, 40, 40, 1);
  drawBox(equidistant, tiedDims, 0, 1, 3, 1, 3, 60, 60, 2);
  assert.equal(selectPeakChangeSlice(equidistant, tiedDims), 40);

  assert.equal(selectPeakChangeSlice(new Uint8Array(64), [8, 8, 1]), 0);
});

test("normalizeBackgroundToUint8 windows skull-stripped MRI, negative values, outliers, and degenerate inputs cleanly", () => {
  // Skull-stripped MRI: 80% zeros, 20% brain tissue in 100..1000 plus a bright 5000 artifact
  const skullStripped = new Float32Array(1000);
  for (let i = 0; i < 200; i += 1) {
    skullStripped[800 + i] = i === 199 ? 5000 : 100 + (i / 198) * 900;
  }
  const norm = normalizeBackgroundToUint8(skullStripped);
  assert.equal(norm.length, 1000);
  assert.equal(norm[0], 0);
  assert.equal(norm[799], 0);
  assert.ok(norm[850] > 20 && norm[850] < 120, `expected mid-low brain gray, got ${norm[850]}`);
  assert.ok(norm[950] > 140 && norm[950] < 245, `expected bright brain gray, got ${norm[950]}`);
  assert.equal(norm[999], 255);

  // Signed intensities (e.g. CT / z-scored MRI) with NaN and Infinity
  const signed = new Float32Array([-1000, -500, 0, 500, 1000, Number.NaN, Number.POSITIVE_INFINITY]);
  const signedNorm = normalizeBackgroundToUint8(signed);
  assert.equal(signedNorm[0], 0);
  assert.ok(signedNorm[2] > 100 && signedNorm[2] < 155);
  assert.equal(signedNorm[4], 255);
  assert.equal(signedNorm[5], 0);
  assert.equal(signedNorm[6], 0);

  // Constant and binary volumes
  const constant = normalizeBackgroundToUint8(new Float32Array([42, 42, 42, 42]));
  assert.deepEqual([...constant], [0, 0, 0, 0]);
  const binary = normalizeBackgroundToUint8(new Float32Array([0, 0, 0, 100, 100]));
  assert.deepEqual([...binary], [0, 0, 0, 255, 255]);
});

test("analyze populates change_map preview with peak-lesion initial slice and T1c background without altering NIfTI export bytes", async () => {
  const shape = [20, 20, 24];
  const nVol = shape[0] * shape[1] * shape[2];
  const data4d = new Uint8Array(nVol * 2);
  // Lesion confined to inferior slices 2..5 peaking at slice 3; mid-slice 12 is completely empty
  drawBox(data4d, shape, 0, 5, 11, 5, 11, 2, 4, 2);
  drawBox(data4d, shape, nVol, 5, 12, 5, 12, 2, 2, 2);
  drawBox(data4d, shape, nVol, 3, 15, 3, 15, 3, 3, 2);
  drawBox(data4d, shape, nVol, 6, 10, 6, 10, 4, 5, 2);

  // Reference T1c volume: skull-stripped brain intensity gradient inside z=1..22
  const refData = new Int16Array(nVol);
  for (let z = 1; z <= 22; z += 1) {
    for (let y = 2; y <= 17; y += 1) {
      for (let x = 2; x <= 17; x += 1) {
        refData[x + shape[0] * y + shape[0] * shape[1] * z] = 200 + x * 30 + y * 20;
      }
    }
  }

  const f4d = makeNifti1([...shape, 2], data4d, { xyztUnits: 10 });
  const ref = makeNifti1(shape, refData, { datatype: 4, xyztUnits: 2 });

  const withRef = await analyze(
    { masks: [f4d], reference: [ref] },
    { timepoints: "0, 60", timeUnit: "days", targetLabels: "2" }
  );
  const withoutRef = await analyze(
    { masks: [f4d] },
    { timepoints: "0, 60", timeUnit: "days", targetLabels: "2" }
  );

  // Peak lesion slice is z = 3 (not empty mid-slice 12)
  assert.equal(withRef.images.change_map.preview.initial, 3);
  assert.equal(withoutRef.images.change_map.preview.initial, 3);
  assert.equal(withRef.images.change_map.preview.labels, true);
  assert.match(withRef.images.change_map.preview.labelPrefix, /Persistent.*Expanded.*Regressed/);

  // Reference T1c background underlay attached with sensible alpha and skull-stripped contrast
  const bg = withRef.images.change_map.preview.background;
  assert.ok(bg instanceof Uint8Array);
  assert.equal(bg.length, nVol);
  assert.equal(bg[0], 0);
  assert.ok(bg[10 + 20 * 10 + 400 * 3] > 50);
  assert.ok(withRef.images.change_map.preview.overlayAlpha > 0 && withRef.images.change_map.preview.overlayAlpha < 1);
  assert.equal(withoutRef.images.change_map.preview.background, undefined);

  // Exported change_map NIfTI bytes remain byte-for-byte identical with or without reference preview
  const bytesWith = new Uint8Array(withRef.images.change_map.bytes);
  const bytesWithout = new Uint8Array(withoutRef.images.change_map.bytes);
  assert.deepEqual(bytesWith, bytesWithout);
});
