import assert from "node:assert/strict";
import test from "node:test";
import { bestNonEmptySlice, robustDisplayWindow } from "../src/slice-stats.js";
import { imageResult } from "../src/volume.js";

test("robustDisplayWindow clips extreme outliers, handles sparse signal, and anchors zeros selectively", () => {
  // MTsat-like volume: 80% zeros, 19.8% tissue in [0.5, 5.0], 0.2% extreme 1e5 outliers
  const mtsat = new Float32Array(10000);
  for (let i = 0; i < 1980; i++) mtsat[i] = 0.5 + (i / 1979) * 4.5;
  for (let i = 1980; i < 1995; i++) mtsat[i] = 1e5;
  const mtWin = robustDisplayWindow(mtsat);
  assert.equal(mtWin.min, 0);
  assert.ok(mtWin.max > 4.5 && mtWin.max <= 5.1, `expected outlier-clipped max near 5, got ${mtWin.max}`);

  // Sparse foreground (99.5% zeros + 0.5% signal in [10, 100]) must not collapse to [0, 0]
  const sparse = new Float32Array(20000);
  for (let i = 0; i < 100; i++) sparse[i * 197] = 10 + (i / 99) * 90;
  const sparseWin = robustDisplayWindow(sparse);
  assert.equal(sparseWin.min, 0);
  assert.ok(sparseWin.max >= 95 && sparseWin.max <= 100);

  // Narrow high-offset band [5000..5200] with zero background must keep full contrast (do not anchor to 0)
  const narrow = new Float32Array(5000);
  for (let i = 0; i < 1000; i++) narrow[i] = 5000 + (i / 999) * 200;
  const narrowWin = robustDisplayWindow(narrow);
  assert.ok(narrowWin.min >= 5000 && narrowWin.min <= 5010);
  assert.ok(narrowWin.max >= 5190 && narrowWin.max <= 5200);

  // Negative physiological map with zero background anchors hi to 0; narrow negative band does not
  const neg = new Float32Array(2000);
  for (let i = 0; i < 500; i++) neg[i] = -100 + (i / 499) * 90;
  const negWin = robustDisplayWindow(neg);
  assert.equal(negWin.max, 0);
  assert.ok(negWin.min <= -95);

  const narrowNeg = new Float32Array(2000);
  for (let i = 0; i < 500; i++) narrowNeg[i] = -5200 + (i / 499) * 200;
  const narrowNegWin = robustDisplayWindow(narrowNeg);
  assert.ok(narrowNegWin.max <= -5000);

  // Binary float [0, 1] and constant non-zero volumes
  assert.deepEqual(robustDisplayWindow(new Float32Array([0, 0, 1, 1, 1])), { min: 0, max: 1 });
  assert.deepEqual(robustDisplayWindow(new Float32Array([5, 5, 5])), { min: 5, max: 6 });
});

test("bestNonEmptySlice prefers mid-volume anatomy over wider neck/noisy edge slices while finding localized lesions", () => {
  // 1. mt-mri style: neck slice z = 3 has 1.6x as many bright voxels as mid-brain slices z = 14..26
  const dims = [16, 16, 40];
  const plane = 256;
  const brain = new Float32Array(plane * 40);
  for (let i = 0; i < 160; i++) brain[3 * plane + i] = 500;
  for (let z = 14; z <= 26; z++) {
    for (let i = 0; i < 100; i++) brain[z * plane + i] = 500;
  }
  const brainSlice = bestNonEmptySlice(dims, brain);
  assert.ok(brainSlice >= 16 && brainSlice <= 24, `expected mid-brain slice near 20, got ${brainSlice}`);

  // 2. microct-bone style: uniform central slab + low-level noise across full edge slice z = 38
  const bone = new Float32Array(plane * 40);
  for (let i = 0; i < plane; i++) bone[38 * plane + i] = 5; // faint edge noise
  for (let z = 4; z <= 35; z++) {
    for (let i = 0; i < 120; i++) bone[z * plane + i] = 1000;
  }
  const boneSlice = bestNonEmptySlice(dims, bone);
  assert.ok(boneSlice >= 18 && boneSlice <= 22, `expected mid-slab slice near 20, got ${boneSlice}`);

  // 3. Signed B0-style map with dominant zero background and symmetric negative/positive anatomy
  const b0 = new Float32Array(plane * 30);
  for (let z = 10; z <= 20; z++) {
    for (let i = 0; i < 40; i++) b0[z * plane + i] = -120;
    for (let i = 40; i < 80; i++) b0[z * plane + i] = 120;
  }
  const b0Slice = bestNonEmptySlice([16, 16, 30], b0);
  assert.equal(b0Slice, 15);

  // 4. tumor-kinetics style sparse localized label mask only in slices 5..15 peaking at slice 10
  const tumor = new Uint8Array(plane * 60);
  for (let z = 5; z <= 15; z++) {
    const count = 40 - Math.abs(z - 10) * 6;
    for (let i = 0; i < count; i++) tumor[z * plane + i] = 1;
  }
  assert.equal(bestNonEmptySlice([16, 16, 60], tumor, { labels: true }), 10);

  // 5. 2D volumes with 2-element dims return slice 0 instead of NaN
  assert.equal(bestNonEmptySlice([16, 16], new Float32Array(256).fill(10)), 0);
});

test("imageResult computes robust scalar display bounds and non-empty initial slice for sparse label maps", () => {
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const dims = [8, 8, 20];
  const plane = 64;
  const scalar = new Float32Array(plane * 20);
  for (let z = 6; z <= 14; z++) {
    for (let i = 0; i < 40; i++) scalar[z * plane + i] = 1 + (i / 39) * 3;
  }
  scalar[0] = 1e5; // extreme single-voxel outlier

  const scalarRes = imageResult("MTsat (p.u.)", { dims, affine }, scalar, false);
  assert.equal(scalarRes.preview.displayMin, 0);
  assert.ok(scalarRes.preview.displayMax > 3.5 && scalarRes.preview.displayMax < 5);
  assert.ok(scalarRes.preview.initial >= 8 && scalarRes.preview.initial <= 12);

  const sparseMask = new Uint8Array(plane * 20);
  for (let i = 0; i < 12; i++) sparseMask[3 * plane + i] = 2;
  const labelRes = imageResult("Change map", { dims, affine }, sparseMask, true);
  assert.equal(labelRes.preview.initial, 3);
  assert.equal(labelRes.preview.displayMin, undefined);
  assert.equal(labelRes.preview.displayMax, undefined);
});
