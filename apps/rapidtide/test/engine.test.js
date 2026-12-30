import assert from "node:assert/strict";
import test from "node:test";
import { fft, fastCorrelate, PreparedCorrelator } from "../src/engine/fft.js";
import { NoncausalFilter, corrNormalize, detrend, getLpTransferFunc, stdNormalize } from "../src/engine/filter.js";
import { doResample, FastResampler, timeShift } from "../src/engine/resample.js";
import { fitSimilarityPeak } from "../src/engine/fit.js";
import { computeLagHistogram, refineProbeRegressor } from "../src/engine/refine.js";
import { computePowerSpectrum, runRapidtide } from "../src/engine/pipeline.js";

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
    let maxPrepDiff = 0;
    for (let i = 0; i < cc.length; i += 1) {
      maxPrepDiff = Math.max(maxPrepDiff, Math.abs(cc[i] - ccPrepared[i]));
    }
    assert.ok(maxPrepDiff < 1e-12, `${weighting} PreparedCorrelator diff=${maxPrepDiff}`);

    if (weighting === "None") {
      // Independently verify unweighted FFT cross-correlation against direct O(N^2) correlation
      let maxDirectDiff = 0;
      for (let lagIdx = -10; lagIdx <= 10; lagIdx += 1) {
        let sum = 0;
        for (let t = 0; t < n; t += 1) {
          const j = t - lagIdx;
          if (j >= 0 && j < n) sum += prepDel[t] * prepRef[j];
        }
        maxDirectDiff = Math.max(maxDirectDiff, Math.abs(cc[origin + lagIdx] - sum));
      }
      assert.ok(maxDirectDiff < 1e-10, `Direct cross-correlation diff=${maxDirectDiff}`);
    }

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

test("GLM denoising preserves lag reference on nonzero global offset and weighted_average stays stable", () => {
  const nx = 6;
  const ny = 6;
  const nz = 4;
  const nt = 64;
  const tr = 2.0;
  const nVox = nx * ny * nz;
  const bold = new Float32Array(nVox * nt);
  const mask = new Uint8Array(nVox);
  const sLfoAt = (t) =>
    Math.sin(2 * Math.PI * 0.04 * t) + 0.6 * Math.cos(2 * Math.PI * 0.085 * t + 0.5);
  const extReg = Float64Array.from({ length: nt }, (_, t) => sLfoAt(t * tr));

  for (let z = 1; z < nz - 1; z += 1) {
    for (let y = 1; y < ny - 1; y += 1) {
      for (let x = 1; x < nx - 1; x += 1) {
        const v = z * nx * ny + y * nx + x;
        mask[v] = 1;
        const lag = 4.0 + (x - 2) * 0.5;
        for (let t = 0; t < nt; t += 1) {
          bold[t * nVox + v] = 1000 + 30 * sLfoAt(t * tr - lag);
        }
      }
    }
  }

  // Pass 1 with default refineOffset:true + external probe + nonzero global offset (+4 s)
  const onePass = runRapidtide(bold, [nx, ny, nz, nt], [3, 3, 3], {
    trSec: tr,
    passes: 1,
    refineOffset: true,
    corrWeighting: "None",
    despecklePasses: 0,
    spatialSigmaMm: 0,
    doDenoise: true,
    userMask: mask,
    externalRegressor: extReg,
  });
  assert.ok(Math.abs(onePass.summary.lag.median - 4.0) < 0.35, `Expected ~4s median lag, got ${onePass.summary.lag.median}`);
  assert.ok(onePass.summary.varianceExplainedPct > 85, `Expected >85% variance removed, got ${onePass.summary.varianceExplainedPct}`);

  // Weighted-average 2-pass refinement must stay numerically stable and remove >85% variance
  const weighted = runRapidtide(bold, [nx, ny, nz, nt], [3, 3, 3], {
    trSec: tr,
    passes: 2,
    refineType: "weighted_average",
    refineOffset: true,
    corrWeighting: "None",
    despecklePasses: 0,
    spatialSigmaMm: 0,
    doDenoise: true,
    userMask: mask,
    externalRegressor: extReg,
  });
  assert.ok(weighted.summary.varianceExplainedPct > 85, `Weighted average variance removed=${weighted.summary.varianceExplainedPct}`);
});

