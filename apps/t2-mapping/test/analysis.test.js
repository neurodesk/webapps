import { test } from "node:test";
import assert from "node:assert/strict";
import { fitEchoes } from "../src/analyze.js";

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

test("exclude voxels with NaN echo signals without poisoning fitted voxels", () => {
  const grid = { frames: 3, data: [4, Number.NaN, 2, Number.NaN, 1, Number.NaN] };
  const maps = fitEchoes(grid, [10, 20, 30], 0);
  assert.deepEqual([...maps.valid], [1, 0]);
  assert.ok(Math.abs(maps.t2[0] - 10 / Math.log(2)) < 1e-5);
  assert.equal(maps.t2[1], 0);
});
