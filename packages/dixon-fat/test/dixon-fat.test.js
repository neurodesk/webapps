import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FAT_SPECTRA,
  analyzeDixonFat,
  checkGridAlignment,
  computeFatDephasing,
  parseEchoTimesMs,
  resolveOffResonanceBound,
  resolvePhaseScaling,
  summarizePeriodicDistribution,
  validateImagingFrequencyMHz,
} from '../src/index.js';

// Deterministic Mulberry32 PRNG + Box-Muller Gaussian generator for reproducible offline tests
function makeRng(seed = 1337) {
  let a = seed >>> 0;
  function nextU32() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function normal() {
    const u1 = Math.max(1e-12, nextU32());
    const u2 = nextU32();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }
  return { uniform: nextU32, normal };
}

/**
 * Forward complex multi-echo GRE generator:
 * S(t_n) = exp(i*phi0) * (W + F*c(t_n)) * exp((i*2*pi*psi - r2)*t_n)
 */
function synthComplexGrid(voxels, teSec, f0, spectrumId = 'ismrm-6peak', phaseSign = 1) {
  const N = voxels.length;
  const E = teSec.length;
  const { cRe, cIm } = computeFatDephasing(teSec, f0, spectrumId, phaseSign);
  const mag = new Float32Array(N * E);
  const phase = new Float32Array(N * E);
  const twoPi = 2 * Math.PI;
  for (let i = 0; i < N; i++) {
    const { w, f, r2, psi, phi0 = 0, noiseSd = 0, rng = null } = voxels[i];
    const cp = Math.cos(phi0);
    const sp = Math.sin(phi0);
    for (let e = 0; e < E; e++) {
      const t = teSec[e];
      const dec = Math.exp(-r2 * t);
      const baseRe = w + f * cRe[e];
      const baseIm = f * cIm[e];
      const rotRe = cp * baseRe - sp * baseIm;
      const rotIm = sp * baseRe + cp * baseIm;
      const ang = twoPi * psi * t;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      let sRe = dec * (rotRe * ca - rotIm * sa);
      let sIm = dec * (rotRe * sa + rotIm * ca);
      if (noiseSd > 0 && rng) {
        sRe += noiseSd * rng.normal();
        sIm += noiseSd * rng.normal();
      }
      mag[e * N + i] = Math.hypot(sRe, sIm);
      phase[e * N + i] = Math.atan2(sIm, sRe);
    }
  }
  return { mag, phase };
}

test('ISMRM 6-peak spectrum normalization and echo/frequency validation', () => {
  const spec = FAT_SPECTRA['ismrm-6peak'];
  assert.equal(spec.shiftsPpm.length, 6);
  const wSum = spec.weights.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(wSum - 1.0) < 1e-12);

  const parsed = parseEchoTimesMs('1.34, 3.32, 5.30, 7.28, 9.26, 11.24', { expectedFrames: 6 });
  assert.equal(parsed.count, 6);
  assert.equal(parsed.isUniform, true);
  assert.ok(Math.abs(parsed.minDeltaMs - 1.98) < 1e-6);

  // Rejects E < 4, mismatched expectedFrames, non-increasing TEs, Tesla-entered f0
  assert.throws(() => parseEchoTimesMs('1.34, 3.32, 5.30'), /At least 4 echoes/);
  assert.throws(() => parseEchoTimesMs('1.34, 3.32, 5.30, 7.28', { expectedFrames: 6 }), /does not match/);
  assert.throws(() => parseEchoTimesMs('1.34, 3.32, 3.32, 7.28'), /strictly increasing/);
  assert.throws(() => validateImagingFrequencyMHz(3.0), /Tesla rather than MHz/);
  assert.equal(validateImagingFrequencyMHz(123.251), 123.251);
});

test('Complex multi-echo noiseless recovery across full 0-100% FF, R2*, B0, and irregular TEs', () => {
  const teStr = '1.25, 2.95, 4.80, 6.75, 9.10, 11.65'; // intentionally irregular echo spacing
  const { teSec } = parseEchoTimesMs(teStr);
  const f0 = 123.251256;
  const cases = [
    { w: 1000, f: 0, r2: 25, psi: -115, phi0: 0.4 },
    { w: 950, f: 50, r2: 40, psi: 18, phi0: -1.2 },
    { w: 800, f: 200, r2: 65, psi: 85, phi0: 2.1 },
    { w: 500, f: 500, r2: 90, psi: -42, phi0: -2.6 },
    { w: 200, f: 800, r2: 120, psi: 135, phi0: 0.9 },
    { w: 50, f: 950, r2: 35, psi: -8, phi0: 1.7 },
    { w: 0, f: 1000, r2: 150, psi: 62, phi0: -0.5 },
    { w: 700, f: 300, r2: 0, psi: 0, phi0: 0 },
  ];
  const { mag, phase } = synthComplexGrid(cases, teSec, f0, 'ismrm-6peak', 1);

  for (const estimator of ['signed-unbiased', 'non-negative']) {
    const res = analyzeDixonFat({
      mode: 'multi-echo-complex',
      primaryData: mag,
      secondaryData: phase,
      dims: [cases.length, 1, 1],
      expectedFrames: 6,
      echoTimesMs: teStr,
      imagingFrequencyMHz: f0,
      fatSpectrum: 'ismrm-6peak',
      phaseSign: '+1',
      phaseUnits: 'radians',
      complexEstimator: estimator,
      spatialSmoothness: 0,
      maskThresholdPct: 1,
    });
    assert.equal(res.diagnostics.validVoxels, cases.length);
    for (let i = 0; i < cases.length; i++) {
      const trueFf = (100 * cases[i].f) / (cases[i].w + cases[i].f);
      assert.equal(res.maps.validMask[i], 1);
      assert.ok(Math.abs(res.maps.fatFractionMap[i] - trueFf) < 0.05, `case ${i} (${estimator}) FF=${res.maps.fatFractionMap[i]} vs ${trueFf}`);
      assert.ok(Math.abs(res.maps.r2StarMap[i] - cases[i].r2) < 0.25, `case ${i} R2*=${res.maps.r2StarMap[i]} vs ${cases[i].r2}`);
      assert.ok(Math.abs(res.maps.offResonanceMap[i] - cases[i].psi) < 0.15, `case ${i} psi=${res.maps.offResonanceMap[i]} vs ${cases[i].psi}`);
      assert.ok(res.maps.explainedEnergyMap[i] > 0.9999);
    }
  }
});

