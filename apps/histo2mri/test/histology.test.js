// The histology preview is a Gaussian-weighted downsample, streamed in bands: sigma is
// histo2mri's anti-alias sigma in pixels, the result does not depend on the band size, it equals
// the direct separable 2D filter, and it suppresses the aliasing a point sample shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { PREVIEW_SIDE, createGaussianDownsampler, gaussianTaps, previewFromSums, readHistology, readTiffPart } from "../src/histology.js";

// The preview before this change: the nearest input pixel to each output pixel's centre.
function pointSample(data, width, height, tw, th, channels = 3) {
  const out = new Float32Array(tw * th * channels);
  for (let y = 0; y < th; y++) {
    const sy = Math.min(height - 1, Math.floor(((y + 0.5) * height) / th));
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(width - 1, Math.floor(((x + 0.5) * width) / tw));
      for (let c = 0; c < channels; c++) out[(y * tw + x) * channels + c] = data[(sy * width + sx) * channels + c];
    }
  }
  return out;
}

function downsample(data, width, height, tw, th, bandRows = height, channels = 3) {
  const sampler = createGaussianDownsampler(width, height, tw, th, channels);
  for (let y0 = 0; y0 < height; y0 += bandRows) {
    const y1 = Math.min(height, y0 + bandRows);
    sampler.add(data.subarray(y0 * width * channels, y1 * width * channels), y0, y1 - y0);
  }
  return sampler.result();
}

const stats = (values) => {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return { mean, sd: Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length) };
};

// A one-pixel checkerboard: the finest detail a slide can hold, mean 127.5.
function checker(width, height) {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.fill((x + y) % 2 ? 255 : 0, 3 * (y * width + x), 3 * (y * width + x) + 3);
  return data;
}

test("taps: sigma is (scale - 1) / 2 input pixels, cut at 3 sigma, and each window sums to 1", () => {
  const taps = gaussianTaps(14994, 1024);
  const scale = 14994 / 1024;
  assert.ok(Math.abs(taps.sigma - (scale - 1) / 2) < 1e-12);
  assert.equal(taps.radius, Math.ceil(3 * taps.sigma));
  for (let k = 0; k < 1024; k++) {
    let sum = 0;
    for (let j = 0; j < taps.count[k]; j++) sum += taps.weights[taps.offset[k] + j];
    assert.ok(Math.abs(sum - 1) < 1e-5, `window ${k} sums to ${sum}`);
    assert.ok(taps.count[k] <= 2 * taps.radius + 1);
  }
  // At scale 1 (no downsampling) each output pixel is its own input pixel.
  const same = gaussianTaps(40, 40);
  assert.equal(same.sigma, 0);
  assert.deepEqual([...same.start], Array.from({ length: 40 }, (_, i) => i));
  assert.ok(same.weights.every((w) => w === 1));
});

test("a uniform image stays uniform, edges included", () => {
  const data = new Uint8Array(97 * 61 * 3).fill(200);
  for (const value of downsample(data, 97, 61, 13, 8)) assert.ok(Math.abs(value - 200) < 1e-3);
});

test("streamed in bands of any size it equals the direct separable 2D Gaussian", () => {
  const [width, height, tw, th] = [83, 59, 11, 8];
  let seed = 7;
  const data = Uint8Array.from({ length: width * height * 3 }, () => (seed = (seed * 1103515245 + 12345) % 2147483648) % 256);
  const xs = gaussianTaps(width, tw);
  const ys = gaussianTaps(height, th);
  const direct = new Float32Array(tw * th * 3);
  for (let k = 0; k < th; k++) for (let l = 0; l < tw; l++) for (let c = 0; c < 3; c++) {
    let acc = 0;
    for (let a = 0; a < ys.count[k]; a++) for (let b = 0; b < xs.count[l]; b++) {
      acc += ys.weights[ys.offset[k] + a] * xs.weights[xs.offset[l] + b] * data[((ys.start[k] + a) * width + xs.start[l] + b) * 3 + c];
    }
    direct[(k * tw + l) * 3 + c] = acc;
  }
  for (const bandRows of [1, 3, 7, 16, height]) {
    const streamed = downsample(data, width, height, tw, th, bandRows);
    for (let i = 0; i < direct.length; i++) assert.ok(Math.abs(streamed[i] - direct[i]) < 1e-3, `band ${bandRows}, value ${i}`);
  }
});

