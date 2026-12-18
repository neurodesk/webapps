// The cleaning preview against cleanslide's stages: OpenCV reference values for the filters
// (computed once with cv2 4.10 on the inputs built here), and a synthetic slide for the whole
// pipeline: fixed and auto thresholds, the masked RGB and inverted grey, the crop, the component
// filters, and an input that is never written to.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLEAN_DEFAULTS,
  clahe,
  cleanPreview,
  estimateBackgroundThreshold,
  gaussianBlur,
  openSquare,
  otsuLevel,
  rgbaToGray,
  umToPx,
} from "../src/clean-preview.js";

const W = 13;
const H = 11;
const SRC = Uint8Array.from({ length: W * H }, (_, i) => {
  const x = i % W;
  const y = Math.floor(i / W);
  return (x * 37 + y * 91 + ((x * y) % 7) * 13) % 256;
});
// cv2.GaussianBlur(SRC, (5, 5), 0) and (9, 9).
const BLUR5 = [99,111,131,135,127,130,130,117,118,134,138,125,116,117,124,135,135,128,131,134,128,129,138,138,126,119,137,139,139,135,133,135,135,135,140,142,138,134,133,132,135,134,129,133,135,127,125,135,137,132,137,142,125,126,123,119,127,135,128,123,128,126,122,131,140,121,123,123,127,138,142,132,124,125,126,130,143,152,121,127,140,149,149,137,119,115,128,143,152,156,157,121,128,145,153,142,120,104,109,127,148,156,150,144,115,119,133,145,136,112,100,106,119,136,148,144,137,118,119,128,138,131,109,100,109,120,131,141,139,133,123,124,129,135,127,107,101,113,125,132,138,134,128];
const BLUR9 = [125,126,130,131,131,131,130,130,131,133,132,130,129,126,128,130,131,132,132,131,131,132,133,133,131,130,130,130,132,132,132,132,132,132,133,134,134,133,133,130,130,131,131,132,132,131,131,132,133,134,135,135,128,128,130,131,132,132,130,129,130,132,134,137,138,127,128,131,133,134,132,128,127,129,133,137,141,143,127,129,133,135,134,130,125,124,128,135,141,145,146,126,129,133,136,133,125,120,120,126,135,142,146,146,125,127,131,133,129,121,115,117,124,133,140,142,143,124,125,129,130,126,118,113,115,122,131,137,139,139,124,126,129,130,125,116,112,115,122,130,136,138,138];
// cv2.createCLAHE(clipLimit=1.0, tileGridSize=(2, 3)).apply(SRC).
const CLAHE23 = [18,46,64,109,146,191,228,18,46,71,117,155,200,91,137,200,246,35,73,131,100,143,215,246,36,82,182,255,55,118,81,153,213,191,255,55,126,91,164,27,100,173,162,237,221,37,26,104,178,166,237,228,104,210,204,36,31,121,112,109,214,210,32,27,122,221,60,75,82,173,186,198,220,60,75,84,175,189,55,155,182,219,236,253,15,50,149,182,210,237,255,139,168,221,246,26,72,101,144,163,216,246,18,73,228,18,82,123,168,218,12,230,17,82,119,160,218,71,139,189,253,220,30,95,72,134,189,253,221,25,164,237,64,46,125,105,176,160,237,57,46,118,100];
// cv2.morphologyEx(MASK, MORPH_OPEN, np.ones((n, n))) as 0/1 strings.
const MASK = Uint8Array.from({ length: W * H }, (_, i) => {
  const x = i % W;
  const y = Math.floor(i / W);
  return (x - 6) ** 2 + (y - 5) ** 2 < 20 || (x > 9 && y < 3) || (x === 1 && y === 8) ? 255 : 0;
});
const OPEN3 = "00000000001110000011100111000111111111100011111110000011111111100001111111110000111111111000001111111000000111111100000000111000000000000000000";
const OPEN4 = "00000000000110000000000011000000000001100001111111110000111111100000011111110000001111111000000111111100000011111110000001111111000000000000000";