test('Phase unit conversions and strict auto-detection reject magnitude-in-phase-slot', () => {
  const N = 500;
  const E = 4;
  const mask = new Uint8Array(N).fill(1);
  const rng = makeRng(101);

  // 1. Radians [-pi, pi]
  const radData = new Float32Array(N * E);
  for (let i = 0; i < radData.length; i++) radData[i] = (rng.uniform() * 2 - 1) * Math.PI;
  const sRad = resolvePhaseScaling(radData, mask, E, 'auto');
  assert.equal(sRad.detectedUnits, 'radians');
  assert.equal(sRad.scale, 1);

  // 1b. Narrow signed range [-1.33, +1.52] (e.g. small degrees) -> MUST REJECT under auto!
  const narrowSigned = new Float32Array(N * E);
  for (let i = 0; i < narrowSigned.length; i++) narrowSigned[i] = -1.33 + rng.uniform() * 2.85;
  assert.throws(() => resolvePhaseScaling(narrowSigned, mask, E, 'auto'), /too narrow/i);

  // 1c. Explicit Siemens signed rejects values outside [-4200, 4200]
  const badSiem = new Float32Array(N * E).fill(5000);
  assert.throws(() => resolvePhaseScaling(badSiem, mask, E, 'siemens-signed'), /outside the Siemens signed/i);

  // 2. Philips/GE milliradians [-3142, 3142] (must NOT be misclassified as Siemens signed!)
  const mradData = new Float32Array(N * E);
  for (let i = 0; i < mradData.length; i++) mradData[i] = Math.round(radData[i] * 1000);
  const sMrad = resolvePhaseScaling(mradData, mask, E, 'auto');
  assert.equal(sMrad.detectedUnits, 'milliradians');
  assert.ok(Math.abs(sMrad.scale - 1e-3) < 1e-12);

  // 3. Siemens signed [-4096, 4094]
  const siemS = new Float32Array(N * E);
  for (let i = 0; i < siemS.length; i++) siemS[i] = Math.round((radData[i] / Math.PI) * 4094);
  const sSiemS = resolvePhaseScaling(siemS, mask, E, 'auto');
  assert.equal(sSiemS.detectedUnits, 'siemens-signed');
  assert.ok(Math.abs(sSiemS.scale - Math.PI / 4096) < 1e-12);

  // 4. Siemens unsigned [0, 4095] wrapped phase
  const siemU = new Float32Array(N * E);
  for (let i = 0; i < siemU.length; i++) siemU[i] = Math.round(((radData[i] + Math.PI) / (2 * Math.PI)) * 4095);
  const sSiemU = resolvePhaseScaling(siemU, mask, E, 'auto');
  assert.equal(sSiemU.detectedUnits, 'siemens-unsigned');
  assert.equal(sSiemU.offset, 2048);

  // 5. Magnitude image accidentally placed in phase slot (0..4095, right-skewed low median) -> MUST REJECT!
  const fakeMag = new Float32Array(N * E);
  for (let i = 0; i < fakeMag.length; i++) {
    fakeMag[i] = i === 0 ? 4050 : Math.pow(rng.uniform(), 3) * 1400;
  }
  assert.throws(() => resolvePhaseScaling(fakeMag, mask, E, 'auto'), /magnitude image/i);

  // 6. Narrow ambiguous positive range [0.2, 2.8] -> MUST REJECT under auto!
  const ambig = new Float32Array(N * E);
  for (let i = 0; i < ambig.length; i++) ambig[i] = 0.2 + rng.uniform() * 2.6;
  assert.throws(() => resolvePhaseScaling(ambig, mask, E, 'auto'), /too narrow/i);

  // 7. Explicit degrees conversion works cleanly
  const deg = new Float32Array(N * E);
  for (let i = 0; i < deg.length; i++) deg[i] = (radData[i] * 180) / Math.PI;
  const sDeg = resolvePhaseScaling(deg, mask, E, 'auto');
  assert.equal(sDeg.detectedUnits, 'degrees');
  assert.ok(Math.abs(sDeg.scale - Math.PI / 180) < 1e-12);
});

test('Auto phase sign detection distinguishes +1 vs -1 on multipeak data', () => {
  const teStr = '1.34, 3.32, 5.30, 7.28, 9.26, 11.24';
  const { teSec } = parseEchoTimesMs(teStr);
  const f0 = 123.251256;

  for (const trueSign of [1, -1]) {
    const voxels = [];
    for (let i = 0; i < 64; i++) {
      const f = i < 32 ? 850 : 200;
      const w = 1000 - f;
      voxels.push({ w, f, r2: 45, psi: 15, phi0: 0.3 });
    }
    const { mag, phase } = synthComplexGrid(voxels, teSec, f0, 'ismrm-6peak', trueSign);
    const res = analyzeDixonFat({
      mode: 'multi-echo-complex',
      primaryData: mag,
      secondaryData: phase,
      dims: [8, 8, 1],
      expectedFrames: 6,
      echoTimesMs: teStr,
      imagingFrequencyMHz: f0,
      phaseSign: 'auto',
      phaseUnits: 'radians',
      spatialSmoothness: 0,
    });
    assert.equal(res.phaseSign.detectedSign, trueSign);
    assert.ok(Math.abs(res.maps.fatFractionMap[0] - 85) < 0.2);
    assert.ok(Math.abs(res.maps.fatFractionMap[40] - 20) < 0.2);
  }
});