test("Pipeline validates filter bands, external regressors, lag bounds, and isolates NaN voxels", () => {
  const nx = 6;
  const ny = 6;
  const nz = 4;
  const nt = 32;
  const nVox = nx * ny * nz;
  const bold = new Float32Array(nVox * nt);
  const mask = new Uint8Array(nVox);
  const sLfoAt = (t) => Math.sin(2 * Math.PI * 0.05 * t) + 0.5 * Math.cos(2 * Math.PI * 0.09 * t);
  for (let z = 1; z < nz - 1; z += 1) {
    for (let y = 1; y < ny - 1; y += 1) {
      for (let x = 1; x < nx - 1; x += 1) {
        const v = z * nx * ny + y * nx + x;
        mask[v] = 1;
        const lag = x % 2 === 0 ? -0.5 : 0.5;
        for (let t = 0; t < nt; t += 1) {
          bold[t * nVox + v] = 500 + 20 * sLfoAt(t * 2.0 - lag);
        }
      }
    }
  }

  // Unrepresentable or under-supported discrete filter bands must throw
  assert.throws(
    () => runRapidtide(bold, [nx, ny, nz, nt], [3, 3, 3], { trSec: 3.0, filterBand: "resp", userMask: mask }),
    /Nyquist|empty passband/i,
  );
  assert.throws(
    () => runRapidtide(bold.subarray(0, nVox * 16), [nx, ny, nz, 16], [3, 3, 3], { trSec: 1.0, filterBand: "vlf", userMask: mask }),
    /minimum resolvable/i,
  );
  assert.throws(
    () => runRapidtide(bold.subarray(0, nVox * 16), [nx, ny, nz, 16], [3, 3, 3], { trSec: 0.5, filterBand: "lfo", userMask: mask }),
    /minimum resolvable/i,
  );
  assert.throws(
    () =>
      runRapidtide(bold.subarray(0, nVox * 24), [nx, ny, nz, 24], [3, 3, 3], {
        trSec: 1.0,
        filterBand: "arb",
        lowerPassHz: 0.085,
        upperPassHz: 0.09,
        userMask: mask,
      }),
    /insufficient discrete frequency-bin support/i,
  );
  // Also reject bands that have only 1 active bin on the oversampled correlation grid (43 vols, TR 1.5s, 0.021-0.040 Hz)
  const bold43 = new Float32Array(nVox * 43);
  for (let v = 0; v < nVox; v += 1) {
    if (!mask[v]) continue;
    for (let t = 0; t < 43; t += 1) bold43[t * nVox + v] = 500 + 20 * Math.sin(2 * Math.PI * 0.15 * t * 1.5);
  }
  assert.throws(
    () =>
      runRapidtide(bold43, [nx, ny, nz, 43], [3, 3, 3], {
        trSec: 1.5,
        filterBand: "arb",
        lowerPassHz: 0.021,
        upperPassHz: 0.04,
        userMask: mask,
      }),
    /insufficient discrete frequency-bin support/i,
  );
  // Low-amplitude (1e-8 scaled) valid external probe must NOT be falsely rejected
  const lowAmpReg = Float64Array.from({ length: nt }, (_, t) => 1e-8 * sLfoAt(t * 2.0));
  const lowAmpRes = runRapidtide(bold, [nx, ny, nz, nt], [3, 3, 3], {
    trSec: 2.0,
    passes: 1,
    despecklePasses: 0,
    corrWeighting: "None",
    spatialSigmaMm: 0,
    doDenoise: false,
    userMask: mask,
    externalRegressor: lowAmpReg,
  });
  assert.ok(lowAmpRes.summary.fittedVoxels >= 20, `Low-amplitude probe should fit valid voxels (got ${lowAmpRes.summary.fittedVoxels})`);
  // Low-pass transfer function must be strictly Hermitian-symmetric for both even and odd lengths
  for (const len of [64, 65]) {
    const lp = getLpTransferFunc(1.0, len, 0.15, 0.2, "trapezoidal");
    for (let k = 1; k < Math.floor(len / 2); k += 1) {
      assert.equal(lp[k], lp[len - k], `Asymmetric transfer function at k=${k}, len=${len}`);
    }
  }

  // External regressor length mismatch, constant, and pure linear trend (detrended ~0) must throw
  assert.throws(
    () => runRapidtide(bold, [nx, ny, nz, nt], [3, 3, 3], { trSec: 2.0, userMask: mask, externalRegressor: new Float64Array(nt - 4) }),
    /samples, but the 4D BOLD/i,
  );
  assert.throws(
    () => runRapidtide(bold, [nx, ny, nz, nt], [3, 3, 3], { trSec: 2.0, userMask: mask, externalRegressor: new Float64Array(nt).fill(5) }),
    /constant/i,
  );
  assert.throws(
    () =>
      runRapidtide(bold, [nx, ny, nz, nt], [3, 3, 3], {
        trSec: 2.0,
        filterBand: "None",
        userMask: mask,
        externalRegressor: Float64Array.from({ length: nt }, (_, t) => t * 2.0),
      }),
    /negligible variance after filtering and detrending/i,
  );

  // Tight lag bounds (±1.0 s at TR=2 s, oversamp 0.5 s) must be strictly respected even with despeckling
  const tight = runRapidtide(bold, [nx, ny, nz, nt], [3, 3, 3], {
    trSec: 2.0,
    lagMinSec: -1.0,
    lagMaxSec: 1.0,
    passes: 1,
    despecklePasses: 2,
    corrWeighting: "None",
    spatialSigmaMm: 0,
    userMask: mask,
  });
  for (let v = 0; v < nVox; v += 1) {
    if (tight.maps.fitMask[v]) {
      assert.ok(tight.maps.maxTime[v] >= -1.0 - 1e-6 && tight.maps.maxTime[v] <= 1.0 + 1e-6);
    }
  }

  // A single NaN sample in one voxel must not contaminate neighbors AND must preserve its other finite samples in denoisedBold
  const withNan = Float32Array.from(bold);
  const nanVox = 1 * nx * ny + 1 * nx + 1;
  const origSampleAtT0 = withNan[0 * nVox + nanVox];
  withNan[5 * nVox + nanVox] = Number.NaN;
  const nanRes = runRapidtide(withNan, [nx, ny, nz, nt], [3, 3, 3], {
    trSec: 2.0,
    passes: 1,
    despecklePasses: 0,
    corrWeighting: "None",
    spatialSigmaMm: 1.5,
    doDenoise: true,
  });
  assert.equal(nanRes.maps.fitMask[nanVox], 0, "NaN voxel must be excluded");
  assert.ok(nanRes.summary.fittedVoxels >= 20, `Remaining valid voxels should still fit (got ${nanRes.summary.fittedVoxels})`);
  assert.equal(nanRes.denoisedBold[0 * nVox + nanVox], origSampleAtT0, "Excluded NaN voxel must preserve original finite samples");
  assert.ok(Number.isNaN(nanRes.denoisedBold[5 * nVox + nanVox]), "Excluded NaN voxel preserves its original NaN sample");
});

