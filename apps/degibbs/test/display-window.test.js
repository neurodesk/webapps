import assert from "node:assert/strict";
import test from "node:test";
import { computeDisplayWindow, volumeFrameSlice } from "../src/display-window.js";

test("unringed float32 DWI with Gibbs undershoots and bright outliers keeps comparable contrast", () => {
  const total = 15000;
  const volume = new Float32Array(total);
  // Small negative Gibbs undershoots (< 1%), Rician air + brain intensities in [5..605],
  // and sparse high-intensity outlier spikes up to 1551.
  for (let i = 0; i < 90; i += 1) {
    volume[i] = -6 + (i % 5);
  }
  for (let i = 90; i < 14850; i += 1) {
    volume[i] = 5 + ((i - 90) / 14760) * 600;
  }
  for (let i = 14850; i < total; i += 1) {
    volume[i] = 1551;
  }
  const [calMin, calMax] = computeDisplayWindow(volume);
  assert.ok(calMin >= 5 && calMin <= 25, `expected low Rician floor near 11..17, got ${calMin}`);
  assert.ok(calMax >= 580 && calMax <= 620, `expected robust calMax near 596 instead of 1551, got ${calMax}`);
});

test("4D slab DWI computes display bounds strictly from volume 0 and handles reservoir sampling", () => {
  const dims = [120, 120, 8];
  const frameVoxels = dims[0] * dims[1] * dims[2];
  const dwi = new Float32Array(frameVoxels * 3);
  // Frame 0 (b0): 115,200 voxels (> 65,536 reservoir cap) in [10..600] + 0.3% spikes at 4000.
  for (let i = 0; i < frameVoxels; i += 1) {
    dwi[i] = i % 350 === 0 ? 4000 : 10 + (i % 590);
    // High-b volumes are much dimmer and must not pull down frame 0 contrast.
    dwi[frameVoxels + i] = 5 + (i % 60);
    dwi[2 * frameVoxels + i] = 5 + (i % 50);
  }
  const slice0 = volumeFrameSlice(dwi, dims);
  assert.equal(slice0.length, frameVoxels);
  const first = computeDisplayWindow(slice0);
  const second = computeDisplayWindow(slice0);
  assert.deepEqual(first, second);
  assert.ok(first[0] >= 10 && first[0] <= 30, `expected deterministic calMin near 22, got ${first[0]}`);
  assert.ok(first[1] >= 575 && first[1] <= 610, `expected deterministic calMax near 590, got ${first[1]}`);
});

test("sharp-edge zero-background phantom and degenerate volumes stay well-behaved", () => {
  const phantom = new Float32Array(32 * 24 * 3);
  for (let i = 0; i < 400; i += 1) {
    phantom[i] = 100;
  }
  assert.deepEqual(computeDisplayWindow(phantom), [0, 100]);

  const signedOnly = Float32Array.from({ length: 100 }, (_, i) => -50 - i);
  const [sMin, sMax] = computeDisplayWindow(signedOnly);
  assert.ok(sMin > -150 && sMin < -140);
  assert.ok(sMax > -60 && sMax <= -50);

  assert.equal(computeDisplayWindow(new Float32Array(0)), null);
  assert.equal(computeDisplayWindow(new Float32Array([7, 7, 7, 7])), null);
  assert.equal(computeDisplayWindow(new Float32Array([NaN, Infinity])), null);
  assert.throws(() => computeDisplayWindow(phantom, { lowPct: 0.5, highPct: 0.5 }), RangeError);
});