test('Signed phase-constrained estimator removes endpoint noise bias at 0% and 100% (SNR=15)', () => {
  const teStr = '1.34, 3.32, 5.30, 7.28, 9.26, 11.24';
  const { teSec } = parseEchoTimesMs(teStr);
  const f0 = 123.251256;
  const rng = makeRng(2026);
  const count = 400;

  for (const [trueW, trueF, targetPct] of [
    [1000, 0, 0],
    [0, 1000, 100],
  ]) {
    const voxels = Array.from({ length: count }, () => ({
      w: trueW,
      f: trueF,
      r2: 35,
      psi: 20,
      phi0: 0.7,
      noiseSd: 1000 / 15,
      rng,
    }));
    const { mag, phase } = synthComplexGrid(voxels, teSec, f0, 'ismrm-6peak', 1);

    const signedRes = analyzeDixonFat({
      mode: 'multi-echo-complex',
      primaryData: mag,
      secondaryData: phase,
      dims: [20, 20, 1],
      expectedFrames: 6,
      echoTimesMs: teStr,
      imagingFrequencyMHz: f0,
      phaseSign: '+1',
      phaseUnits: 'radians',
      complexEstimator: 'signed-unbiased',
      spatialSmoothness: 0,
      minExplainedEnergy: 0.85,
      minSnr: 4,
    });
    const nnRes = analyzeDixonFat({
      mode: 'multi-echo-complex',
      primaryData: mag,
      secondaryData: phase,
      dims: [20, 20, 1],
      expectedFrames: 6,
      echoTimesMs: teStr,
      imagingFrequencyMHz: f0,
      phaseSign: '+1',
      phaseUnits: 'radians',
      complexEstimator: 'non-negative',
      spatialSmoothness: 0,
      minExplainedEnergy: 0.85,
      minSnr: 4,
    });

    const signedMean = signedRes.wholeSummary.fatFraction.mean;
    const signedMed = signedRes.wholeSummary.fatFraction.median;
    const nnMean = nnRes.wholeSummary.fatFraction.mean;
    assert.ok(Math.abs(signedMed - targetPct) < 0.6, `signed median at ${targetPct}% was ${signedMed.toFixed(2)}%`);
    assert.ok(Math.abs(signedMean - targetPct) < 2.0, `signed mean at ${targetPct}% was ${signedMean.toFixed(2)}%`);
    if (targetPct === 0) {
      assert.ok(nnMean > signedMean + 1.0, `expected NN (${nnMean.toFixed(2)}%) to show positive boundary bias vs signed (${signedMean.toFixed(2)}%)`);
    } else {
      assert.ok(nnMean < signedMean - 1.0, `expected NN (${nnMean.toFixed(2)}%) to show negative boundary bias vs signed (${signedMean.toFixed(2)}%)`);
    }
  }
});

test('Dual explained-energy and SNR gate rejects pure complex Gaussian noise voxels', () => {
  const teStr = '1.34, 3.32, 5.30, 7.28, 9.26, 11.24';
  const { teSec } = parseEchoTimesMs(teStr);
  const f0 = 123.251256;
  const rng = makeRng(777);
  const N = 200;
  const E = teSec.length;
  const mag = new Float32Array(N * E);
  const phase = new Float32Array(N * E);
  for (let i = 0; i < N; i++) {
    for (let e = 0; e < E; e++) {
      const re = rng.normal() * 10;
      const im = rng.normal() * 10;
      mag[e * N + i] = Math.hypot(re, im);
      phase[e * N + i] = Math.atan2(im, re);
    }
  }
  const res = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: mag,
    secondaryData: phase,
    dims: [20, 10, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    spatialSmoothness: 0,
    maskThresholdPct: 0,
    minExplainedEnergy: 0.9,
    minSnr: 5.0,
  });
  assert.ok(
    res.diagnostics.validVoxels <= 3,
    `expected nearly all pure-noise voxels rejected, got ${res.diagnostics.validVoxels}/${N}`,
  );
});

test('Spatial B0 regularization handles 200->300 Hz ramp without wrap swaps and suppresses noisy swaps', () => {
  const teStr = '1.34, 3.32, 5.30, 7.28, 9.26, 11.24';
  const { teSec } = parseEchoTimesMs(teStr);
  const f0 = 123.251256;

  // 1. Smooth pure-water 200 -> 300 Hz ramp across X (physics range ±350 Hz, no wrap artifact)
  const nx = 20;
  const ny = 6;
  const nz = 2;
  const rampVoxels = [];
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const psi = 200 + (100 * x) / (nx - 1);
        rampVoxels.push({ w: 1000, f: 0, r2: 30, psi, phi0: 0.5 });
      }
    }
  }
  const ramp = synthComplexGrid(rampVoxels, teSec, f0, 'ismrm-6peak', 1);
  const rampRes = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: ramp.mag,
    secondaryData: ramp.phase,
    dims: [nx, ny, nz],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    maxOffResonanceHz: 350,
    spatialSmoothness: 0.05,
  });
  let rampSwaps = 0;
  for (let i = 0; i < rampVoxels.length; i++) {
    if (rampRes.maps.fatFractionMap[i] > 20) rampSwaps++;
  }
  assert.equal(rampSwaps, 0, `expected 0 wrap-contour swaps on 200->300 Hz ramp, got ${rampSwaps}`);

  // 2. Noisy fat slab (SNR = 8): spatial coarse-to-fine + ICM reduces swap rate vs unregularized lambda = 0
  const rng = makeRng(999);
  const slabVoxels = [];
  for (let z = 0; z < 4; z++) {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        slabVoxels.push({ w: 50, f: 950, r2: 50, psi: 25, phi0: -0.4, noiseSd: 1000 / 8, rng });
      }
    }
  }
  const slab = synthComplexGrid(slabVoxels, teSec, f0, 'ismrm-6peak', 1);
  const unreg = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: slab.mag,
    secondaryData: slab.phase,
    dims: [8, 8, 4],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    spatialSmoothness: 0,
    minExplainedEnergy: 0.7,
    minSnr: 3,
  });
  const reg = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: slab.mag,
    secondaryData: slab.phase,
    dims: [8, 8, 4],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    spatialSmoothness: 0.05,
    minExplainedEnergy: 0.7,
    minSnr: 3,
  });
  let unregSwaps = 0;
  let regSwaps = 0;
  for (let i = 0; i < slabVoxels.length; i++) {
    if (unreg.maps.validMask[i] && unreg.maps.fatFractionMap[i] < 50) unregSwaps++;
    if (reg.maps.validMask[i] && reg.maps.fatFractionMap[i] < 50) regSwaps++;
  }
  assert.ok(regSwaps <= unregSwaps, `expected ICM swaps (${regSwaps}) <= unregularized swaps (${unregSwaps})`);
  assert.ok(regSwaps <= 5, `expected almost no swaps with coarse-to-fine ICM on SNR=8 slab, got ${regSwaps}`);
});

