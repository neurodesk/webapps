import assert from 'node:assert/strict';
import test from 'node:test';
import { calibrationFromPixelsPerMm, uncalibrated } from '@neurodesk/dental-core';
import {
  isVerifiedAarizExample,
  MODEL,
  validateCephAiOptions,
  VERIFIED_AARIZ_EXAMPLE,
} from '../src/config.js';
import {
  applyConfidenceThreshold,
  buildCephAiCsv,
  buildCephAiReportJson,
  CEPHA29_LANDMARKS,
  computeCephalometricMeasurements,
  decodeCepha29Heatmaps,
  extractDicomPixelSpacingXY,
  preprocessCephalogramToTensor,
  resizeRgbaPillowBilinear,
} from '../src/core/cephAi.js';

function makeAnalyticRightFacingLandmarks() {
  // Ideal Class I orthodontic geometry in right-facing image coordinates (+x right, +y down, 0.1 mm/px):
  // S=(400, 400), N=(1000, 400) -> S-N horizontal; Po=(300, 500), Or=(1000, 500) -> FH horizontal
  // SNA = 82° -> A at 8° posterior to vertical below N: (1000 - 500*tan(8°), 900)
  // SNB = 80° -> B at 10° posterior to vertical below N: (1000 - 800*tan(10°), 1200)
  // Go=(420, 1100), Me=(900, 1100 + 480*tan(25°)) -> FMA = 25.0°
  // LIA=(820, 1220), LIT=(820 + 180*cos(-65°), 1220 + 180*sin(-65°)) -> IMPA = 90.0°, FMIA = 65.0°!
  const deg = Math.PI / 180;
  const lm = (x, y) => ({ x, y, confidence: 0.95, lowConfidence: false, refined: false });
  const goX = 420;
  const goY = 1100;
  const meX = 900;
  const meY = goY + (meX - goX) * Math.tan(25 * deg);
  const liaX = 820;
  const liaY = 1220;
  const litX = liaX + 180 * Math.cos(-65 * deg);
  const litY = liaY + 180 * Math.sin(-65 * deg);
  return {
    S: lm(400, 400),
    N: lm(1000, 400),
    A: lm(1000 - 500 * Math.tan(8 * deg), 900),
    B: lm(1000 - 800 * Math.tan(10 * deg), 1200),
    Po: lm(300, 500),
    Or: lm(1000, 500),
    Go: lm(goX, goY),
    Me: lm(meX, meY),
    Gn: lm(meX + 12, meY - 8),
    Ar: lm(410, 740),
    Co: lm(420, 620),
    ANS: lm(960, 860),
    PNS: lm(520, 860),
    Pog: lm(880, 1280),
    R: lm(460, 920),
    UIA: lm(895, 920),
    UIT: lm(895 + 200 * Math.cos(77 * deg), 920 + 200 * Math.sin(77 * deg)),
    LIA: lm(liaX, liaY),
    LIT: lm(litX, litY),
    UMT: lm(720, 1040),
    LMT: lm(720, 1060),
    UPM: lm(820, 1040),
    LPM: lm(820, 1060),
    Pn: lm(1150, 840),
    Sn: lm(1040, 910),
    Ls: lm(1065, 990),
    Li: lm(1055, 1110),
    'N`': lm(1045, 415),
    'Pog`': lm(1010, 1290),
  };
}

test('Ceph AI preprocessing matches ImageNet normalization and bilinear resizing; horizontal flip is exact', () => {
  const rgba = new Uint8ClampedArray(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    rgba[i * 4] = i * 16;
    rgba[i * 4 + 1] = i * 16;
    rgba[i * 4 + 2] = i * 16;
    rgba[i * 4 + 3] = 255;
  }
  const t = preprocessCephalogramToTensor(rgba, 4, 4, { targetSize: 4 });
  assert.equal(t.length, 3 * 16);
  // First pixel (0,0) = 0 -> (0 - mean[0]) / std[0]
  assert.ok(Math.abs(t[0] - (-MODEL.mean[0] / MODEL.std[0])) < 1e-5);
  // Last pixel (3,3) = 240/255
  const expectedLast = (240 / 255 - MODEL.mean[0]) / MODEL.std[0];
  assert.ok(Math.abs(t[15] - expectedLast) < 1e-5);

  // Horizontal flip swaps x=0 and x=3
  const tf = preprocessCephalogramToTensor(rgba, 4, 4, { targetSize: 4, flipHorizontal: true });
  assert.ok(Math.abs(tf[0] - t[3]) < 1e-5);
  assert.ok(Math.abs(tf[3] - t[0]) < 1e-5);
});

