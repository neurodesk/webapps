import assert from "node:assert/strict";
import test from "node:test";
import { firstFrame, robustWindow } from "../src/display-window.js";

test("robustWindow ignores rare high-intensity outlier spikes in unmasked MRI volumes", () => {
  const data = new Float32Array(20000);
  // Half zero background, half brain tissue in [50..1000], plus 40 extreme N4 spikes at 50000.
  for (let i = 10000; i < 19960; i += 1) {
    data[i] = 50 + ((i - 10000) / 9960) * 950;
  }
  for (let i = 19960; i < 20000; i += 1) {
    data[i] = 50000;
  }
  const [calMin, calMax] = robustWindow(data);
  assert.equal(calMin, 0);
  assert.ok(calMax >= 950 && calMax <= 1050, `expected calMax near 980, got ${calMax}`);
});

test("masked N4 window excludes widespread outside-mask bias-extrapolation spikes", () => {
  const voxels = 12000;
  const data = new Float32Array(voxels);
  const mask = new Uint8Array(voxels);
  // 50% zero background, 35% brain [80..1100], 15% outside-mask spikes [3000..45000].
  for (let i = 6000; i < 10200; i += 1) {
    mask[i] = 1;
    data[i] = 80 + ((i - 6000) / 4200) * 1020;
  }
  for (let i = 10200; i < voxels; i += 1) {
    data[i] = 3000 + (i - 10200) * 20;
  }
  const [calMin, calMax] = robustWindow(data, { mask });
  assert.equal(calMin, 0);
  assert.ok(calMax >= 1040 && calMax <= 1110, `expected masked calMax near 1080, got ${calMax}`);
});

test("masked window anchors calMin near Rician noise floor and preserves bias-field bounds when unanchored", () => {
  const voxels = 10000;
  const image = new Float32Array(voxels);
  const bias = new Float32Array(voxels);
  const mask = new Uint8Array(voxels);
  for (let i = 0; i < 5000; i += 1) {
    image[i] = 5 + (i % 15);
    bias[i] = i < 500 ? 0.05 : 6.0;
  }
  for (let i = 5000; i < 9500; i += 1) {
    mask[i] = 1;
    const t = (i - 5000) / 4500;
    image[i] = 100 + t * 900;
    bias[i] = 0.75 + t * 0.5;
  }
  for (let i = 9500; i < voxels; i += 1) {
    image[i] = 40000;
    bias[i] = 18.0;
  }
  const [imgMin, imgMax] = robustWindow(image, { mask });
  assert.ok(imgMin >= 5 && imgMin <= 25, `expected Rician floor calMin, got ${imgMin}`);
  assert.ok(imgMax >= 950 && imgMax <= 1010, `expected masked brain calMax, got ${imgMax}`);

  const [biasMin, biasMax] = robustWindow(bias, { mask, anchorBackground: false });
  assert.ok(biasMin >= 0.74 && biasMin <= 0.80, `expected in-mask bias min, got ${biasMin}`);
  assert.ok(biasMax >= 1.20 && biasMax <= 1.26, `expected in-mask bias max, got ${biasMax}`);
});

test("thin-slab 4D DWI windows from frame 0 b0 without interference from dim diffusion frames", () => {
  const dims = [67, 92, 10];
  const voxels = dims[0] * dims[1] * dims[2];
  const frames = 4;
  const dwi = new Float32Array(voxels * frames);
  const mask = new Uint8Array(voxels);
  for (let i = 0; i < voxels; i += 1) {
    if (i % 2 === 0) {
      mask[i] = 1;
      dwi[i] = 200 + (i % 800);
      for (let f = 1; f < frames; f += 1) dwi[f * voxels + i] = 40 + (i % 80);
    } else if (i % 97 === 0) {
      dwi[i] = 35000;
    }
  }
  const frame0 = firstFrame(dwi, dims);
  assert.equal(frame0.length, voxels);
  const [calMin, calMax] = robustWindow(frame0, { mask });
  assert.equal(calMin, 0);
  assert.ok(calMax >= 950 && calMax <= 1005, `expected b0 calMax near 984, got ${calMax}`);
});

test("flattened uniform tissue in zero background and degenerate inputs behave safely", () => {
  const flatBlock = new Float32Array(1000);
  const mask = new Uint8Array(1000);
  for (let i = 300; i < 600; i += 1) {
    mask[i] = 1;
    flatBlock[i] = 100;
  }
  assert.deepEqual(robustWindow(flatBlock, { mask }), [0, 100]);

  const negative = Float32Array.from({ length: 200 }, (_, i) => -200 + i);
  const [negMin, negMax] = robustWindow(negative);
  assert.ok(negMin > -200 && negMin < -190);
  assert.ok(negMax > -10 && negMax < 0);

  assert.equal(robustWindow(new Float32Array(0)), null);
  assert.equal(robustWindow(new Float32Array([42, 42, 42, 42])), null);
  assert.equal(robustWindow(new Float32Array([NaN, Infinity, -Infinity])), null);
  assert.throws(() => robustWindow(flatBlock, { lowPct: 0.9, highPct: 0.1 }), RangeError);
});