test('Magnitude-only multi-echo recovery, branch-gap diagnostics, and single-peak full-range guard', () => {
  const teStr = '1.34, 3.32, 5.30, 7.28, 9.26, 11.24';
  const { teSec } = parseEchoTimesMs(teStr);
  const f0 = 123.251256;
  const cases = [
    { w: 950, f: 50, r2: 30, psi: 0 },
    { w: 750, f: 250, r2: 50, psi: 0 },
    { w: 200, f: 800, r2: 80, psi: 0 },
    { w: 50, f: 950, r2: 40, psi: 0 },
  ];
  const { mag } = synthComplexGrid(cases, teSec, f0, 'ismrm-6peak', 1);

  // Single-peak + full-range MUST throw identifiability error
  assert.throws(
    () =>
      analyzeDixonFat({
        mode: 'multi-echo-mag',
        primaryData: mag,
        dims: [4, 1, 1],
        expectedFrames: 6,
        echoTimesMs: teStr,
        imagingFrequencyMHz: f0,
        fatSpectrum: 'single-peak',
        fatDominance: 'full-range',
      }),
    /unidentifiable/i,
  );

  // Full-range with ISMRM 6-peak recovers both water-dominant and fat-dominant noiseless voxels
  const fullRes = analyzeDixonFat({
    mode: 'multi-echo-mag',
    primaryData: mag,
    dims: [4, 1, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    fatSpectrum: 'ismrm-6peak',
    fatDominance: 'full-range',
    maskThresholdPct: 1,
  });
  assert.equal(fullRes.diagnostics.validVoxels, 4);
  const expected = [5, 25, 80, 95];
  for (let i = 0; i < 4; i++) {
    assert.ok(
      Math.abs(fullRes.maps.fatFractionMap[i] - expected[i]) < 0.15,
      `mag full-range case ${i}: ${fullRes.maps.fatFractionMap[i]} vs ${expected[i]}`,
    );
  }

  // Water-dominant constraint on pure-fat voxels reports altBranchPreferredFraction > 0.5
  const fatOnly = synthComplexGrid(
    Array.from({ length: 6 }, () => ({ w: 50, f: 950, r2: 60, psi: 0 })),
    teSec,
    f0,
    'ismrm-6peak',
    1,
  );
  const wConstrained = analyzeDixonFat({
    mode: 'multi-echo-mag',
    primaryData: fatOnly.mag,
    dims: [6, 1, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    fatSpectrum: 'ismrm-6peak',
    fatDominance: 'water-dominant',
    maskThresholdPct: 1,
    minExplainedEnergy: 0.5,
    minSnr: 1,
  });
  assert.ok(wConstrained.diagnostics.altBranchPreferredFraction > 0.5);
});

test('Dixon Water/Fat pair mode validation, exact SFF, and swapped-input warning', () => {
  const w = new Float32Array([1000, 750, 200, 0, 0]);
  const f = new Float32Array([0, 250, 800, 1000, 0]);
  const res = analyzeDixonFat({
    mode: 'dixon-pair',
    primaryData: w,
    secondaryData: f,
    dims: [5, 1, 1],
    expectedFrames: 1,
    maskThresholdPct: 0,
  });
  assert.equal(res.diagnostics.validVoxels, 4);
  assert.equal(res.maps.validMask[4], 0); // W=0, F=0 invalid
  assert.ok(Math.abs(res.maps.fatFractionMap[0] - 0) < 1e-5);
  assert.ok(Math.abs(res.maps.fatFractionMap[1] - 25) < 1e-5);
  assert.ok(Math.abs(res.maps.fatFractionMap[2] - 80) < 1e-5);
  assert.ok(Math.abs(res.maps.fatFractionMap[3] - 100) < 1e-5);

  // Rejects >1% negative in-mask voxels
  const negW = new Float32Array([-50, 100, 100, 100]);
  const posF = new Float32Array([50, 100, 100, 100]);
  assert.throws(
    () =>
      analyzeDixonFat({
        mode: 'dixon-pair',
        primaryData: negW,
        secondaryData: posF,
        dims: [4, 1, 1],
        maskThresholdPct: 0,
      }),
    /negative in-mask voxels/,
  );

  // Rejects 4D input passed to dixon-pair
  assert.throws(
    () =>
      analyzeDixonFat({
        mode: 'dixon-pair',
        primaryData: w,
        secondaryData: f,
        dims: [5, 1, 1],
        expectedFrames: 6,
      }),
    /expects 3D volumes/,
  );

  // Emits swapped-input warning when median SFF > 50%
  const fatDom = analyzeDixonFat({
    mode: 'dixon-pair',
    primaryData: new Float32Array([100, 150, 200, 250]),
    secondaryData: new Float32Array([900, 850, 800, 750]),
    dims: [4, 1, 1],
    maskThresholdPct: 0,
  });
  assert.ok(fatDom.diagnostics.warnings.some((msg) => /swapped/i.test(msg)));
});

test('Overflow safety at 1e38 intensities and 8-corner affine alignment check', () => {
  const teStr = '1.34, 3.32, 5.30, 7.28, 9.26, 11.24';
  const { teSec } = parseEchoTimesMs(teStr);
  const f0 = 123.251256;
  const extreme = synthComplexGrid(
    [
      { w: 7e37, f: 3e37, r2: 40, psi: 15, phi0: 0.2 },
      { w: 2e37, f: 8e37, r2: 60, psi: -30, phi0: -0.5 },
    ],
    teSec,
    f0,
    'ismrm-6peak',
    1,
  );
  const res = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: extreme.mag,
    secondaryData: extreme.phase,
    dims: [2, 1, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    spatialSmoothness: 0.05,
    maskThresholdPct: 0,
  });
  assert.equal(res.diagnostics.validVoxels, 2);
  assert.ok(Number.isFinite(res.maps.fatFractionMap[0]) && Math.abs(res.maps.fatFractionMap[0] - 30) < 0.2);
  assert.ok(Number.isFinite(res.maps.fatFractionMap[1]) && Math.abs(res.maps.fatFractionMap[1] - 80) < 0.2);

  // 8-corner check rejects 0.009 rad rotation on a 256x256x10 1mm grid (corner displacement ~3.25 mm)
  const theta = 0.009;
  const gridA = {
    dims: [256, 256, 10],
    affine: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ],
  };
  const gridB = {
    dims: [256, 256, 10],
    affine: [
      [Math.cos(theta), -Math.sin(theta), 0, 0],
      [Math.sin(theta), Math.cos(theta), 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ],
  };
  assert.throws(() => checkGridAlignment(gridA, gridB, 'phase volume', 0.5), /not spatially aligned/);
  assert.doesNotThrow(() => checkGridAlignment(gridA, gridA, 'phase volume', 0.5));
});

test('Regression: 10% FF auto phase sign, Float32 overflow rejection, bound R2* refinement, and steep-gradient B0', () => {
  const teStr = '1.34, 3.32, 5.30, 7.28, 9.26, 11.24';
  const { teSec } = parseEchoTimesMs(teStr);
  const f0 = 123.251256;

  // 1. Sol B1: 10% FF noiseless 6-peak auto phase sign MUST choose +1 and recover 10.00%
  const lowFat = synthComplexGrid([{ w: 900, f: 100, r2: 40, psi: 23, phi0: 0.4 }], teSec, f0, 'ismrm-6peak', 1);
  const lowFatRes = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: lowFat.mag,
    secondaryData: lowFat.phase,
    dims: [1, 1, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: 'auto',
    phaseUnits: 'radians',
    spatialSmoothness: 0,
    maskThresholdPct: 0,
  });
  assert.equal(lowFatRes.phaseSign.detectedSign, 1);
  assert.ok(Math.abs(lowFatRes.maps.fatFractionMap[0] - 10.0) < 0.05);

  // 1b. Conjugated full complex signal (ph -> -ph) with phaseSign=-1 preserves exact positive psi & FF
  const negPhase = new Float32Array(lowFat.phase.length);
  for (let i = 0; i < negPhase.length; i++) negPhase[i] = -lowFat.phase[i];
  const conjRes = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: lowFat.mag,
    secondaryData: negPhase,
    dims: [1, 1, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: 'auto',
    phaseUnits: 'radians',
    spatialSmoothness: 0,
    maskThresholdPct: 0,
  });
  assert.equal(conjRes.phaseSign.detectedSign, -1);
  assert.ok(Math.abs(conjRes.maps.fatFractionMap[0] - 10.0) < 0.05);
  assert.ok(Math.abs(conjRes.maps.offResonanceMap[0] - 23.0) < 0.1);

  // 1c. Ambiguous pure-water signal throws under phaseSign='auto' instead of silently guessing
  const pureWater = synthComplexGrid([{ w: 1000, f: 0, r2: 30, psi: 10, phi0: 0.2 }], teSec, f0, 'ismrm-6peak', 1);
  assert.throws(
    () =>
      analyzeDixonFat({
        mode: 'multi-echo-complex',
        primaryData: pureWater.mag,
        secondaryData: pureWater.phase,
        dims: [1, 1, 1],
        expectedFrames: 6,
        echoTimesMs: teStr,
        imagingFrequencyMHz: f0,
        phaseSign: 'auto',
        phaseUnits: 'radians',
        spatialSmoothness: 0,
        maskThresholdPct: 0,
      }),
    /ambiguous/i,
  );

  // 2. Sol B3: Float32 overflow in extrapolated W0 at R2*=300 s^-1 must NOT mark validMask=1 or emit Infinity
  const overflow = synthComplexGrid([{ w: 4e38, f: 0, r2: 300, psi: 0, phi0: 0 }], teSec, f0, 'ismrm-6peak', 1);
  // Note: echo 1 is 4e38 * exp(-0.402) ≈ 2.676e38 (finite Float32!), while W0 = 4e38 > FLT_MAX!
  for (const mode of ['multi-echo-complex', 'multi-echo-mag']) {
    const ovRes = analyzeDixonFat({
      mode,
      primaryData: overflow.mag,
      secondaryData: mode === 'multi-echo-complex' ? overflow.phase : null,
      dims: [1, 1, 1],
      expectedFrames: 6,
      echoTimesMs: teStr,
      imagingFrequencyMHz: f0,
      phaseSign: '+1',
      phaseUnits: 'radians',
      fatDominance: 'water-dominant',
      spatialSmoothness: 0,
      maskThresholdPct: 0,
    });
    assert.equal(ovRes.maps.validMask[0], 0, `${mode} must mark Float32-overflowing voxel invalid`);
    assert.ok(Number.isFinite(ovRes.maps.waterMap[0]), `${mode} waterMap must remain finite`);
    assert.ok(ovRes.diagnostics.float32OverflowRejected >= 1);
  }

  // 3. Opus I2: Magnitude mode at eta=0 bound optimizes R2* accurately along the face
  const boundWater = synthComplexGrid([{ w: 1000, f: 0, r2: 85.2, psi: 0 }], teSec, f0, 'ismrm-6peak', 1);
  const bwRes = analyzeDixonFat({
    mode: 'multi-echo-mag',
    primaryData: boundWater.mag,
    dims: [1, 1, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    fatDominance: 'full-range',
    maskThresholdPct: 0,
  });
  assert.equal(bwRes.maps.validMask[0], 1);
  assert.ok(Math.abs(bwRes.maps.r2StarMap[0] - 85.2) < 0.2, `expected R2* ≈ 85.2, got ${bwRes.maps.r2StarMap[0]}`);
  assert.equal(bwRes.diagnostics.unconvergedVoxels, 0);

  // 4. Sol I2: All-in-phase single-peak schedule rejected in magnitude mode
  const inPhasePeriodMs = 1000 / (3.4 * f0); // ~2.3863 ms
  const inPhaseTes = [1, 2, 3, 4, 5, 6].map((k) => (k * inPhasePeriodMs).toFixed(4)).join(', ');
  const inPhaseSig = new Float32Array(6).fill(100);
  assert.throws(
    () =>
      analyzeDixonFat({
        mode: 'multi-echo-mag',
        primaryData: inPhaseSig,
        dims: [1, 1, 1],
        expectedFrames: 6,
        echoTimesMs: inPhaseTes,
        imagingFrequencyMHz: f0,
        fatSpectrum: 'single-peak',
        fatDominance: 'water-dominant',
        maskThresholdPct: 0,
      }),
    /ill-conditioned/i,
  );

  // 5. Opus I3: Mixed-tissue steep-gradient ±250 Hz SNR=25 3T phantom at default lambda=0.005 (<0.5% swaps)
  const rng = makeRng(1234);
  const nx = 24;
  const ny = 24;
  const nz = 2;
  const steepVoxels = [];
  const trueFf = [];
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const dx = (x - 11.5) / 11.5;
        const dy = (y - 11.5) / 11.5;
        const isFat = dx * dx + dy * dy > 0.45;
        const f = isFat ? 900 : 100;
        trueFf.push(isFat ? 90 : 10);
        steepVoxels.push({ w: 1000 - f, f, r2: isFat ? 60 : 35, psi: 250 * dx, phi0: 0.5, noiseSd: 1000 / 25, rng });
      }
    }
  }
  const steep = synthComplexGrid(steepVoxels, teSec, f0, 'ismrm-6peak', 1);
  const steepRes = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: steep.mag,
    secondaryData: steep.phase,
    dims: [nx, ny, nz],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    spatialSmoothness: 0.005,
  });
  let steepSwaps = 0;
  for (let i = 0; i < trueFf.length; i++) {
    if (steepRes.maps.validMask[i] && Math.abs(steepRes.maps.fatFractionMap[i] - trueFf[i]) > 35) steepSwaps++;
  }
  assert.ok(steepSwaps / steepRes.diagnostics.validVoxels < 0.01, `steep-gradient swaps too high: ${steepSwaps}`);
});