test('Ceph AI sub-pixel parabolic heatmap decoder recovers fractional Gaussian peaks accurately and flags low confidence', () => {
  const hmSize = 32;
  const inputSize = 128;
  const n = CEPHA29_LANDMARKS.length;
  const hms = new Float32Array(n * hmSize * hmSize);
  const trueHx = 14.3;
  const trueHy = 19.7;
  // Paint sharp Gaussian at channel 0 (A) and weak peak at channel 1 (ANS)
  for (let y = 0; y < hmSize; y++) {
    for (let x = 0; x < hmSize; x++) {
      const d2 = (x - trueHx) ** 2 + (y - trueHy) ** 2;
      hms[y * hmSize + x] = Math.exp(-d2 / (2 * 2.0 * 2.0));
      hms[hmSize * hmSize + y * hmSize + x] = 0.12 * Math.exp(-d2 / (2 * 2.0 * 2.0));
    }
  }
  const dec = decodeCepha29Heatmaps(hms, 512, 512, { hmSize, inputSize, confidenceThreshold: 0.25 });
  assert.equal(dec.landmarkList.length, 29);
  const expectedX = trueHx * 4 * (512 / 128);
  const expectedY = trueHy * 4 * (512 / 128);
  assert.ok(Math.abs(dec.landmarks.A.x - expectedX) < 1.5, `A.x=${dec.landmarks.A.x} vs ${expectedX}`);
  assert.ok(Math.abs(dec.landmarks.A.y - expectedY) < 1.5, `A.y=${dec.landmarks.A.y} vs ${expectedY}`);
  assert.equal(dec.landmarks.A.lowConfidence, false);
  assert.equal(dec.landmarks.ANS.lowConfidence, true);
  assert.ok(dec.lowConfidenceSymbols.includes('ANS'));
});

test('Ceph AI computes exact Steiner/Tweed/Wits/E-line metrics, is left/right mirror-invariant, and withholds mm when uncalibrated', () => {
  const rightLm = makeAnalyticRightFacingLandmarks();
  const cal = calibrationFromPixelsPerMm(10, { note: '0.1 mm/px' });
  const resR = computeCephalometricMeasurements(rightLm, cal, { pixelSpacingMm: 0.1 });

  assert.equal(resR.facingDirection, 'right');
  assert.equal(resR.calibrated, true);
  assert.ok(Math.abs(resR.summary.snaDeg - 82.0) <= 0.1, `SNA ${resR.summary.snaDeg}`);
  assert.ok(Math.abs(resR.summary.snbDeg - 80.0) <= 0.1, `SNB ${resR.summary.snbDeg}`);
  assert.ok(Math.abs(resR.summary.anbDeg - 2.0) <= 0.1, `ANB ${resR.summary.anbDeg}`);
  assert.ok(Math.abs(resR.summary.fmaDeg - 25.0) <= 0.1, `FMA ${resR.summary.fmaDeg}`);
  assert.ok(Math.abs(resR.summary.impaDeg - 90.0) <= 0.1, `IMPA ${resR.summary.impaDeg}`);
  assert.ok(Math.abs(resR.summary.fmiaDeg - 65.0) <= 0.1, `FMIA ${resR.summary.fmiaDeg}`);
  assert.ok(Number.isFinite(resR.summary.witsMm));

  // Mirror every landmark across x=2000 (left-facing lateral cephalogram): ALL metrics MUST match identically!
  const leftLm = {};
  for (const [sym, p] of Object.entries(rightLm)) {
    leftLm[sym] = { ...p, x: 2000 - p.x };
  }
  const resL = computeCephalometricMeasurements(leftLm, cal, { pixelSpacingMm: 0.1 });
  assert.equal(resL.facingDirection, 'left');
  for (let i = 0; i < resR.measurements.length; i++) {
    assert.equal(resL.measurements[i].value, resR.measurements[i].value, `mirror mismatch on ${resR.measurements[i].id}`);
  }

  // Uncalibrated mode MUST withhold all linear mm metrics while keeping exact angular metrics
  const resUncal = computeCephalometricMeasurements(rightLm, uncalibrated());
  assert.equal(resUncal.calibrated, false);
  assert.equal(resUncal.summary.snaDeg, resR.summary.snaDeg);
  assert.equal(resUncal.summary.witsMm, null);
  for (const m of resUncal.measurements) {
    if (m.unit === 'mm') assert.equal(m.value, null, `uncalibrated ${m.id} must be null`);
  }

  // Verified Aariz example guard + option bounds + report serializers
  assert.equal(isVerifiedAarizExample({ name: VERIFIED_AARIZ_EXAMPLE.filename, sha256: VERIFIED_AARIZ_EXAMPLE.sha256 }), true);
  assert.equal(isVerifiedAarizExample({ name: 'other.png', sha256: VERIFIED_AARIZ_EXAMPLE.sha256 }), false);
  assert.throws(() => validateCephAiOptions({ confidenceThreshold: 0.99 }), /confidenceThreshold/);
  assert.throws(() => validateCephAiOptions({ backend: 'cuda' }), /backend/);
  assert.throws(() => validateCephAiOptions({ pixelSpacingMm: 0 }), /pixelSpacingMm/);

  const parsed = JSON.parse(buildCephAiReportJson(resR));
  assert.equal(parsed.researchOnly, true);
  assert.equal(parsed.landmarks.length, 29);
  const csv = buildCephAiCsv(resR);
  assert.match(csv, /measurement,sna,SNA,82,/);
});

