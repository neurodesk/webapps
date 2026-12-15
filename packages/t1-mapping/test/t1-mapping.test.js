import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeT1Mapping,
  buildAbsSignalMask,
  checkGridAlignment,
  fitIrVoxel,
  fitVfaVoxel,
  normalizeB1Map,
  parseFlipAngles,
  parseInversionTimes,
  prepareIrAcquisition,
} from '../src/index.js';

function diagAffine(dx, dy, dz, ox = 0, oy = 0, oz = 0) {
  return [
    [dx, 0, 0, ox],
    [0, dy, 0, oy],
    [0, 0, dz, oz],
    [0, 0, 0, 1],
  ];
}

function spgrSignal(m0, t1Ms, trMs, alphaDeg, b1 = 1) {
  const rad = (alphaDeg * b1 * Math.PI) / 180;
  const e1 = Math.exp(-trMs / t1Ms);
  return (m0 * (1 - e1) * Math.sin(rad)) / (1 - e1 * Math.cos(rad));
}

test('VFA linear and NLLS recover exact T1, M0, R1 across 2-angle, multi-angle, B1+ relative/percent, 90° and obtuse angles', () => {
  const tr = 20;
  const alphas2 = parseFlipAngles('4, 22', 2);
  const s2 = Float64Array.from(alphas2, (a) => spgrSignal(5000, 1150, tr, a, 0.92));

  for (const estimator of ['linear', 'nlls']) {
    const fit = fitVfaVoxel(s2, alphas2, tr, { estimator, b1Factor: 0.92 });
    assert.equal(fit.ok, true);
    assert.ok(Math.abs(fit.t1Ms - 1150) < 1e-6, `${estimator} t1=${fit.t1Ms}`);
    assert.ok(Math.abs(fit.m0 - 5000) < 1e-4, `${estimator} m0=${fit.m0}`);
    assert.ok(Math.abs(fit.r1S1 - 1000 / 1150) < 1e-8);
    assert.ok(Math.abs(fit.r2 - 1) < 1e-12);
  }

  // Multi-angle including exact 90° and obtuse 120° effective flip angles (no tan(90°) blow-up!)
  const alphas5 = parseFlipAngles('10, 30, 60, 90, 120', 5);
  const s5 = Float64Array.from(alphas5, (a) => spgrSignal(3200, 820, tr, a, 1.0));
  for (const estimator of ['linear', 'nlls']) {
    const fit = fitVfaVoxel(s5, alphas5, tr, { estimator, b1Factor: 1.0 });
    assert.equal(fit.ok, true);
    assert.ok(Math.abs(fit.t1Ms - 820) < 1e-5, `${estimator} 90/120deg t1=${fit.t1Ms}`);
    assert.ok(Math.abs(fit.m0 - 3200) < 1e-3);
  }

  // Reject invalid flip angles (0°, 180°, empty string)
  assert.throws(() => parseFlipAngles('', 2), /enter comma-separated/i);
  assert.throws(() => parseFlipAngles('0, 20', 2), /invalid flip angle/i);
  assert.throws(() => parseFlipAngles('10, 180', 2), /invalid flip angle/i);

  // B1+ unit conversion & sanity guard
  const b1Pct = Float32Array.from([95, 100, 105, 110]);
  const normPct = normalizeB1Map(b1Pct, new Uint8Array([1, 1, 1, 1]), 'percent');
  assert.ok(Math.abs(normPct.factors[1] - 1.0) < 1e-6);
  assert.throws(() => normalizeB1Map(b1Pct, new Uint8Array([1, 1, 1, 1]), 'relative'), /percentage/i);

  const b1Rel = Float32Array.from([0.95, 1.0, 1.05, 1.1]);
  assert.throws(() => normalizeB1Map(b1Rel, new Uint8Array([1, 1, 1, 1]), 'percent'), /relative scale/i);
});

