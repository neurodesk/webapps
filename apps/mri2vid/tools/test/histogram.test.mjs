// Windowing histogram bin heights.
//
// The failure this guards against is a histogram that renders as a solid block:
// a medical image is mostly air, so one background bin holds far more voxels than
// any tissue bin. Normalizing to that bin, or compressing counts with log, lifts
// every small bin toward full height and hides the tissue detail the window
// handles are meant to be placed against.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { histogramBins } from '@neurodesk/mri2vid/pipeline.js';

const MAX = 4095;
const NB = 128;

// A volume shaped like a real scan: a dominant air spike at zero, a bright
// tissue peak, a smaller one, and a low baseline in between. AIR_BIN is roughly
// 25x the tall tissue peak, which is the ratio that broke the old scaling.
const AIR_BIN = 0, PEAK_A = 50, PEAK_B = 90, BASELINE = 50;

function scanLike() {
  const counts = new Array(NB).fill(BASELINE);
  for (let b = 0; b < NB; b++) {
    counts[b] += Math.round(8000 * Math.exp(-(((b - PEAK_A) / 6) ** 2)));
    counts[b] += Math.round(2000 * Math.exp(-(((b - PEAK_B) / 6) ** 2)));
  }
  counts[AIR_BIN] += 200000;

  const total = counts.reduce((a, b) => a + b, 0);
  const data = new Float32Array(total);
  let p = 0;
  for (let b = 0; b < NB; b++) {
    const v = (MAX * (b + 0.5)) / NB; // bin centre, so it lands back in bin b
    for (let i = 0; i < counts[b]; i++) data[p++] = v;
  }
  return { data, channels: 1, dims: [total, 1, 1] };
}

function heights(h) {
  return Array.from(h.bins, (b) => Math.min(1, b / h.peak));
}

// The regression this file exists for. With the old log1p-over-max scaling these
// three came out at 0.74, 0.62 and 0.32: a bin with a quarter of the counts drew
// at 85% of its neighbour's height and the baseline sat a third of the way up,
// which is what made the histogram look like a solid block.
test('a smaller tissue peak draws clearly shorter than a larger one', () => {
  const h = histogramBins(scanLike(), { min: 0, max: MAX, nBins: NB, maxSamples: 1e9 });
  const bars = heights(h);
  const ratio = bars[PEAK_B] / bars[PEAK_A];
  assert.ok(bars[PEAK_A] > 0.8, `tall peak only reaches ${bars[PEAK_A].toFixed(2)}`);
  assert.ok(ratio < 0.7, `peak B/A height ratio ${ratio.toFixed(2)} is too flat to read`);
});

test('the baseline stays near the floor', () => {
  const h = histogramBins(scanLike(), { min: 0, max: MAX, nBins: NB, maxSamples: 1e9 });
  const bars = heights(h);
  // Bin 20 is baseline only: far from both peaks and from the air spike.
  assert.ok(bars[20] < 0.2, `baseline bar drew at ${bars[20].toFixed(2)}`);
});

test('the air spike clips instead of setting the scale', () => {
  const h = histogramBins(scanLike(), { min: 0, max: MAX, nBins: NB, maxSamples: 1e9 });
  assert.ok(h.bins[AIR_BIN] > h.peak, 'air bin should exceed the peak and clip');
  const over = Array.from(h.bins).filter((b) => b > h.peak).length;
  assert.ok(over <= 4, `${over} bins exceed the percentile peak`);
  assert.ok(h.peak > 0, 'peak must be positive');
});

test('a rare label stays distinguishable when most bins are empty', () => {
  // Only three bins are occupied. Their counts are 100, 16 and 1,
  // so the 99th percentile of the occupied heights is the middle one.
  const data = new Float32Array(117);
  data.fill(1, 100, 116);
  data[116] = 2;
  const h = histogramBins({ data, channels: 1, dims: [117, 1, 1] }, { min: 0, max: 2, nBins: NB });
  assert.equal(h.peak, 4);
  assert.deepEqual(heights(h).filter((height) => height > 0), [1, 1, 0.25]);
});

test('a constant volume retains all samples in one bin on a usable display range', () => {
  for (const value of [0, 7]) {
    const data = new Float32Array(16).fill(value);
    const h = histogramBins({ data, channels: 1, dims: [16, 1, 1] }, { min: value, max: value, nBins: 4 });
    assert.deepEqual([h.min, h.max], [value, value + 1]);
    assert.deepEqual(Array.from(h.bins), [4, 0, 0, 0]);
    assert.equal(h.peak, 4);
  }
});

test('every sample lands in a bin', () => {
  const data = new Float32Array([0, 25, 50, 75, 100]);
  const h = histogramBins({ data, channels: 1, dims: [5, 1, 1] }, { min: 0, max: 100, nBins: 4 });
  // Heights are sqrt of counts, so squaring recovers them.
  const counts = Array.from(h.bins, (b) => Math.round(b * b));
  assert.equal(counts.reduce((a, b) => a + b, 0), 5);
  // The top value clamps into the last bin rather than falling off the end.
  assert.ok(counts[counts.length - 1] >= 1);
});

test('subsampling keeps the distribution shape', () => {
  // maxSamples forces a stride; the histogram must still be built.
  const vol = scanLike({ air: 50000, tissue: 50000 });
  const full = histogramBins(vol, { min: 0, max: 4095, maxSamples: 1e9 });
  const sub = histogramBins(vol, { min: 0, max: 4095, maxSamples: 1000 });
  const a = heights(full);
  const b = heights(sub);
  let maxDiff = 0;
  for (let i = 0; i < a.length; i++) maxDiff = Math.max(maxDiff, Math.abs(a[i] - b[i]));
  assert.ok(maxDiff < 0.25, `subsampled shape drifted by ${maxDiff}`);
});
