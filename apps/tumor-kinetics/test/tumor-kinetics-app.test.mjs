import test from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.js";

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

  const fUnitless = makeNifti1([...shape, 2], new Uint8Array(nVol * 2), { xyztUnits: 0 });
  await assert.rejects(
    () => analyze({ masks: [fUnitless] }, { timepoints: "0, 10" }),
    /spatial units/
  );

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