test('VFA enforces consistent bound and non-positive signal rejection across linear and NLLS, and R2=0 on constant pairs', () => {
  const tr = 15;
  const alphas2 = parseFlipAngles('3, 20', 2);

  // Non-positive signal rejected by both
  assert.equal(fitVfaVoxel(Float64Array.from([0, 100]), alphas2, tr, { estimator: 'linear' }).reason, 'non_positive_signal');
  assert.equal(fitVfaVoxel(Float64Array.from([0, 100]), alphas2, tr, { estimator: 'nlls' }).reason, 'non_positive_signal');

  // Out-of-bounds T1 (true T1 = 12000 ms > t1MaxMs = 6000 ms) rejected consistently by BOTH estimators
  const sLong = Float64Array.from(alphas2, (a) => spgrSignal(4000, 12000, tr, a, 1.0));
  assert.equal(fitVfaVoxel(sLong, alphas2, tr, { estimator: 'linear', t1MaxMs: 6000 }).reason, 't1_at_bound');
  assert.equal(fitVfaVoxel(sLong, alphas2, tr, { estimator: 'nlls', t1MaxMs: 6000 }).reason, 't1_at_bound');

  // Constant-signal 2-angle physical pair: exact T1 recovered with R2 = 0 (centred SST = 0)
  const sConst = Float64Array.from([150, 150]);
  const fitConst = fitVfaVoxel(sConst, alphas2, tr, { estimator: 'nlls' });
  assert.equal(fitConst.ok, true);
  assert.equal(fitConst.r2, 0);
});

