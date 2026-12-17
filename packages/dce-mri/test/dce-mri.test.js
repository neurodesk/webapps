import test from 'node:test';
import assert from 'node:assert/strict';

import {
  analyzeDceMri,
  buildCsvAif,
  buildIaucContext,
  buildParkerAif,
  buildPatlakContext,
  buildToftsBasis,
  convolveAifAtFrames,
  convertVoxelSignal,
  fitExtendedToftsOne,
  fitIaucOne,
  fitPatlakOne,
  fitToftsOne,
  integrateAifAtFrames,
  parkerBloodAif,
  parseTimingTable,
  phi1Phi2,
  validateSignalParams,
} from '../src/index.js';

function uniformTimingRows(n = 60, dtS = 3.5) {
  return Array.from({ length: n }, (_, i) => ({ time_s: i * dtS }));
}

test('timing validation, SPGR round-trip & saturation, and zero-baseline concentration mode', () => {
  const rows = uniformTimingRows(45, 3.385);
  const timing = parseTimingTable(rows, 45);
  assert.equal(timing.frames, 45);
  assert.equal(timing.relTimeS[0], 0);
  assert.ok(Math.abs(timing.totalDurationS - 44 * 3.385) < 1e-9);

  // Rejects non-increasing times
  const badRows = rows.map((r) => ({ ...r }));
  badRows[5].time_s = badRows[4].time_s;
  assert.throws(() => parseTimingTable(badRows), /strictly greater/);

  // Rejects leading blank in cp_mM column when later rows are populated
  const leadingBlank = rows.map((r, i) => ({ time_s: r.time_s, cp_mM: i === 0 ? '' : i * 0.1 }));
  assert.throws(() => parseTimingTable(leadingBlank), /Row 1 is missing an AIF value/);

  // Rejects invalid Parker fineDtS <= 0
  assert.throws(() => buildParkerAif(timing.timeMin, { bolusArrivalS: 20, fineDtS: 0 }), /fineDtS must be positive/);
  assert.throws(() => buildParkerAif(timing.timeMin, { bolusArrivalS: 20, fineDtS: -1 }), /fineDtS must be positive/);

  // Rejects baseline extending past bolus arrival
  assert.throws(
    () => validateSignalParams({ signalMode: 'spgr', skipFrames: 1, baselineFrames: 10, bolusArrivalS: 20, frames: 45, timing }),
    /must end before bolus arrival/,
  );

  // Exact SPGR forward -> inverse round-trip to < 1e-12 in Float64
  const trMs = 4.0;
  const flipAngleDeg = 14;
  const t10Ms = 1500;
  const relaxivity = 3.7;
  const trS = trMs / 1000;
  const alpha = (flipAngleDeg * Math.PI) / 180;
  const r10 = 1000 / t10Ms;
  const spgrSignal = (c) => {
    const r1 = r10 + relaxivity * c;
    const e = Math.exp(-trS * r1);
    return 1000 * Math.sin(alpha) * ((1 - e) / (1 - Math.cos(alpha) * e));
  };
  const trueConc = Float64Array.from(timing.relTimeS, (t) => (t < 20 ? 0 : 0.4 * Math.exp(-(t - 20) / 80)));
  const sig = Float64Array.from(trueConc, spgrSignal);
  const cfg = validateSignalParams({
    signalMode: 'spgr',
    skipFrames: 1,
    baselineFrames: 4,
    baselineFloor: 10,
    trMs,
    flipAngleDeg,
    t10Ms,
    relaxivity,
    frames: 45,
    timing,
    bolusArrivalS: 20,
  });
  const outConc = new Float64Array(45);
  const conv = convertVoxelSignal(sig, outConc, cfg);
  assert.equal(conv.ok, true);
  for (let i = 1; i < 45; i++) {
    assert.ok(Math.abs(outConc[i] - trueConc[i]) < 1e-11, `SPGR round-trip err at ${i}`);
  }

  // Saturated signal beyond M0 * sin(alpha) is rejected cleanly as 'saturated'
  const satSig = Float64Array.from(sig);
  satSig[20] = 1000 * Math.sin(alpha) * 1.1;
  const satRes = convertVoxelSignal(satSig, outConc, cfg);
  assert.equal(satRes.ok, false);
  assert.equal(satRes.reason, 'saturated');

  // Direct concentration mode accepts zero pre-contrast baseline with NO mask and NO T10 map
  const aif = buildParkerAif(timing.timeMin, { bolusArrivalS: 20, hct: 0.42 });
  const trueB = convolveAifAtFrames(aif, 0.4);
  const N = 4;
  const dceData = new Float32Array(45 * N);
  for (let t = 0; t < 45; t++) {
    dceData[t * N + 0] = 0.0; // flat background
    dceData[t * N + 1] = 0.02 * aif.cpAtFrames[t] + 0.12 * trueB[t]; // zero baseline, post-bolus enhancement!
    dceData[t * N + 2] = 0.04 * aif.cpAtFrames[t] + 0.20 * trueB[t];
    dceData[t * N + 3] = 0.0;
  }
  const directRes = analyzeDceMri({
    dceData,
    timingRows: rows,
    model: 'ExtendedTofts',
    signalMode: 'concentration',
    bolusArrivalS: 20,
    minR2: 0.9,
  });
  assert.equal(directRes.voxelSummary.validVoxels, 2);
  assert.ok(Math.abs(directRes.maps.ktrans[1] - 0.12) < 0.003);
  assert.ok(Math.abs(directRes.maps.vp[1] - 0.02) < 0.002);
});