test('Uniform-TE Nyquist bound clamps oversized maxOffResonanceHz cleanly with informational note and no wrap warning', () => {
  const teStr = '1.34, 3.32, 5.30, 7.28, 9.26, 11.24'; // uniform ΔTE = 1.98 ms -> Nyquist = 252.525 Hz
  const uniformTiming = parseEchoTimesMs(teStr);
  const clamped = resolveOffResonanceBound(300, uniformTiming);
  assert.equal(clamped.clamped, true);
  assert.equal(clamped.requestedHz, 300);
  assert.ok(Math.abs(clamped.effectiveHz - 500 / 1.98) < 1e-6);
  assert.ok(Math.abs(clamped.aliasPeriodHz - 1000 / 1.98) < 1e-6);

  const within = resolveOffResonanceBound(200, uniformTiming);
  assert.equal(within.clamped, false);
  assert.equal(within.effectiveHz, 200);

  const irregularTiming = parseEchoTimesMs('1.25, 2.95, 4.80, 6.75, 9.10, 11.65');
  const nonUniform = resolveOffResonanceBound(300, irregularTiming);
  assert.equal(nonUniform.clamped, false);
  assert.equal(nonUniform.nyquistHz, null);

  // Full complex solve with default 300 Hz on uniform ΔTE = 1.98 ms clamps to ±252.5 Hz without emitting a wrap warning
  const f0 = 123.251;
  const voxels = [
    { w: 850, f: 150, r2: 45, psi: 18, phi0: 0.4 },
    { w: 120, f: 880, r2: 60, psi: -35, phi0: -0.9 },
  ];
  const { mag, phase } = synthComplexGrid(voxels, uniformTiming.teSec, f0, 'ismrm-6peak', 1);
  const res = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: mag,
    secondaryData: phase,
    dims: [2, 1, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: 'auto',
    phaseUnits: 'radians',
    maxOffResonanceHz: 300,
    spatialSmoothness: 0.005,
    maskThresholdPct: 1,
  });
  assert.equal(res.phaseSign.detectedSign, 1);
  assert.equal(res.diagnostics.offResonanceClamped, true);
  assert.ok(Math.abs(res.diagnostics.effectiveMaxOffResonanceHz - 500 / 1.98) < 1e-6);
  assert.deepEqual(res.diagnostics.warnings, []);
  assert.ok(res.diagnostics.notes.some((msg) => /Nyquist/i.test(msg) && /252\.5 Hz/.test(msg) && /wrapped modulo/i.test(msg)));
  assert.ok(Math.abs(res.maps.fatFractionMap[0] - 15) < 0.05);
  assert.ok(Math.abs(res.maps.fatFractionMap[1] - 88) < 0.05);
  assert.ok(Math.abs(res.maps.offResonanceMap[0] - 18) < 0.15);
  assert.ok(Math.abs(res.maps.offResonanceMap[1] - (-35)) < 0.15);
});