const maxDiff = (a, b) => Math.max(...Array.from(a, (value, i) => Math.abs(value - b[i])));
const bits = (mask) => Array.from(mask, (value) => (value ? "1" : "0")).join("");

test("filters match OpenCV: grey, Gaussian blur, Otsu, square opening and CLAHE", () => {
  assert.deepEqual(Array.from(rgbaToGray(Uint8ClampedArray.of(10, 200, 30, 255, 255, 255, 255, 255, 0, 0, 0, 255, 123, 45, 67, 255))), [124, 255, 0, 71]);
  assert.deepEqual(Array.from(gaussianBlur(SRC, W, H, 5)), BLUR5);
  assert.ok(maxDiff(gaussianBlur(SRC, W, H, 9), BLUR9) <= 1, "OpenCV's fixed-point rounding");
  assert.equal(otsuLevel(SRC), 128);
  assert.equal(bits(openSquare(MASK, W, H, 3)), OPEN3);
  assert.equal(bits(openSquare(MASK, W, H, 4)), OPEN4, "an even kernel keeps OpenCV's anchor");
  assert.ok(maxDiff(clahe(SRC, W, H, 2, 3, 1), CLAHE23) <= 1);
  assert.equal(umToPx(1200, 58.6, true), 21);
  assert.equal(umToPx(1100, 58.6), 19);
  assert.equal(umToPx(10, 58.6), 1);
  assert.throws(() => umToPx(10, 0), /positive/);
});

// A synthetic raw slide, 200 × 160 preview pixels of 100 µm (20 × 16 mm): bright glass with
// noise (246–254), a stained disc of tissue (r = 60 px ≈ 113 mm²) whose colour varies, a dark
// label touching the left edge, and a speck of debris.
function syntheticSlide() {
  const width = 200;
  const height = 160;
  const data = new Uint8ClampedArray(width * height * 4);
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const disc = (x, y) => (x - 110) ** 2 + (y - 80) ** 2 < 60 ** 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      let rgb;
      if (disc(x, y)) rgb = [60 + (x % 40), 90 + (y % 30), 170];
      else if (x < 25 && y > 10 && y < 40) rgb = [20, 20, 20];
      else if (x >= 190 && x < 193 && y >= 10 && y < 13) rgb = [40, 40, 40];
      else rgb = Array.from({ length: 3 }, () => 246 + Math.floor(random() * 9));
      data.set([...rgb, 255], i);
    }
  }
  return { width, height, data, disc };
}

