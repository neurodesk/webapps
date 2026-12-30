import assert from "node:assert/strict";
import test from "node:test";
import { fft, fastCorrelate, PreparedCorrelator } from "../src/engine/fft.js";
import { NoncausalFilter, corrNormalize, detrend, stdNormalize } from "../src/engine/filter.js";
import { doResample, FastResampler, timeShift } from "../src/engine/resample.js";
import { fitSimilarityPeak } from "../src/engine/fit.js";
import { runRapidtide } from "../src/engine/pipeline.js";

function pearson(a, b) {
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < a.length; i += 1) {
    ma += a[i];
    mb += b[i];
  }
  ma /= a.length;
  mb /= b.length;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const da = a[i] - ma;
    const db = b[i] - mb;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  return sab / Math.sqrt(saa * sbb);
}

test("FFT round-trip is exact for both radix-2 and arbitrary lengths", () => {
  for (const n of [64, 75, 120, 237]) {
    const orig = Float64Array.from({ length: n }, (_, i) => Math.sin(0.3 * i) + 0.4 * Math.cos(1.1 * i));
    const re = Float64Array.from(orig);
    const im = new Float64Array(n);
    fft(re, im, false);
    fft(re, im, true);
    let maxErr = 0;
    for (let i = 0; i < n; i += 1) {
      maxErr = Math.max(maxErr, Math.abs(re[i] - orig[i]), Math.abs(im[i]));
    }
    assert.ok(maxErr < 1e-11, `FFT round-trip error ${maxErr} for length ${n}`);
  }
});

test("NoncausalFilter LFO bandpass preserves 0.05 Hz and attenuates 0.22 Hz and DC drift", () => {
  const fs = 0.5; // TR = 2.0 s
  const nt = 120;
  const inBand = new Float64Array(nt);
  const outBand = new Float64Array(nt);
  const mixed = new Float64Array(nt);
  for (let t = 0; t < nt; t += 1) {
    const sec = t / fs;
    inBand[t] = Math.sin(2 * Math.PI * 0.05 * sec);
    outBand[t] = 2.0 + 0.01 * sec + Math.sin(2 * Math.PI * 0.22 * sec);
    mixed[t] = inBand[t] + outBand[t];
  }
  const pf = new NoncausalFilter({ filtertype: "lfo", padtime: 30, padtype: "reflect" });
  const filtered = pf.apply(fs, mixed);

  // Interior samples avoid edge transients and should recover the 0.05 Hz LFO cleanly
  const interiorA = filtered.subarray(15, nt - 15);
  const interiorB = inBand.subarray(15, nt - 15);
  assert.ok(pearson(interiorA, interiorB) > 0.995, "Passband LFO waveform should be preserved");

  // Pure out-of-band signal should be heavily attenuated
  const stopOnly = pf.apply(fs, outBand).subarray(15, nt - 15);
  const stopRms = Math.sqrt(stopOnly.reduce((acc, v) => acc + v * v, 0) / stopOnly.length);
  assert.ok(stopRms < 0.05, `Stopband RMS ${stopRms} should be < 0.05`);
});

test("Polynomial detrend removes cubic baseline drift while preserving zero-mean oscillation", () => {
  const n = 100;
  const osc = Float64Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * i) / 15));
  const drifted = Float64Array.from(osc, (v, i) => {
    const x = (i - n / 2) / (n / 2);
    return v + 1000 + 25 * x - 12 * x * x + 8 * x * x * x;
  });
  const cleaned = detrend(drifted, 3, true);
  assert.ok(pearson(cleaned, osc) > 0.99, "Detrended oscillation should match ground truth");
  const mean = cleaned.reduce((a, b) => a + b, 0) / n;
  assert.ok(Math.abs(mean) < 1e-10, "Demeaned detrend output should have zero mean");
});

test("timeShift and FastResampler recover fractional sub-TR delays accurately", () => {
  const tr = 2.0;
  const nt = 80;
  const tAxis = Float64Array.from({ length: nt }, (_, i) => i * tr);
  const sig = Float64Array.from(tAxis, (t) => Math.sin(2 * Math.PI * 0.04 * t) + 0.5 * Math.cos(2 * Math.PI * 0.09 * t));

  // Shift by +1.25 TR (+2.5 s) using FFT timeShift
  const delaySec = 2.5;
  const { shifted } = timeShift(sig, delaySec / tr, 20);
  const expected = Float64Array.from(tAxis, (t) => {
    const ts = t - delaySec;
    return Math.sin(2 * Math.PI * 0.04 * ts) + 0.5 * Math.cos(2 * Math.PI * 0.09 * ts);
  });
  assert.ok(pearson(shifted.subarray(15, nt - 15), expected.subarray(15, nt - 15)) > 0.999);

  // FastResampler continuous spline evaluation at t - delaySec
  const resampler = new FastResampler(tAxis, sig);
  const splineShifted = resampler.shiftedAt(tAxis, delaySec);
  assert.ok(pearson(splineShifted.subarray(15, nt - 15), expected.subarray(15, nt - 15)) > 0.998);
});