test("a one-pixel checkerboard comes out flat grey; the point sample aliases it into black and white", () => {
  const [width, height, tw, th] = [300, 220, 20, 15];
  const data = checker(width, height);
  const gaussian = stats(Array.from(downsample(data, width, height, tw, th, 32)));
  const point = stats(Array.from(pointSample(data, width, height, tw, th)));
  assert.ok(Math.abs(gaussian.mean - 127.5) < 2, `Gaussian mean ${gaussian.mean}`);
  assert.ok(gaussian.sd < 2, `Gaussian sd ${gaussian.sd}`);
  assert.ok(point.sd > 100, `point-sample sd ${point.sd}`);
});

test("stripes near the preview's sampling rate do not alias into false coarse bands", () => {
  // Period 2.1 input pixels at a scale of 15: a point sample beats it into broad stripes.
  const [width, height, tw, th] = [600, 60, 40, 4];
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.fill(Math.sin((2 * Math.PI * x) / 2.1) > 0 ? 255 : 0, 3 * (y * width + x), 3 * (y * width + x) + 3);
  const gaussian = stats(Array.from(downsample(data, width, height, tw, th)));
  const point = stats(Array.from(pointSample(data, width, height, tw, th)));
  assert.ok(gaussian.sd < 10, `Gaussian sd ${gaussian.sd}`);
  assert.ok(point.sd > 60, `point-sample sd ${point.sd}`);
});

test("readHistology on an RGB TIFF returns the Gaussian preview at PREVIEW_SIDE and leaves the file alone", async () => {
  const [width, height] = [2048, 1536];
  const pixels = checker(width, height);
  const bytes = new Uint8Array(writeTiffStack({ width, height, data: pixels, rgb: true }));
  const copy = bytes.slice();
  const file = new File([bytes], "slide.tif", { type: "image/tiff" });
  const progress = [];
  const info = await readHistology(file, { onProgress: (fraction) => progress.push(fraction) });
  assert.equal(info.width, width);
  assert.equal(info.height, height);
  assert.deepEqual([info.preview.width, info.preview.height], [PREVIEW_SIDE, 768]);
  const grey = [];
  for (let i = 0; i < info.preview.data.length; i += 4) grey.push(info.preview.data[i]);
  const { mean, sd } = stats(grey);
  assert.ok(Math.abs(mean - 127.5) < 2 && sd < 2, `preview mean ${mean}, sd ${sd}`);
  assert.equal(progress.at(-1), 1);
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), copy);
});

test("row stripes read apart (one worker each) add up to the whole preview", async () => {
  const [width, height] = [1500, 1300];
  let seed = 11;
  const pixels = Uint8Array.from({ length: width * height * 3 }, () => (seed = (seed * 1103515245 + 12345) % 2147483648) % 256);
  const file = new File([new Uint8Array(writeTiffStack({ width, height, data: pixels, rgb: true }))], "slide.tif");
  const whole = await readHistology(file);
  for (const parts of [2, 3, 4]) {
    const shares = await Promise.all(Array.from({ length: parts }, (_, part) => readTiffPart(file, { part, parts })));
    const sums = new Float32Array(shares[0].sums.length);
    for (const share of shares) for (let i = 0; i < sums.length; i++) sums[i] += share.sums[i];
    const { previewWidth, previewHeight } = shares[0];
    assert.deepEqual([previewWidth, previewHeight], [whole.preview.width, whole.preview.height]);
    const data = previewFromSums(sums, previewWidth, previewHeight);
    let worst = 0;
    for (let i = 0; i < data.length; i++) worst = Math.max(worst, Math.abs(data[i] - whole.preview.data[i]));
    assert.ok(worst <= 1, `${parts} stripes differ by up to ${worst}`);
  }
});