test('Periodic refinement recovers exact FF and wrapped psi across ±Nyquist boundary without bound clipping', () => {
  const f0 = 123.251256;
  const schedules = [
    { teStr: '1.00, 3.00, 5.00, 7.00, 9.00, 11.00', aliasPeriodHz: 500.0, nyquistHz: 250.0 },
    { teStr: '1.34, 3.32, 5.30, 7.28, 9.26, 11.24', aliasPeriodHz: 1000.0 / 1.98, nyquistHz: 500.0 / 1.98 },
  ];
  const boundaryPsis = [246, 248, 249, 250, -246, -256];
  const fatFractions = [15, 25];

  for (const sched of schedules) {
    const { teSec } = parseEchoTimesMs(sched.teStr);
    const voxels = [];
    for (const ffPct of fatFractions) {
      for (const psi of boundaryPsis) {
        voxels.push({ w: 1000 - ffPct * 10, f: ffPct * 10, r2: 45, psi, phi0: 0.4 });
      }
    }
    const { mag, phase } = synthComplexGrid(voxels, teSec, f0, 'ismrm-6peak', 1);
    const res = analyzeDixonFat({
      mode: 'multi-echo-complex',
      primaryData: mag,
      secondaryData: phase,
      dims: [voxels.length, 1, 1],
      expectedFrames: 6,
      echoTimesMs: sched.teStr,
      imagingFrequencyMHz: f0,
      phaseSign: 'auto',
      phaseUnits: 'radians',
      maxOffResonanceHz: 300,
      spatialSmoothness: 0,
      maskThresholdPct: 1,
    });

    assert.equal(res.phaseSign.detectedSign, 1);
    assert.equal(res.diagnostics.validVoxels, voxels.length);
    assert.equal(res.diagnostics.periodicOffResonanceWrap, true);
    assert.equal(res.diagnostics.psiBoundHits, 0, 'periodic boundary wraps must not count as clipped psiBoundHits');
    assert.ok(res.diagnostics.notes.some((msg) => /wrapped modulo/i.test(msg)));

    for (let i = 0; i < voxels.length; i++) {
      const trueFf = (100 * voxels[i].f) / (voxels[i].w + voxels[i].f);
      const rawWrapped =
        ((((voxels[i].psi + sched.nyquistHz) % sched.aliasPeriodHz) + sched.aliasPeriodHz) % sched.aliasPeriodHz) -
        sched.nyquistHz;
      const expectedPsi = rawWrapped <= -sched.nyquistHz + 1e-12 ? sched.nyquistHz : rawWrapped;
      const gotFf = res.maps.fatFractionMap[i];
      const gotR2 = res.maps.r2StarMap[i];
      const gotPsi = res.maps.offResonanceMap[i];
      assert.ok(
        Math.abs(gotFf - trueFf) < 0.05,
        `TE=${sched.teStr} psi=${voxels[i].psi} Hz: FF=${gotFf.toFixed(4)}% vs ${trueFf}%`,
      );
      assert.ok(Math.abs(gotR2 - 45) < 0.25, `TE=${sched.teStr} psi=${voxels[i].psi} Hz: R2*=${gotR2} vs 45`);
      assert.ok(
        gotPsi > -sched.nyquistHz - 1e-4 && gotPsi <= sched.nyquistHz + 1e-4,
        `wrapped psi=${gotPsi} outside (-${sched.nyquistHz}, +${sched.nyquistHz}]`,
      );
      let dPsi = gotPsi - expectedPsi;
      dPsi -= sched.aliasPeriodHz * Math.round(dPsi / sched.aliasPeriodHz);
      assert.ok(Math.abs(dPsi) < 0.1, `TE=${sched.teStr} psi=${voxels[i].psi} Hz: got ${gotPsi} vs ${expectedPsi}`);
    }
  }
});