test("FFT cross-correlation + Gaussian and parabolic peak fits recover exact sub-sample lag", () => {
  const dt = 0.5;
  const n = 200;
  const trueLag = 3.25; // fractional multiple of dt=0.5
  const ref = new Float64Array(n);
  const delayed = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i * dt;
    ref[i] = Math.sin(2 * Math.PI * 0.04 * t) + 0.6 * Math.sin(2 * Math.PI * 0.085 * t + 0.7);
    const td = t - trueLag;
    delayed[i] = Math.sin(2 * Math.PI * 0.04 * td) + 0.6 * Math.sin(2 * Math.PI * 0.085 * td + 0.7);
  }

  const prepRef = corrNormalize(ref, 3, "hamming");
  const prepDel = corrNormalize(delayed, 3, "hamming");
  const fullLen = 2 * n - 1;
  const origin = Math.floor(fullLen / 2);
  const lagAxis = Float64Array.from({ length: fullLen }, (_, i) => (i - origin) * dt);

  for (const weighting of ["None", "phat"]) {
    const cc = fastCorrelate(prepDel, prepRef, { weighting, zeropadding: -1 });
    const ccPrepared = new PreparedCorrelator(prepRef, { weighting, zeropadding: -1 }).correlate(prepDel);
    assert.equal(cc.length, ccPrepared.length);

    const gaussFit = fitSimilarityPeak(lagAxis, cc, { lagMin: -15, lagMax: 15, peakFitType: "gauss" });
    assert.equal(gaussFit.maskVal, 1);
    assert.ok(Math.abs(gaussFit.maxLag - trueLag) < 0.08, `${weighting} gauss lag=${gaussFit.maxLag}`);
    assert.ok(gaussFit.maxVal > 0.85, `${weighting} gauss peak r=${gaussFit.maxVal}`);

    const quadFit = fitSimilarityPeak(lagAxis, cc, { lagMin: -15, lagMax: 15, peakFitType: "quad" });
    assert.equal(quadFit.maskVal, 1);
    assert.ok(Math.abs(quadFit.maxLag - trueLag) < 0.15, `${weighting} quad lag=${quadFit.maxLag}`);
  }
});

test("Full runRapidtide recovers known 3D lag gradient and removes sLFO variance via GLM denoising", () => {
  const nx = 10;
  const ny = 10;
  const nz = 8;
  const nt = 64;
  const tr = 2.0;
  const nVox = nx * ny * nz;
  const bold = new Float32Array(nVox * nt);
  const mask = new Uint8Array(nVox);
  const trueLags = new Float32Array(nVox);

  // Underlying physiological sLFO waveform (broadband LFO: 0.03 + 0.065 + 0.11 Hz)
  const sLfoAt = (t) =>
    Math.sin(2 * Math.PI * 0.03 * t) +
    0.7 * Math.sin(2 * Math.PI * 0.065 * t + 1.1) +
    0.5 * Math.cos(2 * Math.PI * 0.11 * t - 0.4);

  // Deterministic pseudo-random noise
  let seed = 42;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000 - 0.5;
  };

  for (let z = 1; z < nz - 1; z += 1) {
    for (let y = 1; y < ny - 1; y += 1) {
      for (let x = 1; x < nx - 1; x += 1) {
        const v = z * nx * ny + y * nx + x;
        mask[v] = 1;
        // Linear anterior-posterior lag gradient from -3.0 s to +3.0 s
        const lag = -3.0 + (6.0 * (x - 1)) / (nx - 3);
        trueLags[v] = lag;
        for (let t = 0; t < nt; t += 1) {
          const sec = t * tr;
          bold[t * nVox + v] = 1000 + 25 * sLfoAt(sec - lag) + 4 * nextRand();
        }
      }
    }
  }

  const res = runRapidtide(bold, [nx, ny, nz, nt], [3, 3, 3], {
    trSec: tr,
    lagMinSec: -10,
    lagMaxSec: 10,
    passes: 2,
    corrWeighting: "None",
    peakFitType: "gauss",
    despecklePasses: 0,
    spatialSigmaMm: 0,
    refineOffset: false,
    doDenoise: true,
    userMask: mask,
  });

  assert.equal(res.summary.brainVoxels, 8 * 8 * 6);
  assert.ok(res.summary.fittedPct > 98, `Expected >98% fitted voxels, got ${res.summary.fittedPct}`);

  // Compare recovered lags to ground-truth lags (up to constant global offset)
  const est = [];
  const truth = [];
  for (let v = 0; v < nVox; v += 1) {
    if (res.maps.fitMask[v]) {
      est.push(res.maps.maxTime[v]);
      truth.push(trueLags[v]);
    }
  }
  const rLag = pearson(est, truth);
  assert.ok(rLag > 0.995, `Expected lag correlation > 0.995, got ${rLag}`);

  // Check centered MAE < 0.15 s
  const meanOffset = est.reduce((acc, v, i) => acc + (v - truth[i]), 0) / est.length;
  const centeredMae = est.reduce((acc, v, i) => acc + Math.abs(v - truth[i] - meanOffset), 0) / est.length;
  assert.ok(centeredMae < 0.15, `Expected centered lag MAE < 0.15 s, got ${centeredMae}`);

  // GLM denoising should explain >85% of synthetic sLFO signal variance
  assert.ok(res.summary.varianceExplainedPct > 85, `Expected >85% variance removed, got ${res.summary.varianceExplainedPct}`);
  assert.ok(res.summary.r2.median > 0.85, `Expected median GLM R2 > 0.85, got ${res.summary.r2.median}`);

  // Resampling helper sanity check: oversampling matches knots
  const tOrig = Float64Array.from({ length: 10 }, (_, i) => i * 2);
  const yOrig = stdNormalize(Float64Array.from({ length: 10 }, (_, i) => Math.sin(i * 0.5)));
  const ySame = doResample(tOrig, yOrig, tOrig, 0);
  for (let i = 0; i < 10; i += 1) {
    assert.ok(Math.abs(ySame[i] - yOrig[i]) < 1e-12);
  }
});
