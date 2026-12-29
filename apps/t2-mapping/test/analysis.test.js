import { test } from "node:test";
import assert from "node:assert/strict";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { analyze, fitEchoes } from "../src/analyze.js";

function make4dNifti(frames) {
  const nt = frames.length;
  const nx = frames[0].length;
  const ny = 1;
  const nz = 1;
  const total = nx * ny * nz * nt;
  const buf = new ArrayBuffer(352 + total * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 4, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, nt, true);
  dv.setInt16(70, 16, true);
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 1, true);
  dv.setFloat32(84, 1, true);
  dv.setFloat32(88, 1, true);
  dv.setFloat32(92, 1, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setUint8(123, 2);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, 1, true);
  dv.setFloat32(300, 1, true);
  dv.setFloat32(320, 1, true);
  const magic = "n+1\0";
  for (let i = 0; i < 4; i++) dv.setUint8(344 + i, magic.charCodeAt(i));
  for (let k = 0; k < nt; k++) {
    for (let i = 0; i < nx; i++) {
      dv.setFloat32(352 + (k * nx + i) * 4, frames[k][i], true);
    }
  }
  return [new File([buf], "echoes.nii")];
}

test("T2 Mapping · Fit T2", async () => {
  const grid = { frames: 3, data: [4, 1, 2, 1, 1, 1] };
  const maps = fitEchoes(grid, [10, 20, 30], 0);
  assert.deepEqual([...maps.valid], [1, 0]);
  assert.ok(Math.abs(maps.t2[0] - 10 / Math.log(2)) < 1e-5);
  assert.equal(maps.s0[0], 8);
  assert.throws(() => fitEchoes(grid, [30, 20, 10], 0));
});

test("exclude noisy near-flat decays without changing well-fitted voxels", () => {
  const grid = { frames: 3, data: [4, 100, 2, 115, 1, 99] };
  assert.deepEqual([...fitEchoes(grid, [10, 20, 30], 0).valid], [1, 1]);
  const maps = fitEchoes(grid, [10, 20, 30], 0, 0.9);
  assert.deepEqual([...maps.valid], [1, 0]);
  assert.equal(maps.t2[1], 0);
  assert.equal(maps.s0[1], 0);
});

test("exclude voxels with NaN echo signals without poisoning fitted voxels", async () => {
  const grid = { frames: 3, data: [4, Number.NaN, 2, Number.NaN, 1, Number.NaN] };
  const maps = fitEchoes(grid, [10, 20, 30], 0);
  assert.deepEqual([...maps.valid], [1, 0]);
  assert.ok(Math.abs(maps.t2[0] - 10 / Math.log(2)) < 1e-5);
  assert.equal(maps.t2[1], 0);

  // Full analyze() on a 4D NIfTI counts excluded NaN voxels (2), not echo samples (6).
  const affine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  const base3d = writeNiftiVolume({ data: new Float32Array(4), dims: [2, 2, 1], affine });
  const buf4d = new ArrayBuffer(352 + 4 * 3 * 4);
  new Uint8Array(buf4d).set(new Uint8Array(base3d, 0, 352));
  const dv = new DataView(buf4d);
  dv.setInt16(40, 4, true);
  dv.setInt16(48, 3, true);
  const echoes = [4, 4, Number.NaN, Number.NaN, 2, 2, Number.NaN, Number.NaN, 1, 1, Number.NaN, Number.NaN];
  echoes.forEach((v, i) => dv.setFloat32(352 + i * 4, v, true));
  const out = await analyze({ echoes: [new File([buf4d], "t2_nan.nii")] }, { times: "10,20,30", floor: 0, minR2: 0 });
  assert.deepEqual([...out.images.valid.preview.data], [1, 1, 0, 0]);
  assert.match(out.note, /Excluded 2 NaN voxels\./);
});

test("excludes unbounded T2 fits above 10x last echo, reports median/IQR, and warns on echo times in seconds", async () => {
  const tes = [10, 20, 30, 40];
  // Voxel 0: T2 = 60 ms; Voxel 1: T2 = 80 ms; Voxel 2: near-flat decay (T2 > 100,000 ms)
  const frames = tes.map((te) => [
    1000 * Math.exp(-te / 60),
    1000 * Math.exp(-te / 80),
    1000 * Math.exp(-te / 100000),
  ]);
  const file = make4dNifti(frames);
  const res = await analyze({ echoes: file }, { times: tes.join(","), floor: 0, minR2: 0 });
  const cols = res.tables.metrics.columns;
  const row = res.tables.metrics.rows[0];
  const byCol = Object.fromEntries(cols.map((c, idx) => [c, row[idx]]));
  assert.equal(byCol.valid_voxels, 2);
  assert.equal(byCol.sd_definition, "population");
  assert.ok(Math.abs(byCol.sd_ms - 10) < 1e-4);
  assert.ok(byCol.mean_ms > 65 && byCol.mean_ms < 75, `expected ~70 ms mean without outlier, got ${byCol.mean_ms}`);
  assert.ok(byCol.median_ms > 65 && byCol.median_ms < 75, `expected median_ms ~70, got ${byCol.median_ms}`);
  assert.ok(Number.isFinite(byCol.iqr_ms));
  assert.ok(res.details.warnings.some((w) => /unbounded/i.test(w)));

  // Echo times entered in seconds (< 1 ms max TE) emit a clear unit warning
  const secRes = await analyze(
    { echoes: file },
    { times: tes.map((t) => (t / 1000).toFixed(4)).join(","), floor: 0, minR2: 0 }
  );
  assert.ok(secRes.details.warnings.some((w) => /milliseconds.*seconds/i.test(w)));

  // Empty echo times are refused clearly
  await assert.rejects(() => analyze({ echoes: file }, { times: "", floor: 0, minR2: 0 }), /echo time/i);
});