test('Parker AIF fine-grid quadrature stays accurate even at coarse 10 s frame spacing', () => {
  // Exact pre-arrival zero and right-hand limit at u = 0
  assert.equal(parkerBloodAif(-1e-9), 0.0);
  assert.ok(Math.abs(parkerBloodAif(0.0) - 0.080385) < 1e-4);

  // Smooth phi1Phi2 across Taylor boundary z = 1e-3
  const lo = phi1Phi2(0.999e-3);
  const hi = phi1Phi2(1.001e-3);
  assert.ok(Math.abs(lo.phi1 - hi.phi1) < 1e-6);
  assert.ok(Math.abs(lo.phi2 - hi.phi2) < 1e-6);

  // Coarse 10 s sampling with mid-interval bolus arrival t0 = 23.7 s
  const rows = uniformTimingRows(30, 10.0);
  const timing = parseTimingTable(rows);
  const aifFineRef = buildParkerAif(timing.timeMin, { bolusArrivalS: 23.7, hct: 0.42, fineDtS: 0.02 });
  const aifStd = buildParkerAif(timing.timeMin, { bolusArrivalS: 23.7, hct: 0.42, fineDtS: 0.2 });

  const trueKt = 0.2;
  const trueVe = 0.35;
  const trueVp = 0.025;
  const trueKep = trueKt / trueVe;
  const convRef = convolveAifAtFrames(aifFineRef, trueKep);
  const ct = Float64Array.from(timing.timeMin, (_, i) => trueVp * aifFineRef.cpAtFrames[i] + trueKt * convRef[i]);

  const basis = buildToftsBasis(aifStd, timing.timeMin, { kepMin: 0.02, kepMax: 5.0, basisCount: 400 });
  const fit = fitExtendedToftsOne(ct, basis, { minR2: 0.99, refineContinuous: true });
  assert.equal(fit.valid, true);
  assert.ok(Math.abs(fit.ktrans - trueKt) / trueKt < 0.005, `Coarse-grid Ktrans=${fit.ktrans} vs ${trueKt}`);
  assert.ok(Math.abs(fit.ve - trueVe) / trueVe < 0.005, `Coarse-grid ve=${fit.ve} vs ${trueVe}`);
  assert.ok(Math.abs(fit.vp - trueVp) < 0.001, `Coarse-grid vp=${fit.vp} vs ${trueVp}`);
});