test('Exact-Nyquist maxOffResonanceHz request keeps periodic ICM wrapping active for adjacent +240/-240 Hz voxels', () => {
  const teStr = '1.00, 3.00, 5.00, 7.00, 9.00, 11.00'; // uniform ΔTE = 2.0 ms -> Nyquist = 250 Hz
  const timing = parseEchoTimesMs(teStr);
  const exactBound = resolveOffResonanceBound(250, timing);
  assert.equal(exactBound.clamped, false);
  assert.equal(exactBound.periodic, true);
  assert.equal(exactBound.effectiveHz, 250);

  const f0 = 123.251256;
  const voxels = [
    { w: 850, f: 150, r2: 40, psi: 240, phi0: 0.3 },
    { w: 850, f: 150, r2: 40, psi: -240, phi0: 0.3 },
  ];
  const { mag, phase } = synthComplexGrid(voxels, timing.teSec, f0, 'ismrm-6peak', 1);
  const res = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: mag,
    secondaryData: phase,
    dims: [2, 1, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    maxOffResonanceHz: 250,
    spatialSmoothness: 0.05,
    maskThresholdPct: 1,
  });

  assert.equal(res.diagnostics.validVoxels, 2);
  assert.equal(res.diagnostics.periodicOffResonanceWrap, true);
  assert.equal(res.diagnostics.psiBoundHits, 0);
  assert.ok(Math.abs(res.maps.fatFractionMap[0] - 15) < 0.05, `voxel 0 FF=${res.maps.fatFractionMap[0]} vs 15`);
  assert.ok(Math.abs(res.maps.fatFractionMap[1] - 15) < 0.05, `voxel 1 FF=${res.maps.fatFractionMap[1]} vs 15`);
  assert.ok(Math.abs(res.maps.offResonanceMap[0] - 240) < 0.15);
  assert.ok(Math.abs(res.maps.offResonanceMap[1] - (-240)) < 0.15);

  // Smooth 200 -> 300 Hz ramp at 15% FF across exact Nyquist boundary stays completely swap-free
  const nx = 21;
  const ny = 4;
  const nz = 2;
  const rampVoxels = [];
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const psi = 200 + 5 * x;
        rampVoxels.push({ w: 850, f: 150, r2: 40, psi, phi0: 0.5 });
      }
    }
  }
  const ramp = synthComplexGrid(rampVoxels, timing.teSec, f0, 'ismrm-6peak', 1);
  const rampRes = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: ramp.mag,
    secondaryData: ramp.phase,
    dims: [nx, ny, nz],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    maxOffResonanceHz: 300,
    spatialSmoothness: 0.05,
    maskThresholdPct: 1,
  });
  assert.equal(rampRes.diagnostics.validVoxels, rampVoxels.length);
  assert.equal(rampRes.diagnostics.psiBoundHits, 0);
  let maxFfErr = 0;
  for (let i = 0; i < rampVoxels.length; i++) {
    const err = Math.abs(rampRes.maps.fatFractionMap[i] - 15);
    if (err > maxFfErr) maxFfErr = err;
  }
  assert.ok(maxFfErr < 0.05, `200..300 Hz ramp max |dFF| = ${maxFfErr.toFixed(4)}%`);
});

