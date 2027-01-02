// Offline unit tests for @neurodesk/dermatology-core/colorimetry:
// sRGB transfer functions, CIE L*a*b* (D65), luminance, CIEDE2000 (Sharma et al. 2005),
// Otsu thresholding (unit & arbitrary range), 3x3 binary morphology, and hole filling.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SRGB_TO_LINEAR_LUT,
  ciede2000,
  ciede2000Scalar,
  dilate3x3,
  erode3x3,
  fillHoles,
  labF,
  linearToSrgb,
  morphClose3x3,
  morphOpen3x3,
  otsuThresholdRange,
  otsuThresholdUnit,
  rgbToLab,
  rgbaToLabPlanes,
  rgbaToLuminance,
  srgbToLab,
  srgbToLinear,
} from "../src/colorimetry.js";

test("srgbToLinear and linearToSrgb round-trip accurately across linear and power segments", () => {
  for (let i = 0; i <= 255; i += 5) {
    const u = i / 255;
    const lin = srgbToLinear(u);
    assert.ok(Math.abs(lin - SRGB_TO_LINEAR_LUT[i]) < 1e-12);
    assert.ok(Math.abs(linearToSrgb(lin) - u) < 1e-12);
  }
  assert.equal(srgbToLinear(-0.5), 0);
  assert.equal(srgbToLinear(1.5), 1);
  assert.equal(linearToSrgb(-0.2), 0);
  assert.equal(linearToSrgb(2.0), 1);
  assert.ok(Math.abs(labF(1) - 1) < 1e-12);
  assert.ok(Math.abs(labF(0) - 4 / 29) < 1e-12);
});

test("rgbToLab, srgbToLab, rgbaToLabPlanes, and rgbaToLuminance match D65 and Rec.709/601 references", () => {
  const [Lw, aw, bw] = rgbToLab(255, 255, 255);
  assert.ok(Math.abs(Lw - 100) < 1e-3);
  assert.ok(Math.abs(aw) < 1e-3);
  assert.ok(Math.abs(bw) < 1e-3);

  const [Lb, ab, bb] = srgbToLab(0, 0, 0);
  assert.ok(Math.abs(Lb) < 1e-6 && Math.abs(ab) < 1e-6 && Math.abs(bb) < 1e-6);

  const [Lr, ar, br] = rgbToLab(255, 0, 0);
  assert.ok(Math.abs(Lr - 53.2329) < 0.02);
  assert.ok(Math.abs(ar - 80.1093) < 0.05);
  assert.ok(Math.abs(br - 67.2201) < 0.05);

  // Two-pixel buffer: opaque red + transparent blue.
  const rgba = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 50]);
  const planes = rgbaToLabPlanes(rgba, 2, 1, { alphaThreshold: 128 });
  assert.deepEqual([...planes.opaque], [1, 0]);
  assert.ok(Math.abs(planes.L[0] - Lr) < 1e-4);
  assert.equal(planes.L[1], 0);

  const lum709 = rgbaToLuminance(rgba, 2, 1, { weights: "rec709" });
  const lum601 = rgbaToLuminance(rgba, 2, 1, { weights: "rec601" });
  assert.ok(Math.abs(lum709[0] - 0.2126 * 255) < 1e-3);
  assert.ok(Math.abs(lum601[0] - 0.299 * 255) < 1e-3);
});

test("ciede2000 and ciede2000Scalar match Sharma, Wu & Dalal (2005) benchmark pairs", () => {
  // Published reference pairs from Sharma, Wu & Dalal (2005) Table 1.
  const pairs = [
    [[50.0, 2.6772, -79.7751], [50.0, 0.0, -82.7485], 2.0425],
    [[50.0, 3.1571, -77.2803], [50.0, 0.0, -82.7485], 2.8615],
    [[50.0, 2.8361, -74.0200], [50.0, 0.0, -82.7485], 3.4412],
    [[50.0, -1.3802, -84.2814], [50.0, 0.0, -82.7485], 1.0],
    [[50.0, 0.0, 0.0], [50.0, 0.0, 0.0], 0.0],
  ];
  for (const [lab1, lab2, expected] of pairs) {
    const dTuple = ciede2000(lab1, lab2);
    const dScalar = ciede2000Scalar(lab1[0], lab1[1], lab1[2], lab2[0], lab2[1], lab2[2]);
    assert.equal(dTuple, dScalar);
    assert.ok(Math.abs(dTuple - expected) < 0.0005, `expected ${expected}, got ${dTuple}`);
  }
});

