import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTRAST_WARNING_TEXT,
  assessRegistrationQuality,
  assessSectionContrast,
  sheetIntensityCorrelation,
} from "../src/section-quality.js";

function rgbaFromGray(width, height, fn) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = Math.max(0, Math.min(255, Math.round(fn(x, y))));
      const offset = (y * width + x) * 4;
      data[offset] = value;
      data[offset + 1] = value;
      data[offset + 2] = value;
      data[offset + 3] = 255;
    }
  }
  return { width, height, data };
}

function makeMask(width, height, maxVal = 255) {
  return rgbaFromGray(width, height, (x, y) => {
    const inside = x >= width * 0.25 && x < width * 0.75 && y >= height * 0.25 && y < height * 0.75;
    return inside ? maxVal : 0;
  });
}

function makeGrid(width, height, histoFn, mriFn) {
  const n = width * height;
  const valid = new Uint8Array(n);
  const histo = new Float32Array(n);
  const mri = new Float32Array(n);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const inside = x >= 2 && x < width - 2 && y >= 2 && y < height - 2;
      valid[i] = inside ? 1 : 0;
      histo[i] = inside ? histoFn(x, y) : 0;
      mri[i] = inside ? mriFn(x, y) : 0;
    }
  }
  return { valid, histo, mri };
}

test("assessSectionContrast flags dark tissue on bright background and stays silent on fluorescence and cleaned slides", () => {
  const w = 40;
  const h = 40;
  const mask255 = makeMask(w, h, 255);
  const mask01 = makeMask(w, h, 1);

  // Dark tissue (~110) on bright bright-field glass (~245): must warn.
  const darkOnBright = rgbaFromGray(w, h, (x, y) => {
    const inside = x >= 10 && x < 30 && y >= 10 && y < 30;
    return inside ? 80 + ((x + y) % 60) : 245;
  });
  const flagged = assessSectionContrast(darkOnBright, mask255);
  assert.ok(flagged);
  assert.equal(flagged.inverted, true);
  assert.ok(flagged.outsideMean > 240);
  assert.ok(flagged.insideMean < 140);
  assert.equal(flagged.message, CONTRAST_WARNING_TEXT);
  assert.ok(flagged.message.length <= 90, `sidebar message must fit 90 chars (${flagged.message.length})`);

  // Works identically with a 0/1 binary mask TIFF.
  assert.equal(assessSectionContrast(darkOnBright, mask01)?.inverted, true);

  // Cleaned bright-field section (bright tissue on black 0 background): silent.
  const cleanedBrightField = rgbaFromGray(w, h, (x, y) => {
    const inside = x >= 10 && x < 30 && y >= 10 && y < 30;
    return inside ? 100 + ((x + y) % 80) : 0;
  });
  assert.equal(assessSectionContrast(cleanedBrightField, mask255), null);

  // Normal fluorescence section (bright stained tissue on dark ~12 background): silent.
  const fluorescence = rgbaFromGray(w, h, (x, y) => {
    const inside = x >= 10 && x < 30 && y >= 10 && y < 30;
    return inside ? 55 + ((x * 3 + y) % 120) : 12;
  });
  assert.equal(assessSectionContrast(fluorescence, mask255), null);

  // Dim fluorescence section (modest tissue ~28 on very dark ~5 background): silent.
  const dimFluorescence = rgbaFromGray(w, h, (x, y) => {
    const inside = x >= 10 && x < 30 && y >= 10 && y < 30;
    return inside ? 28 : 5;
  });
  assert.equal(assessSectionContrast(dimFluorescence, mask255), null);

  // Tightly cropped mask covering the whole frame (no outside background): silent.
  const fullMask = rgbaFromGray(w, h, () => 255);
  assert.equal(assessSectionContrast(darkOnBright, fullMask), null);
});

test("assessRegistrationQuality warns on poor inverted matches and stays silent on ordinary registrations", () => {
  // Good aligned sheet (high positive correlation): silent even with 11 inliers (NextBrain P2.3 case).
  const alignedGrid = makeGrid(
    24,
    24,
    (x, y) => 60 + x * 4 + y * 3,
    (x, y) => 50 + x * 4.2 + y * 2.8,
  );
  const alignedCorr = sheetIntensityCorrelation(alignedGrid);
  assert.ok(alignedCorr > 0.99);
  const nextbrainExample = assessRegistrationQuality({
    record: { results: { matches: { clean: 11 }, plane: { tiltDeg: 4.36, inPlaneKept: [11, 11], warnings: [] } } },
    grid: alignedGrid,
    contrastWarning: null,
  });
  assert.equal(nextbrainExample.lowConfidence, false);
  assert.equal(nextbrainExample.statusMessage, null);

  // Normal fluorescence with modest positive correlation (~0.4) and good plane: silent.
  const fluorGrid = makeGrid(
    24,
    24,
    (x, y) => 40 + x * 3 + ((x * 7 + y * 13) % 40),
    (x, y) => 60 + x * 3 + ((x * 5 + y * 11) % 30),
  );
  const fluorQuality = assessRegistrationQuality({
    record: { results: { matches: { clean: 22 }, plane: { tiltDeg: 6.1, inPlaneKept: [18, 22], warnings: [] } } },
    grid: fluorGrid,
    contrastWarning: null,
  });
  assert.equal(fluorQuality.lowConfidence, false);

  // Wrong dark-on-bright match (8 inliers, uncorrelated sheet, inverted contrast): warns clearly.
  const wrongGrid = makeGrid(
    24,
    24,
    (x, y) => 200 - x * 3 - y * 2,
    (x, y) => 50 + x * 4 + y * 2,
  );
  const wrongQuality = assessRegistrationQuality({
    record: { results: { matches: { clean: 12 }, plane: { tiltDeg: 28.4, inPlaneKept: [8, 12], warnings: [] } } },
    grid: wrongGrid,
    contrastWarning: { inverted: true },
  });
  assert.equal(wrongQuality.lowConfidence, true);
  assert.equal(wrongQuality.inliers, 8);
  assert.ok(wrongQuality.sheetCorrelation < 0);
  assert.match(wrongQuality.statusMessage, /8 matches/);
  assert.match(wrongQuality.statusMessage, /cleanslide/i);
  assert.match(wrongQuality.logMessage, /Only 8 .*Check .*orientation.*flip/);
  assert.ok(wrongQuality.statusMessage.length <= 90, `status message fits 90 chars (${wrongQuality.statusMessage.length})`);
  assert.ok(wrongQuality.resultMessage.length <= 90, `result message fits 90 chars (${wrongQuality.resultMessage.length})`);

  // Engine's own steep-tilt warning (tilt > 45 deg) is always surfaced.
  const tilted = assessRegistrationQuality({
    record: {
      results: {
        matches: { clean: 15 },
        plane: {
          tiltDeg: 52.0,
          inPlaneKept: [12, 15],
          warnings: ["Initial global plane G is steeply tilted (52.0 deg > 45 deg, 15 matches)"],
        },
      },
    },
    grid: alignedGrid,
    contrastWarning: null,
  });
  assert.equal(tilted.lowConfidence, true);
  assert.match(tilted.logMessage, /steeply tilted/);
});