test('Slightly non-uniform echo spacing disables periodic wrapping and recovers exact 240 Hz / 92% FF', () => {
  const slightlyNonUniform = '1, 3.25, 5.502, 7.754, 10.006, 12.258'; // 0.09% step difference (2.25 vs 2.252 ms)
  const timing = parseEchoTimesMs(slightlyNonUniform);
  assert.equal(timing.isUniform, false, '0.09% non-uniform echo spacing must not be marked uniform');

  const bound = resolveOffResonanceBound(300, timing);
  assert.equal(bound.clamped, false);
  assert.equal(bound.periodic, false);
  assert.equal(bound.effectiveHz, 300);

  // Genuinely uniform clinical schedules remain strictly uniform and periodic
  for (const uniformStr of ['2.38, 4.36, 6.34, 8.32, 10.30, 12.28', '1, 3, 5, 7, 9, 11']) {
    const uTiming = parseEchoTimesMs(uniformStr);
    assert.equal(uTiming.isUniform, true, `${uniformStr} must remain uniform`);
    assert.equal(resolveOffResonanceBound(300, uTiming).periodic, true);
  }

  // Noiseless 240 Hz, 92% FF voxel must recover exact 240 Hz and 92% FF (not wrapped -204.13 Hz / 92.26%)
  const f0 = 123.251256;
  const voxels = [{ w: 80, f: 920, r2: 40, psi: 240, phi0: 0.4 }];
  const { mag, phase } = synthComplexGrid(voxels, timing.teSec, f0, 'ismrm-6peak', 1);
  const res = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: mag,
    secondaryData: phase,
    dims: [1, 1, 1],
    expectedFrames: 6,
    echoTimesMs: slightlyNonUniform,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    maxOffResonanceHz: 300,
    spatialSmoothness: 0,
    maskThresholdPct: 0,
  });

  assert.equal(res.diagnostics.validVoxels, 1);
  assert.equal(res.diagnostics.periodicOffResonanceWrap, false);
  assert.equal(res.diagnostics.offResonanceClamped, false);
  assert.ok(
    Math.abs(res.maps.fatFractionMap[0] - 92.0) < 0.05,
    `expected 92.0% FF, got ${res.maps.fatFractionMap[0].toFixed(4)}%`,
  );
  assert.ok(
    Math.abs(res.maps.offResonanceMap[0] - 240.0) < 0.1,
    `expected 240.0 Hz, got ${res.maps.offResonanceMap[0].toFixed(4)} Hz`,
  );
});

test('Periodic off-resonance summary statistics use circular wrapping around the Nyquist seam', () => {
  // Direct circular summary on identical Nyquist-seam values [-250, +250] modulo 500 Hz
  const seam = summarizePeriodicDistribution([-250, 250], 500);
  assert.equal(seam.count, 2);
  assert.ok(Math.abs(Math.abs(seam.median) - 250) < 1e-9, `expected ±250 Hz median, got ${seam.median}`);
  assert.ok(Math.abs(Math.abs(seam.mean) - 250) < 1e-9, `expected ±250 Hz mean, got ${seam.mean}`);
  assert.ok(seam.iqr < 1e-9, `expected 0 Hz IQR, got ${seam.iqr}`);
  assert.ok(seam.sd < 1e-6, `expected 0 Hz SD, got ${seam.sd}`);

  // Unimodal cluster far from the wrap seam matches linear statistics seamlessly
  const interior = summarizePeriodicDistribution([10, 13, 16, 19], 500);
  assert.ok(Math.abs(interior.median - 14.5) < 1e-9);
  assert.ok(Math.abs(interior.mean - 14.5) < 1e-3);
  assert.ok(Math.abs(interior.iqr - 4.5) < 1e-9);
  assert.ok(Math.abs(interior.sd - Math.sqrt(15)) < 1e-9);

  // End-to-end analyzeDixonFat on two noiseless 250 Hz voxels (periodic alias period = 500 Hz)
  const teStr = '1, 3, 5, 7, 9, 11';
  const timing = parseEchoTimesMs(teStr);
  const f0 = 123.251256;
  const voxels = [
    { w: 800, f: 200, r2: 40, psi: 250, phi0: 0.3 },
    { w: 800, f: 200, r2: 40, psi: -250, phi0: 0.3 },
  ];
  const { mag, phase } = synthComplexGrid(voxels, timing.teSec, f0, 'ismrm-6peak', 1);
  const res = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: mag,
    secondaryData: phase,
    dims: [2, 1, 1],
    expectedFrames: 6,
    labels: new Uint8Array([1, 1]),
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    maxOffResonanceHz: 300,
    spatialSmoothness: 0,
    maskThresholdPct: 0,
  });

  assert.equal(res.diagnostics.periodicOffResonanceWrap, true);
  assert.equal(res.diagnostics.validVoxels, 2);
  for (const summary of [res.wholeSummary.offResonanceHz, res.roiSummaries[0].offResonanceHz]) {
    assert.ok(
      Math.abs(Math.abs(summary.median) - 250) < 0.05,
      `expected circular median ≈ ±250 Hz, got ${summary.median}`,
    );
    assert.ok(summary.sd < 1e-4, `expected circular SD < 1e-4 Hz, got ${summary.sd}`);
    assert.ok(summary.iqr < 1e-4, `expected circular IQR < 1e-4 Hz, got ${summary.iqr}`);
  }

  // Also verify seam-straddling [+249.5, -249.5] Hz (true separation = 1.0 Hz, not 499 Hz!)
  const straddle = synthComplexGrid(
    [
      { w: 800, f: 200, r2: 40, psi: 249.5, phi0: 0.3 },
      { w: 800, f: 200, r2: 40, psi: -249.5, phi0: 0.3 },
    ],
    timing.teSec,
    f0,
    'ismrm-6peak',
    1,
  );
  const straddleRes = analyzeDixonFat({
    mode: 'multi-echo-complex',
    primaryData: straddle.mag,
    secondaryData: straddle.phase,
    dims: [2, 1, 1],
    expectedFrames: 6,
    echoTimesMs: teStr,
    imagingFrequencyMHz: f0,
    phaseSign: '+1',
    phaseUnits: 'radians',
    maxOffResonanceHz: 300,
    spatialSmoothness: 0,
    maskThresholdPct: 0,
  });
  const sB0 = straddleRes.wholeSummary.offResonanceHz;
  assert.ok(Math.abs(Math.abs(sB0.median) - 250) < 0.1, `straddle circular median=${sB0.median}`);
  assert.ok(Math.abs(sB0.sd - Math.SQRT1_2) < 0.1, `straddle circular SD=${sB0.sd} vs ${Math.SQRT1_2}`);
});

test('parseEchoTimesMs refuses echo times entered in seconds (< 0.1 ms max TE) while accepting bone UTE and GRE ms', () => {
  assert.throws(
    () => parseEchoTimesMs('0.00127, 0.00233, 0.0033, 0.0044, 0.0055, 0.0066'),
    /seconds rather than milliseconds/i,
  );
  const ute = parseEchoTimesMs('0.03, 0.15, 0.30, 0.45');
  assert.equal(ute.count, 4);
  const valid = parseEchoTimesMs('1.27, 2.33, 3.30, 4.40, 5.50, 6.60');
  assert.equal(valid.count, 6);
});