test('IR Barral RD-NLS recovers magnitude & signed T1 across nulls, exact-zero nulls, unsorted/repeated TIs, and rejects non-inverting fits', () => {
  // Unsorted TIs with a duplicate TI at 800 ms
  const tis = parseInversionTimes('1700, 350, 800, 500, 800, 1100, 1400, 2200', 8);
  const acq = prepareIrAcquisition(tis, { searchMinMs: 50, searchMaxMs: 6000 });

  // 1. Magnitude recovery with null crossing around TI = 650 ms (T1 = 950 ms, a = 100, b = -195)
  const sigMag = Float64Array.from(tis, (ti) => Math.abs(100 - 195 * Math.exp(-ti / 950)));
  const fitMag = fitIrVoxel(sigMag, acq, { dataType: 'magnitude', mode: 'ir' });
  assert.equal(fitMag.ok, true);
  assert.ok(Math.abs(fitMag.t1Ms - 950) < 1e-4, `mag t1=${fitMag.t1Ms}`);
  assert.ok(Math.abs(fitMag.amplitude - 100) < 1e-4);
  assert.ok(Math.abs(fitMag.invRatio - 1.95) < 1e-5);
  assert.ok(Math.abs(fitMag.r2 - 1) < 1e-11);

  // 2. Exact zero sample at null crossing (TI = 500 ms -> a = 100, b = -100 * exp(500 / 721.34752))
  const t1Exact = 721.3475204444817;
  const bNull = -100 * Math.exp(500 / t1Exact);
  const sigNull = Float64Array.from(tis, (ti) => Math.abs(100 + bNull * Math.exp(-ti / t1Exact)));
  sigNull[3] = 0; // exact 0 at TI = 500
  const fitNull = fitIrVoxel(sigNull, acq, { dataType: 'magnitude', mode: 'ir' });
  assert.equal(fitNull.ok, true);
  assert.ok(Math.abs(fitNull.t1Ms - t1Exact) < 1e-3);

  // 3. Long-T1 CSF voxel whose null (2300 ms) is PAST max TI (1700 ms): all signed samples negative!
  const tisShort = parseInversionTimes('350, 500, 650, 800, 950, 1100, 1250, 1400, 1700', 9);
  const acqShort = prepareIrAcquisition(tisShort, { searchMinMs: 50, searchMaxMs: 6000 });
  const sigCsfSigned = Float64Array.from(tisShort, (ti) => 100 - 200 * Math.exp(-ti / 3300));
  assert.ok(Array.from(sigCsfSigned).every((v) => v < 0), 'all signed CSF samples are negative');
  const fitCsfSigned = fitIrVoxel(sigCsfSigned, acqShort, { dataType: 'signed', mode: 'ir' });
  assert.equal(fitCsfSigned.ok, true);
  assert.ok(Math.abs(fitCsfSigned.t1Ms - 3300) < 1e-3, `signed CSF t1=${fitCsfSigned.t1Ms}`);

  // Magnitude mode must ALSO recover all-pre-null curves via (-a, -b) sign-symmetry orientation!
  const sigCsfMag = Float64Array.from(sigCsfSigned, (v) => Math.abs(v));
  const fitCsfMag = fitIrVoxel(sigCsfMag, acqShort, { dataType: 'magnitude', mode: 'ir' });
  assert.equal(fitCsfMag.ok, true);
  assert.ok(Math.abs(fitCsfMag.t1Ms - 3300) < 1e-3, `magnitude CSF t1=${fitCsfMag.t1Ms}`);
  assert.ok(Math.abs(fitCsfMag.invRatio - 2.0) < 1e-4);

  // Short-TI all-pre-null regression case for both IR and MOLLI in magnitude mode
  const tisPreNull = parseInversionTimes('100, 200, 300, 400, 500', 5);
  const acqPreNull = prepareIrAcquisition(tisPreNull, { searchMinMs: 50, searchMaxMs: 6000 });
  const sigPreNullMag = Float64Array.from(tisPreNull, (ti) => Math.abs(100 - 200 * Math.exp(-ti / 1000)));
  const fitPreNullIr = fitIrVoxel(sigPreNullMag, acqPreNull, { dataType: 'magnitude', mode: 'ir' });
  assert.equal(fitPreNullIr.ok, true);
  assert.ok(Math.abs(fitPreNullIr.t1Ms - 1000) < 1e-2, `pre-null IR t1=${fitPreNullIr.t1Ms}`);
  const fitPreNullMolli = fitIrVoxel(sigPreNullMag, acqPreNull, { dataType: 'magnitude', mode: 'molli' });
  assert.equal(fitPreNullMolli.ok, true);
  assert.ok(Math.abs(fitPreNullMolli.t1Ms - 1000) < 1e-2, `pre-null MOLLI t1=${fitPreNullMolli.t1Ms}`);

  // Polarity-insensitive auto-mask MUST retain all-negative signed CSF voxel!
  const maskRes = buildAbsSignalMask(Float32Array.from(sigCsfSigned), 1, tisShort.length, 10);
  assert.equal(maskRes.mask[0], 1);

  // 4. Non-inverting pure decay (a > 0, b > 0) and noisy falling curve rejected cleanly (no suboptimal fallback!)
  const sigPureDecay = Float64Array.from(tisShort, (ti) => 100 + 80 * Math.exp(-ti / 700));
  assert.equal(fitIrVoxel(sigPureDecay, acqShort, { dataType: 'magnitude', mode: 'ir' }).reason, 'non_inverting');
  const sigNonInv = Float64Array.from([50.9, 38.6, 25.2, 28.8, 20.6, 14.9, 17.6, 12.1, 6.5]);
  const fitNonInv = fitIrVoxel(sigNonInv, acqShort, { dataType: 'magnitude', mode: 'ir' });
  assert.equal(fitNonInv.ok, false);
  assert.equal(fitNonInv.reason, 'non_inverting');

  // 5. Globally flipped signed polarity produces actionable error in analyzeT1Mapping
  const sigFlipped = Float32Array.from(tisShort, (ti) => -(100 - 195 * Math.exp(-ti / 900)));
  assert.throws(
    () =>
      analyzeT1Mapping({
        mode: 'ir',
        data: sigFlipped,
        dims: [1, 1, 1],
        frames: tisShort.length,
        inversionTimesMs: tisShort,
        irDataType: 'signed',
      }),
    /inverted polarity/i,
  );
});