test('Ceph AI Pillow-equivalent antialiased resize, anisotropic DICOM angles, nasolabial proxy, and low-confidence withholding', () => {
  // 1. Pillow antialiased downsampling integrates across widened support rather than 4-neighbor point sampling
  const w = 16;
  const h = 16;
  const stripe = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const val = x % 2 === 0 ? 255 : 0;
      const p = (y * w + x) * 4;
      stripe[p] = val;
      stripe[p + 1] = val;
      stripe[p + 2] = val;
      stripe[p + 3] = 255;
    }
  }
  const down = resizeRgbaPillowBilinear(stripe, w, h, 4, 4);
  // Averaging alternating 0/255 stripes across support=4 yields ~128 gray, not 0 or 255 aliasing
  for (let i = 0; i < 16; i++) {
    assert.ok(down[i * 4] >= 110 && down[i * 4] <= 145, `expected antialiased gray, got ${down[i * 4]}`);
  }
  // Tall image (height reduction > 2x width reduction) keeps horizontal-then-vertical Pillow pass order
  const tallW = 10;
  const tallH = 30;
  const tallImg = new Uint8ClampedArray(tallW * tallH * 4);
  for (let i = 0; i < tallW * tallH; i++) {
    tallImg[i * 4] = (i * 37) % 256;
    tallImg[i * 4 + 1] = (i * 73) % 256;
    tallImg[i * 4 + 2] = (i * 19) % 256;
    tallImg[i * 4 + 3] = 255;
  }
  const tallOut = resizeRgbaPillowBilinear(tallImg, tallW, tallH, 8, 8);
  const hOnly = resizeRgbaPillowBilinear(tallImg, tallW, tallH, 8, tallH);
  const hvRef = resizeRgbaPillowBilinear(hOnly, 8, tallH, 8, 8);
  assert.deepEqual(Array.from(tallOut), Array.from(hvRef));

  // 2. Anisotropic DICOM PixelSpacing [row=0.2, col=0.1]: S=(-10,0), N=(0,0), A=(-2,10) -> physical SNA = 84.3 deg (not 78.7 deg)
  const spacingXY = extractDicomPixelSpacingXY({ pixelSpacing: [0.2, 0.1] });
  assert.equal(spacingXY.anisotropic, true);
  assert.equal(spacingXY.mmPerPxX, 0.1);
  assert.equal(spacingXY.mmPerPxY, 0.2);

  const lmAniso = makeAnalyticRightFacingLandmarks();
  lmAniso.S = { x: -10, y: 0, confidence: 0.95, lowConfidence: false, refined: false };
  lmAniso.N = { x: 0, y: 0, confidence: 0.95, lowConfidence: false, refined: false };
  lmAniso.A = { x: -2, y: 10, confidence: 0.95, lowConfidence: false, refined: false };
  const resAniso = computeCephalometricMeasurements(lmAniso, uncalibrated(spacingXY.note), { pixelSpacingXY: spacingXY });
  assert.equal(resAniso.calibrated, true);
  assert.equal(resAniso.summary.snaDeg, 84.3);

  // Anisotropic note WITHOUT per-axis spacing must withhold both angular and linear metrics
  const resWithheld = computeCephalometricMeasurements(
    lmAniso,
    uncalibrated('DICOM PixelSpacing is anisotropic; isotropic calibration withheld.'),
  );
  assert.equal(resWithheld.summary.snaDeg, null);
  assert.equal(resWithheld.summary.witsMm, null);
  assert.match(resWithheld.measurements.find((m) => m.id === 'sna').interpretation, /Withheld/);

  // 3. Nasolabial angle is labeled honestly as Pn-Sn-Ls proxy without standard columellar norm
  const nla = resAniso.measurements.find((m) => m.id === 'nasolabial_proxy');
  assert.ok(nla);
  assert.doesNotMatch(nla.norm, /102/);
  assert.match(nla.interpretation, /proxy/i);

  // 4. Dynamic confidence threshold re-evaluation & low-confidence norm withholding (no fake "Skeletal Class II")
  const lmLow = makeAnalyticRightFacingLandmarks();
  lmLow.A = { ...lmLow.A, confidence: 0.30, lowConfidence: false, refined: false };
  const resThresh = computeCephalometricMeasurements(lmLow, uncalibrated(), { confidenceThreshold: 0.50 });
  assert.equal(resThresh.landmarks.A.lowConfidence, true);
  assert.equal(resThresh.summary.lowConfidenceCount, 1);
  assert.match(resThresh.summary.skeletalClass, /Unverified/i);
  assert.match(resThresh.measurements.find((m) => m.id === 'sna').interpretation, /Unverified/i);

  // Manually refined landmark stays verified even below confidence threshold
  const refinedMap = applyConfidenceThreshold(
    { A: { x: 1, y: 2, confidence: 0.1, lowConfidence: true, refined: true } },
    0.8,
  );
  assert.equal(refinedMap.A.lowConfidence, false);
});
