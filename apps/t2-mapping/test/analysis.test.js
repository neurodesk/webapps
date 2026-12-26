import { test } from "node:test";
import assert from "node:assert/strict";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { analyze, fitEchoes } from "../src/analyze.js";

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