test('MOLLI Look-Locker recovers exact T1 and T1*, separates search vs output bounds, and allows 1 < B/A < 2 with warning', () => {
  const tis = parseInversionTimes('118, 201, 1118, 1205, 2118, 2201, 3118, 4118', 8);
  const acq = prepareIrAcquisition(tis, { searchMinMs: 50, searchMaxMs: 6000 });

  // True MOLLI myocardium: A = 200, B = 430 -> B/A = 2.15, T1* = 1000 ms -> T1 = 1000 * 1.15 = 1150 ms
  const sigMolli = Float64Array.from(tis, (ti) => Math.abs(200 - 430 * Math.exp(-ti / 1000)));
  const fit = fitIrVoxel(sigMolli, acq, { dataType: 'magnitude', mode: 'molli', t1MinMs: 50, t1MaxMs: 6000 });
  assert.equal(fit.ok, true);
  assert.ok(Math.abs(fit.t1StarMs - 1000) < 1e-4, `T1*=${fit.t1StarMs}`);
  assert.ok(Math.abs(fit.t1Ms - 1150) < 1e-4, `T1=${fit.t1Ms}`);
  assert.ok(Math.abs(fit.invRatio - 2.15) < 1e-5);
  assert.equal(fit.lowInvFactorLt2, false);

  // Physical B/A = 1.04 (> 1, no arbitrary 1.05 floor!) with T1* = 2000 -> T1 = 80 ms (accepted + flagged lowInvFactorLt2)
  const sigLowBA = Float64Array.from(tis, (ti) => Math.abs(200 - 208 * Math.exp(-ti / 2000)));
  const fitLowBA = fitIrVoxel(sigLowBA, acq, { dataType: 'magnitude', mode: 'molli', t1MinMs: 50, t1MaxMs: 6000 });
  assert.equal(fitLowBA.ok, true);
  assert.ok(Math.abs(fitLowBA.t1Ms - 80) < 1e-2, `T1=${fitLowBA.t1Ms}`);
  assert.equal(fitLowBA.lowInvFactorLt2, true);

  // B/A <= 1 -> rejected as non_positive_molli_t1
  const sigNegMolli = Float64Array.from(tis, (ti) => Math.abs(200 - 180 * Math.exp(-ti / 1000)));
  const fitNeg = fitIrVoxel(sigNegMolli, acq, { dataType: 'magnitude', mode: 'molli' });
  assert.equal(fitNeg.ok, false);
  assert.equal(fitNeg.reason, 'non_positive_molli_t1');

  // T1* pinned at search bound (6000) rejected as t1star_at_bound even if B/A < 2 would yield interior T1!
  const sigPin = Float64Array.from(tis, (ti) => Math.abs(200 - 260 * Math.exp(-ti / 12000)));
  const fitPin = fitIrVoxel(sigPin, acq, { dataType: 'magnitude', mode: 'molli', t1MinMs: 50, t1MaxMs: 6000 });
  assert.equal(fitPin.ok, false);
  assert.equal(fitPin.reason, 't1star_at_bound');
});

test('8-corner grid alignment rejects half-voxel displacement and NaN affines', () => {
  const a1 = diagAffine(2, 2, 2);
  const aHalf = diagAffine(2, 2, 2, 1, 0, 0);
  const aNan = diagAffine(2, 2, 2, NaN, 0, 0);
  assert.throws(() => checkGridAlignment({ dims: [10, 10, 10], affine: a1 }, { dims: [10, 10, 10], affine: aHalf }), /not spatially aligned/i);
  assert.throws(() => checkGridAlignment({ dims: [10, 10, 10], affine: a1 }, { dims: [10, 10, 10], affine: aNan }), /non-finite/i);
});

test('VFA and IR estimators are invariant to arbitrary signal scaling (1e-17 to 1e+12)', () => {
  const alphas = parseFlipAngles('6, 20', 2);
  const tis = parseInversionTimes('118, 201, 1118, 1205, 2118, 2201, 3118, 4118', 8);
  const acq = prepareIrAcquisition(tis);

  for (const scale of [1e-17, 1, 1e12]) {
    const sVfa = Float64Array.from(alphas, (a) => scale * spgrSignal(1, 1000, 28, a, 1));
    for (const estimator of ['linear', 'nlls']) {
      const f = fitVfaVoxel(sVfa, alphas, 28, { estimator });
      assert.equal(f.ok, true, `${estimator} scale=${scale}`);
      assert.ok(Math.abs(f.t1Ms - 1000) < 1e-5, `${estimator} scale=${scale} t1=${f.t1Ms}`);
      assert.ok(Math.abs(f.r2 - 1) < 1e-10, `${estimator} scale=${scale} r2=${f.r2}`);
    }

    const sIr = Float64Array.from(tis, (ti) => scale * Math.abs(1 - 2 * Math.exp(-ti / 1100)));
    const fIr = fitIrVoxel(sIr, acq, { dataType: 'magnitude', mode: 'ir' });
    assert.equal(fIr.ok, true, `ir scale=${scale}`);
    assert.ok(Math.abs(fIr.t1Ms - 1100) < 1e-3, `ir scale=${scale} t1=${fIr.t1Ms}`);
    assert.ok(Math.abs(fIr.r2 - 1) < 1e-10, `ir scale=${scale} r2=${fIr.r2}`);
  }
});