test("Odd-length timeShift, bipolar refinement, edge-bin histogram, and odd-length spectrum are exact", () => {
  // Odd-length FFT timeShift preserves DC all-ones without attenuation
  const ones = new Float64Array(17).fill(1.0);
  const { shifted: onesShifted } = timeShift(ones, 5.0, 0);
  for (let i = 0; i < onesShifted.length; i += 1) {
    assert.ok(Math.abs(onesShifted[i] - 1.0) < 1e-12, `DC attenuation at i=${i}: ${onesShifted[i]}`);
  }

  // Bipolar refinement with equal and opposite +0.9 / -0.9 cohorts does not double-flip sign
  const nt = 48;
  const tr = 2.0;
  const initialX = Float64Array.from({ length: nt }, (_, t) => t * tr);
  const osX = Float64Array.from({ length: (nt - 1) * 4 + 1 }, (_, i) => i * 0.5);
  const wave = Float64Array.from(initialX, (t) => Math.sin(2 * Math.PI * 0.05 * t));
  const negWave = Float64Array.from(wave, (v) => -v);
  const fmriValid = [wave, negWave];
  const lagTimes = Float64Array.from([0.5, 0.5]);
  const lagStrengths = Float64Array.from([0.9, -0.9]);
  const lagSigma = Float64Array.from([1.0, 1.0]);
  const fitMask = Uint8Array.from([1, 1]);
  const pf = new NoncausalFilter({ filtertype: "lfo", padtime: 10, padtype: "reflect" });
  const prev = stdNormalize(wave);

  for (const refineWeighting of ["None", "R", "R2"]) {
    const ref = refineProbeRegressor({
      fmriValid,
      nTimepoints: nt,
      fmriTr: tr,
      initialX,
      osX,
      lagTimes,
      lagStrengths,
      lagSigma,
      fitMask,
      prefilter: pf,
      previousNormRegressor: prev,
      options: { bipolar: true, refineOffset: false, refineWeighting, ampThresh: 0.2 },
    });
    assert.equal(ref.ok, true, `bipolar refinement failed for weighting=${refineWeighting}`);
    assert.ok(Math.abs(pearson(ref.normFiltered, prev)) > 0.95, `bipolar cohort cancelled for weighting=${refineWeighting}`);
  }

  // Edge-bin lag histogram falls back to populated maximum instead of empty bin
  const edgeHist = computeLagHistogram(new Float64Array(20).fill(14.9), 61, {
    minVal: -15,
    maxVal: 15,
    pickLeft: true,
  });
  assert.ok(edgeHist.peakLag > 14.0, `Expected edge peak > 14 s, got ${edgeHist.peakLag}`);

  // Odd-length single-sided power spectrum doubles the highest positive frequency bin (k=4 of n=9)
  const cos9 = Float64Array.from({ length: 9 }, (_, i) => Math.cos((2 * Math.PI * 4 * i) / 9));
  const spec = computePowerSpectrum(cos9, 1.0);
  assert.ok(Math.abs(spec.power[4] - 0.5) < 1e-12, `Expected power 0.5 at k=4, got ${spec.power[4]}`);
});