test('ExtendedTofts, Tofts, Patlak, and iAUC recover exact synthetic kinetics and handle edge cases', () => {
  const rows = uniformTimingRows(60, 4.0);
  const timing = parseTimingTable(rows);
  const aif = buildParkerAif(timing.timeMin, { bolusArrivalS: 20, hct: 0.42 });
  const basis = buildToftsBasis(aif, timing.timeMin, { kepMin: 0.02, kepMax: 5.0, basisCount: 400 });

  // 1. Extended Tofts with continuous refinement recovers Ktrans, ve, vp cleanly
  const trueKt = 0.18;
  const trueVe = 0.30;
  const trueVp = 0.03;
  const trueKep = trueKt / trueVe;
  const conv = convolveAifAtFrames(aif, trueKep);
  const ctEt = Float64Array.from(timing.timeMin, (_, i) => trueVp * aif.cpAtFrames[i] + trueKt * conv[i]);
  const etFit = fitExtendedToftsOne(ctEt, basis, { minR2: 0.99, refineContinuous: true, computeFitted: true });
  assert.equal(etFit.valid, true);
  assert.ok(Math.abs(etFit.ktrans - trueKt) / trueKt < 0.002);
  assert.ok(Math.abs(etFit.ve - trueVe) / trueVe < 0.002);
  assert.ok(Math.abs(etFit.vp - trueVp) < 0.0005);
  assert.ok(etFit.r2 > 0.99999);

  // Purely vascular curve (Ktrans = 0, vp = 0.05): preserves vp and marks kep/ve unidentifiable (null)
  const ctVasc = Float64Array.from(aif.cpAtFrames, (c) => 0.05 * c);
  const vascFit = fitExtendedToftsOne(ctVasc, basis, { minR2: 0.99 });
  assert.equal(vascFit.valid, true);
  assert.equal(vascFit.exchangeIdentifiable, false);
  assert.equal(vascFit.kep, null);
  assert.equal(vascFit.ve, null);
  assert.ok(Math.abs(vascFit.vp - 0.05) < 1e-6);

  // 2. Standard Tofts (vp = 0)
  const ctTofts = Float64Array.from(conv, (b) => trueKt * b);
  const tFit = fitToftsOne(ctTofts, basis, { minR2: 0.99, refineContinuous: true });
  assert.equal(tFit.valid, true);
  assert.ok(Math.abs(tFit.ktrans - trueKt) / trueKt < 0.002);
  assert.ok(Math.abs(tFit.ve - trueVe) / trueVe < 0.002);

  // 3. Patlak exact recovery over sub-window [32 s, 140 s] (integrating plasma from bolus onset 20 s)
  const intCp = integrateAifAtFrames(aif);
  const ctPat = Float64Array.from(timing.timeMin, (_, i) => 0.04 * aif.cpAtFrames[i] + 0.025 * intCp[i]);
  const patCtx = buildPatlakContext(aif, timing.timeMin, { patlakStartS: 32, patlakEndS: 140 });
  const pFit = fitPatlakOne(ctPat, patCtx, { minR2: 0.999, computeFitted: true });
  assert.equal(pFit.valid, true);
  assert.ok(Math.abs(pFit.ktrans - 0.025) < 1e-10);
  assert.ok(Math.abs(pFit.vp - 0.04) < 1e-10);

  // 4. iAUC exact endpoint-interpolated integration (ramp C(t) = 0.5 * (t_min - t0_min) over 1 min -> area = 0.25)
  const t0Min = 20 / 60;
  const ramp = Float64Array.from(timing.timeMin, (t) => (t <= t0Min ? 0 : 0.5 * (t - t0Min)));
  const iaucCtx = buildIaucContext(timing.timeMin, { bolusArrivalS: 20, iaucWindowS: 60 });
  const iFit = fitIaucOne(ramp, iaucCtx);
  assert.equal(iFit.valid, true);
  assert.ok(Math.abs(iFit.iauc - 0.25) < 1e-12);

  // iAUC refuses window extending past scan end
  assert.throws(() => buildIaucContext(timing.timeMin, { bolusArrivalS: 200, iaucWindowS: 60 }), /extends past the end/);

  // iAUC peak/TTP includes the interpolated bolus-arrival endpoint (4, 2, 1 at 0, 10, 20 s with arrival at 5 s -> peak 3 at TTP 0 s)
  const fallTimes = Float64Array.from([0, 10, 20, 30, 40, 50, 60], (s) => s / 60);
  const fallConc = Float64Array.from([4, 2, 1, 0.5, 0.25, 0.1, 0.05]);
  const fallFit = fitIaucOne(fallConc, buildIaucContext(fallTimes, { bolusArrivalS: 5, iaucWindowS: 30 }));
  assert.equal(fallFit.valid, true);
  assert.ok(Math.abs(fallFit.peakConc - 3.0) < 1e-12);
  assert.equal(fallFit.ttpS, 0);

  // Standard Tofts accepts washout data where Cp is zero over fitted frames [startFrame..] while B(kep) > 0
  const washoutTimes = Float64Array.from([0, 5, 10, 20, 30, 40, 50, 60], (s) => s / 60);
  const washoutCp = Float64Array.from([5.0, 0, 0, 0, 0, 0, 0, 0]);
  const washoutAif = buildCsvAif(washoutTimes, washoutCp);
  const washoutBasis = buildToftsBasis(washoutAif, washoutTimes, { startFrame: 1, requireCpEnergy: false });
  const washoutConv = convolveAifAtFrames(washoutAif, 0.5);
  const washoutFit = fitToftsOne(Float64Array.from(washoutConv, (b) => 0.2 * b), washoutBasis, { minR2: 0.99, refineContinuous: true });
  assert.equal(washoutFit.valid, true);
  assert.ok(Math.abs(washoutFit.ktrans - 0.2) < 0.005);

  // CSV AIF mode works cleanly
  const csvAif = buildCsvAif(timing.timeMin, aif.cpAtFrames);
  assert.equal(csvAif.source, 'csv');
});