test('analyzeT1Mapping end-to-end recovers B1+-corrected VFA (relative & percent) and IR/MOLLI per-ROI metrics and overflow histogram bin', () => {
  const dims = [2, 2, 2]; // 8 voxels: 0-3 = ROI 1 (T1=900 ms), 4-6 = ROI 2 (T1=1500 ms), 7 = ROI 3 (T1=4200 ms overflow)
  const nVox = 8;
  const labels = new Int16Array([1, 1, 1, 1, 2, 2, 2, 3]);
  const b1Rel = Float32Array.from([0.85, 0.95, 1.05, 1.15, 0.9, 1.0, 1.1, 0.95]);
  const b1Pct = Float32Array.from(b1Rel, (v) => v * 100);
  const t1True = [900, 900, 900, 900, 1500, 1500, 1500, 4200];

  const alphas = [6, 21];
  const vfaData = new Float32Array(nVox * alphas.length);
  for (let f = 0; f < alphas.length; f++) {
    for (let v = 0; v < nVox; v++) {
      vfaData[f * nVox + v] = spgrSignal(3000, t1True[v], 25, alphas[f], b1Rel[v]);
    }
  }

  for (const [b1Units, b1Data] of [['relative', b1Rel], ['percent', b1Pct]]) {
    for (const vfaEstimator of ['nlls', 'linear']) {
      const res = analyzeT1Mapping({
        mode: 'vfa',
        data: vfaData,
        dims,
        frames: 2,
        b1Data,
        b1Units,
        labels,
        vfaEstimator,
        trMs: 25,
        flipAnglesDeg: '6, 21',
        t1MinMs: 50,
        t1MaxMs: 6000,
      });
      assert.equal(res.acquisition.b1Corrected, true);
      assert.equal(res.acquisition.b1Units, b1Units);
      assert.equal(res.roiSummaries.length, 3);
      assert.ok(Math.abs(res.roiSummaries[0].t1Ms.median - 900) < 1e-2, `${b1Units}/${vfaEstimator} roi1`);
      assert.ok(Math.abs(res.roiSummaries[1].t1Ms.median - 1500) < 1e-2, `${b1Units}/${vfaEstimator} roi2`);
      assert.ok(Math.abs(res.roiSummaries[2].t1Ms.median - 4200) < 1e-1, `${b1Units}/${vfaEstimator} roi3`);
      // ROI 3 (4200 ms) exceeds histHi (~3000 ms), so the final bin must carry an overflow '+' label
      assert.ok(res.histogram.labels.at(-1).endsWith('+'), `expected overflow bin label, got ${res.histogram.labels.at(-1)}`);
    }
  }

  // End-to-end MOLLI with ROI labels including a long-T1 pre-null ROI
  const tis = [100, 250, 500, 900, 1400, 2000];
  const molliData = new Float32Array(nVox * tis.length);
  for (let f = 0; f < tis.length; f++) {
    for (let v = 0; v < nVox; v++) {
      const t1Star = t1True[v] / 1.1; // B/A = 2.1 -> T1 = 1.1 * T1*
      molliData[f * nVox + v] = Math.abs(200 - 420 * Math.exp(-tis[f] / t1Star));
    }
  }
  const mRes = analyzeT1Mapping({
    mode: 'molli',
    data: molliData,
    dims,
    frames: tis.length,
    labels,
    inversionTimesMs: tis.join(', '),
    irDataType: 'magnitude',
  });
  assert.equal(mRes.roiSummaries.length, 3);
  assert.ok(Math.abs(mRes.roiSummaries[0].t1Ms.median - 900) < 0.5);
  assert.ok(Math.abs(mRes.roiSummaries[1].t1Ms.median - 1500) < 0.5);
  assert.ok(Math.abs(mRes.roiSummaries[2].t1Ms.median - 4200) < 2.0);
});