test("otsuThresholdUnit and otsuThresholdRange separate bimodal distributions cleanly", () => {
  const bimodal = new Float32Array(100);
  bimodal.fill(0.1, 0, 50);
  bimodal.fill(0.9, 50, 100);

  const tStandard = otsuThresholdUnit(bimodal, null, { midpointTieBreak: false });
  assert.ok(tStandard >= 0.1 && tStandard <= 0.9);
  const tMidpoint = otsuThresholdUnit(bimodal, null, { midpointTieBreak: true });
  assert.ok(Math.abs(tMidpoint - 0.5) < 0.02, `midpoint tie-break expected ~0.5, got ${tMidpoint}`);

  // Range variant with indices and validMask.
  const wide = new Float32Array(40);
  wide.fill(10, 0, 20);
  wide.fill(50, 20, 40);
  const indices = Array.from({ length: 40 }, (_, i) => i);
  const rIdx = otsuThresholdRange(wide, { indices, bins: 256, upperBinScale: "bins" });
  assert.ok(rIdx.threshold > 10 && rIdx.threshold < 50);

  const valid = new Uint8Array(40).fill(1);
  const rMask = otsuThresholdRange(wide, {
    validMask: valid,
    bins: 256,
    minCount: 16,
    minSpan: 4,
    upperBinScale: "binsMinusOne",
    returnNullOnDegenerate: true,
  });
  assert.ok(rMask !== null && rMask.threshold > 10 && rMask.threshold < 50);

  const flat = new Float32Array(40).fill(12);
  assert.equal(
    otsuThresholdRange(flat, { validMask: valid, minSpan: 4, returnNullOnDegenerate: true }),
    null,
  );
});

test("3x3 binary morphology and fillHoles honor borderMode, restrictMask, and seedInvalid policies", () => {
  // 5x5 grid with a 3x3 ring (hole at center (2,2)).
  const w = 5;
  const h = 5;
  const ring = new Uint8Array(w * h);
  for (let y = 1; y <= 3; y++) {
    for (let x = 1; x <= 3; x++) {
      if (x === 2 && y === 2) continue;
      ring[y * w + x] = 1;
    }
  }
  const filled = fillHoles(ring, w, h);
  assert.equal(filled[2 * w + 2], 1);
  assert.equal(filled[0], 0);

  // With seedInvalid=true and center marked invalid, hole stays excluded.
  const validMask = new Uint8Array(w * h).fill(1);
  validMask[2 * w + 2] = 0;
  const filledMasked = fillHoles(ring, w, h, { validMask, seedInvalid: true });
  assert.equal(filledMasked[2 * w + 2], 0);

  // Erosion borderMode: a 3x3 solid corner block at (0..1, 0..1) survives pad-ones but not zero.
  const corner = new Uint8Array(w * h);
  corner[0] = 1;
  corner[1] = 1;
  corner[w] = 1;
  corner[w + 1] = 1;
  assert.equal(erode3x3(corner, w, h, { borderMode: "zero" })[0], 0);
  assert.equal(erode3x3(corner, w, h, { borderMode: "pad-ones" })[0], 1);

  // Opening removes an isolated 1px speck while keeping a 3x3 solid block.
  const speckPlusBlock = new Uint8Array(7 * 7);
  speckPlusBlock[1 * 7 + 1] = 1;
  for (let y = 3; y <= 5; y++) {
    for (let x = 3; x <= 5; x++) speckPlusBlock[y * 7 + x] = 1;
  }
  const opened = morphOpen3x3(speckPlusBlock, 7, 7, { borderMode: "zero" });
  assert.equal(opened[1 * 7 + 1], 0);
  assert.equal(opened[4 * 7 + 4], 1);

  // Closing with preserveBorderBackground fills an interior gap without fusing a near-border pixel onto row 0.
  const nearBorder = new Uint8Array(5 * 5);
  nearBorder[1 * 5 + 2] = 1;
  const closedPreserve = morphClose3x3(nearBorder, 5, 5, {
    borderMode: "ignore-masked",
    preserveBorderBackground: true,
  });
  assert.equal(closedPreserve[0 * 5 + 2], 0);

  // Dilation respects restrictMask.
  const dilated = dilate3x3(nearBorder, 5, 5, nearBorder);
  assert.equal(dilated[0 * 5 + 2], 0);
  assert.equal(dilated[1 * 5 + 2], 1);
});