test('analyzeDceMri supports all four optional mask / T10 combinations and all four models', () => {
  const rows = uniformTimingRows(45, 3.5);
  const timing = parseTimingTable(rows);
  const aif = buildParkerAif(timing.timeMin, { bolusArrivalS: 21, hct: 0.42 });
  const conv = convolveAifAtFrames(aif, 0.5);

  const trS = 0.004;
  const alpha = (14 * Math.PI) / 180;
  const makeSpgr = (conc, t10Ms) => {
    const r10 = 1000 / t10Ms;
    return Float32Array.from(conc, (c) => {
      const e = Math.exp(-trS * (r10 + 3.7 * c));
      return 1000 * Math.sin(alpha) * ((1 - e) / (1 - Math.cos(alpha) * e));
    });
  };

  const N = 8;
  const T = 45;
  const dceData = new Float32Array(T * N);
  const labels = new Int16Array([0, 0, 1, 1, 1, 2, 2, 2]);
  const t10Data = new Float32Array([0, 0, 1400, 1400, 1400, 1600, 1600, 1600]);
  const c1 = Float64Array.from(timing.timeMin, (_, i) => 0.02 * aif.cpAtFrames[i] + 0.15 * conv[i]);
  const c2 = Float64Array.from(timing.timeMin, (_, i) => 0.04 * aif.cpAtFrames[i] + 0.25 * conv[i]);
  const s1 = makeSpgr(c1, 1400);
  const s2 = makeSpgr(c2, 1600);

  for (let t = 0; t < T; t++) {
    for (let v = 0; v < N; v++) {
      if (labels[v] === 1) dceData[t * N + v] = s1[t];
      else if (labels[v] === 2) dceData[t * N + v] = s2[t];
      else dceData[t * N + v] = 1.0; // below baselineFloor = 10
    }
  }

  // Test all 4 (mask, t10Map) combinations
  for (const useMask of [false, true]) {
    for (const useT10 of [false, true]) {
      const res = analyzeDceMri({
        dceData,
        timingRows: rows,
        labels: useMask ? labels : null,
        t10Data: useT10 ? t10Data : null,
        model: 'ExtendedTofts',
        signalMode: 'spgr',
        bolusArrivalS: 21,
        skipFrames: 1,
        baselineFrames: 4,
        baselineFloor: 10,
        trMs: 4.0,
        flipAngleDeg: 14,
        t10Ms: 1500,
        relaxivity: 3.7,
        minR2: 0.9,
      });
      assert.equal(res.usedMask, useMask);
      assert.equal(res.usedT10Map, useT10);
      assert.equal(res.voxelSummary.validVoxels, 6);
      assert.equal(res.roiResults.length, useMask ? 2 : 1);
      if (useMask && useT10) {
        const r1 = res.roiResults.find((r) => r.label === 1);
        const r2 = res.roiResults.find((r) => r.label === 2);
        assert.ok(Math.abs(r1.roiCurveFit.ktrans - 0.15) < 0.002);
        assert.ok(Math.abs(r2.roiCurveFit.ktrans - 0.25) < 0.002);
      }
    }
  }

  // Relative mode is restricted to model-free iAUC (never labels dimensionless fits as calibrated Ktrans/vp)
  for (const badModel of ['ExtendedTofts', 'Tofts', 'Patlak']) {
    assert.throws(
      () =>
        analyzeDceMri({
          dceData,
          timingRows: rows,
          expectedFrames: T,
          labels,
          model: badModel,
          signalMode: 'relative',
          bolusArrivalS: 21,
          skipFrames: 1,
          baselineFrames: 4,
          baselineFloor: 10,
        }),
      /valid only for model-free iAUC/,
    );
  }

  // Expected frame-count mismatch is rejected immediately
  assert.throws(
    () =>
      analyzeDceMri({
        dceData,
        timingRows: rows.slice(0, 40),
        expectedFrames: T,
        model: 'iAUC',
        signalMode: 'relative',
        bolusArrivalS: 21,
        skipFrames: 1,
        baselineFrames: 4,
      }),
    /40 rows.*45 frames/,
  );

  // T10 map supplied in seconds (< 20 ms median) is rejected with a clear unit error
  const t10Seconds = new Float32Array([0, 0, 1.4, 1.4, 1.4, 1.6, 1.6, 1.6]);
  assert.throws(
    () =>
      analyzeDceMri({
        dceData,
        timingRows: rows,
        expectedFrames: T,
        labels,
        t10Data: t10Seconds,
        model: 'ExtendedTofts',
        signalMode: 'spgr',
        bolusArrivalS: 21,
        skipFrames: 1,
        baselineFrames: 4,
        baselineFloor: 10,
        trMs: 4.0,
        flipAngleDeg: 14,
        t10Ms: 1500,
        relaxivity: 3.7,
      }),
    /seconds rather than milliseconds/,
  );

  // iAUC ignores an all-zero cp_mM column and ignores unused t10Data in relative mode
  const zeroAifRows = rows.map((r) => ({ ...r, cp_mM: 0 }));
  const iaucRes = analyzeDceMri({
    dceData,
    timingRows: zeroAifRows,
    expectedFrames: T,
    labels,
    t10Data: t10Seconds,
    model: 'iAUC',
    signalMode: 'relative',
    aifSource: 'csv',
    bolusArrivalS: 21,
    skipFrames: 1,
    baselineFrames: 4,
    baselineFloor: 10,
    iaucWindowS: 60,
  });
  assert.equal(iaucRes.model, 'iAUC');
  assert.equal(iaucRes.usedT10Map, false);
  assert.ok(iaucRes.voxelSummary.validVoxels > 0);

  // Test Tofts and Patlak in calibrated SPGR mode
  for (const model of ['Tofts', 'Patlak']) {
    const res = analyzeDceMri({
      dceData,
      timingRows: rows,
      expectedFrames: T,
      labels,
      model,
      signalMode: 'spgr',
      bolusArrivalS: 21,
      skipFrames: 1,
      baselineFrames: 4,
      baselineFloor: 10,
      trMs: 4.0,
      flipAngleDeg: 14,
      t10Ms: 1500,
      relaxivity: 3.7,
      patlakStartS: 21,
      patlakEndS: 100,
      minR2: 0.5,
    });
    assert.equal(res.model, model);
    assert.ok(res.voxelSummary.validVoxels > 0);
  }
});