test("fixed threshold: the tissue is masked, cropped with its margin, coloured and inverted", () => {
  const slide = syntheticSlide();
  const before = Uint8ClampedArray.from(slide.data);
  const clean = cleanPreview(slide, { pixelUm: 4, fullWidth: 5000, fullHeight: 4000, threshold: 240 });
  // 5000 px of 4 µm in 200 preview pixels: 100 µm each.
  assert.equal(clean.info.previewPixelUm, 100);
  assert.equal(clean.info.backgroundThreshold, 240);
  assert.equal(clean.info.maskBlurPx, 13);
  assert.equal(clean.info.maskOpenPx, 11);
  assert.equal(clean.info.borderComponentsDropped, 1, "the label at the edge goes");
  // The disc spans x 51–169, y 21–139; the crop adds cleanslide's 500 µm (5 px) margin.
  assert.ok(Math.abs(clean.origin[0] - 46) <= 2 && Math.abs(clean.origin[1] - 16) <= 2, `origin ${clean.origin}`);
  assert.ok(Math.abs(clean.width - 129) <= 3 && Math.abs(clean.height - 129) <= 3, `size ${clean.width}×${clean.height}`);
  let inside = 0;
  let wrong = 0;
  let greySum = 0;
  for (let y = 0; y < clean.height; y++) {
    for (let x = 0; x < clean.width; x++) {
      const i = y * clean.width + x;
      const sx = x + clean.origin[0];
      const sy = y + clean.origin[1];
      const source = 4 * (sy * slide.width + sx);
      const rgb = [...clean.rgb.subarray(4 * i, 4 * i + 3)];
      assert.equal(clean.rgb[4 * i + 3], 255);
      if (!clean.mask[i]) {
        assert.deepEqual(rgb, [0, 0, 0], "black background");
        assert.equal(clean.grey[4 * i], 0, "zero background");
        continue;
      }
      inside++;
      if (!slide.disc(sx, sy)) wrong++;
      assert.deepEqual(rgb, [...slide.data.subarray(source, source + 3)], "the stain colour, unchanged");
      assert.equal(clean.grey[4 * i], clean.grey[4 * i + 1]);
      greySum += clean.grey[4 * i];
    }
  }
  assert.equal(clean.info.maskAreaPx, inside);
  assert.ok(Math.abs(inside - Math.PI * 3600) / (Math.PI * 3600) < 0.03, `mask area ${inside}`);
  assert.ok(wrong / inside < 0.02, "the mask is the disc");
  // Inverted and stretched: dark stain becomes bright tissue on black.
  assert.ok(greySum / inside > 90, `mean grey ${greySum / inside}`);
  assert.ok(clean.info.normalise[0] < clean.info.normalise[1], "1st and 99th percentile of the inverted tissue");
  assert.deepEqual(slide.data, before, "the preview is never written to");
});

test("auto threshold: the foot of the glass peak, and a level above the glass takes the slide", () => {
  const slide = syntheticSlide();
  const auto = cleanPreview(slide, { pixelUm: 4, fullWidth: 5000, fullHeight: 4000, threshold: "auto" });
  const level = estimateBackgroundThreshold(rgbaToGray(slide.data));
  assert.equal(auto.info.backgroundThreshold, level);
  assert.ok(level >= 240 && level <= 250, `auto level ${level}`);
  assert.ok(Math.abs(auto.info.maskAreaPx - Math.PI * 3600) / (Math.PI * 3600) < 0.03);
  // A level above the glass makes everything foreground: the whole slide is one component.
  const all = cleanPreview(slide, { pixelUm: 4, fullWidth: 5000, fullHeight: 4000, threshold: 255 });
  assert.ok(all.info.maskAreaPx > 0.9 * slide.width * slide.height);
  // The pixel size sets every filter: at 10× the pixel size the kernels shrink to one pixel.
  const coarse = cleanPreview(slide, { pixelUm: 40, fullWidth: 5000, fullHeight: 4000, threshold: 240 });
  assert.equal(coarse.info.previewPixelUm, 1000);
  assert.equal(coarse.info.maskBlurPx, 1);
  assert.equal(coarse.info.maskOpenPx, 1);
  assert.throws(() => cleanPreview(slide, { pixelUm: 4, threshold: 300 }), /not 0–255 or auto/);
});

test("the grey output is cleanslide's chain: inverted, percentile-stretched, CLAHE inside the tissue", () => {
  const slide = syntheticSlide();
  const clean = cleanPreview(slide, { pixelUm: 4, fullWidth: 5000, fullHeight: 4000, threshold: 240 });
  // One flat-coloured tissue gives a flat inverted grey; here the stain varies, so does the grey.
  const values = new Set();
  for (let i = 0; i < clean.mask.length; i++) if (clean.mask[i]) values.add(clean.grey[4 * i]);
  assert.ok(values.size > 20);
  assert.equal(CLEAN_DEFAULTS.claheTileUm, 12000);
  // 129 px of 100 µm is one 12 mm CLAHE tile: a single tile equalises the whole crop.
  assert.equal(Math.max(1, Math.floor(clean.width / umToPx(CLEAN_DEFAULTS.claheTileUm, 100))), 1);
});
