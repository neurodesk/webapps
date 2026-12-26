import test from 'node:test';
import assert from 'node:assert/strict';

import {
  analyzePetKinetics,
  buildLoganRefContext,
  buildPatlakRefContext,
  buildSrtm2Basis,
  buildSrtmBasis,
  computeFrameWeights,
  convolveExpLinear,
  fitLoganRefOne,
  fitPatlakRefOne,
  fitSrtm2One,
  fitSrtmOne,
  integrateFramedTac,
  parseFrameTiming,
  phi1Phi2,
} from '../src/index.js';

// Standard 38-frame HRRT timing (0..7200 s = 0..120 min)
function hrrtTimingRows() {
  const durations = [
    ...Array(6).fill(5),
    ...Array(10).fill(15),
    ...Array(4).fill(30),
    ...Array(5).fill(120),
    ...Array(5).fill(300),
    ...Array(8).fill(600),
  ];
  const rows = [];
  let t = 0;
  for (const d of durations) {
    rows.push({ start_s: t, duration_s: d });
    t += d;
  }
  return rows;
}

// Smooth synthetic reference TAC (gamma-variate bolus + washout)
function syntheticRefTac(midMin) {
  const tac = new Float64Array(midMin.length);
  for (let i = 0; i < midMin.length; i++) {
    const t = midMin[i];
    tac[i] = 18000 * (1 - Math.exp(-0.9 * t)) * (0.65 * Math.exp(-0.045 * t) + 0.35 * Math.exp(-0.008 * t));
  }
  return tac;
}

test('parseFrameTiming validates contiguity from injection and rejects gaps, overlaps, and late start', () => {
  const rows = hrrtTimingRows();
  const timing = parseFrameTiming(rows, 38);
  assert.equal(timing.frames, 38);
  assert.equal(timing.totalDurationMin, 120);
  assert.ok(Math.abs(timing.midMin[0] - 2.5 / 60) < 1e-12);

  // Refuses wrong frame count
  assert.throws(() => parseFrameTiming(rows, 37), /38 rows.*37 frames/);

  // Refuses non-zero injection start
  const lateStart = rows.map((r) => ({ start_s: r.start_s + 10, duration_s: r.duration_s }));
  assert.throws(() => parseFrameTiming(lateStart), /starts at 10 s instead of injection time 0 s/);

  // Refuses overlapping frames
  const overlap = rows.map((r) => ({ ...r }));
  overlap[5].start_s -= 2;
  assert.throws(() => parseFrameTiming(overlap), /overlaps/);

  // Refuses gaps between frames
  const gap = rows.map((r) => ({ ...r }));
  gap[10].start_s += 5;
  assert.throws(() => parseFrameTiming(gap), /Gap detected/);

  // Refuses decreasing midpoints even within the 1 ms contiguity tolerance
  const tinyDecreasing = [
    { start_s: 0, duration_s: 0.0001 },
    { start_s: 0, duration_s: 0.00005 },
    { start_s: 0, duration_s: 0.000033 },
    { start_s: 0, duration_s: 0.000025 },
  ];
  assert.throws(() => parseFrameTiming(tinyDecreasing), /not strictly after/);
});

test('phi1Phi2 Taylor continuity, framed cumulative integral, and analytical exp convolution accuracy', () => {
  // Smooth continuity across Taylor switch at z = 1e-4
  const below = phi1Phi2(0.999e-4);
  const above = phi1Phi2(1.001e-4);
  assert.ok(Math.abs(below.phi1 - above.phi1) < 1e-6);
  assert.ok(Math.abs(below.phi2 - above.phi2) < 1e-6);
  const tiny = phi1Phi2(1e-9);
  assert.ok(Math.abs(tiny.phi1 - 1.0) < 1e-8);
  assert.ok(Math.abs(tiny.phi2 - 0.5) < 1e-8);

  // Framed integral on constant C = 10 over durations [1, 2, 3] min -> [0.5, 2.0, 4.5] * 10 = [5, 20, 45]
  const integral = integrateFramedTac(new Float64Array([10, 10, 10]), new Float64Array([1, 2, 3]));
  assert.deepEqual([...integral], [5, 20, 45]);

  // Exponential convolution of ramp C(t) = a * t against exp(-theta * t):
  // Exact integral int_0^t (a*tau) exp(-theta*(t-tau)) dtau = a * (t/theta - (1 - exp(-theta*t))/theta^2)
  const midMin = new Float64Array([0.5, 1.5, 4.0, 10.0, 25.0]);
  const a = 3.0;
  const ramp = Float64Array.from(midMin, (t) => a * t);
  const theta = 0.08;
  const conv = convolveExpLinear(ramp, midMin, theta);
  for (let i = 0; i < midMin.length; i++) {
    const t = midMin[i];
    const exact = a * (t / theta - (1 - Math.exp(-theta * t)) / (theta * theta));
    assert.ok(Math.abs(conv[i] - exact) / Math.max(exact, 1e-12) < 1e-12, `Exact linear ramp convolution at t=${t}`);
  }
});

test('SRTM and SRTM2 recover noiseless synthetic parameters and flag infeasible / boundary fits', () => {
  const timing = parseFrameTiming(hrrtTimingRows());
  const weights = computeFrameWeights(timing, { weighting: 'duration-decay', halfLifeMin: 20.38 });
  const refTac = syntheticRefTac(timing.midMin);

  const trueR1 = 1.15;
  const trueK2 = 0.24;
  const trueBp = 2.6;
  const trueTheta3 = trueK2 / (1 + trueBp); // 0.06667 min^-1
  const trueK2p = trueK2 / trueR1;
  const B = convolveExpLinear(refTac, timing.midMin, trueTheta3);
  const targetTac = new Float64Array(timing.frames);
  for (let i = 0; i < timing.frames; i++) {
    targetTac[i] = trueR1 * refTac[i] + (trueK2 - trueR1 * trueTheta3) * B[i];
  }

  const srtmBasis = buildSrtmBasis(refTac, timing, weights, { theta3Min: 0.01, theta3Max: 0.6, basisCount: 200 });
  const res1 = fitSrtmOne(targetTac, srtmBasis, { minR2: 0.9, computeFitted: true });
  assert.equal(res1.valid, true);
  assert.ok(Math.abs(res1.bpNd - trueBp) / trueBp < 0.01, `SRTM BP_ND ${res1.bpNd} vs ${trueBp}`);
  assert.ok(Math.abs(res1.r1 - trueR1) / trueR1 < 0.01, `SRTM R1 ${res1.r1} vs ${trueR1}`);
  assert.ok(Math.abs(res1.k2 - trueK2) / trueK2 < 0.02, `SRTM k2 ${res1.k2} vs ${trueK2}`);
  assert.ok(res1.r2 > 0.9999);

  const srtm2Basis = buildSrtm2Basis(refTac, timing, weights, trueK2p, { theta3Min: 0.01, theta3Max: 0.6, basisCount: 200 });
  const res2 = fitSrtm2One(targetTac, srtm2Basis, { minR2: 0.9, computeFitted: true });
  assert.equal(res2.valid, true);
  assert.ok(Math.abs(res2.bpNd - trueBp) / trueBp < 0.015, `SRTM2 BP_ND ${res2.bpNd} vs ${trueBp}`);
  assert.ok(Math.abs(res2.r1 - trueR1) / trueR1 < 0.015, `SRTM2 R1 ${res2.r1} vs ${trueR1}`);

  // Negative target TAC is rejected as infeasible (R1 <= 0)
  const negTac = Float64Array.from(targetTac, (v) => -v);
  const resNeg = fitSrtmOne(negTac, srtmBasis, { minR2: 0 });
  assert.equal(resNeg.valid, false);
  assert.equal(resNeg.reason, 'infeasible');
  const resNeg2 = fitSrtm2One(negTac, srtm2Basis, { minR2: 0 });
  assert.equal(resNeg2.valid, false);
  assert.equal(resNeg2.reason, 'infeasible');

  // Extreme slow washout hitting theta3Min is flagged boundaryHit while staying valid (not dropped)
  const bSlow = convolveExpLinear(refTac, timing.midMin, 0.002);
  const slowTac = Float64Array.from(refTac, (c, i) => 1.0 * c + 0.15 * bSlow[i]);
  const resBound = fitSrtmOne(slowTac, srtmBasis, { minR2: 0 });
  assert.equal(resBound.boundaryHit, true);
  assert.equal(resBound.valid, true);

  // Proportional TAC (C_T = 2 * C_R) has unidentifiable rate (theta3/k2/k2' = null, BP_ND = 0, R1 = 2)
  const propTac = Float64Array.from(refTac, (c) => 2.0 * c);
  const resProp = fitSrtmOne(propTac, srtmBasis, { minR2: 0.9, computeFitted: true });
  assert.equal(resProp.valid, true);
  assert.equal(resProp.rateIdentifiable, false);
  assert.equal(resProp.k2, null);
  assert.equal(resProp.k2prime, null);
  assert.equal(resProp.theta3, null);
  assert.equal(resProp.bpNd, 0);
  assert.ok(Math.abs(resProp.r1 - 2.0) < 1e-10);
});

test('LoganRef and PatlakRef recover true DVR/BP_ND and Ki_ref/V0, and enforce positive activity rules', () => {
  const timing = parseFrameTiming(hrrtTimingRows());
  const refTac = syntheticRefTac(timing.midMin);
  const intRef = integrateFramedTac(refTac, timing.durationMin);

  // 1. Exact Patlak irreversible synthetic curve: C_T(t) = Ki_ref * int_0^t C_R + V0 * C_R(t)
  const trueKi = 0.018; // min^-1
  const trueV0 = 0.85;
  const irrevTac = new Float64Array(timing.frames);
  for (let i = 0; i < timing.frames; i++) {
    irrevTac[i] = trueKi * intRef[i] + trueV0 * refTac[i];
  }
  const patlakCtx = buildPatlakRefContext(refTac, timing, { tStarMin: 20 });
  const pFit = fitPatlakRefOne(irrevTac, patlakCtx, { minR2: 0.9, computeGraphical: true });
  assert.equal(pFit.valid, true);
  assert.ok(Math.abs(pFit.kiRef - trueKi) < 1e-12);
  assert.ok(Math.abs(pFit.v0 - trueV0) < 1e-12);
  assert.ok(pFit.r2 > 0.999999);

  // Patlak refuses globally if any reference frame at t >= t* is <= 0
  const badRef = new Float64Array(refTac);
  badRef[timing.frames - 1] = 0;
  assert.throws(() => buildPatlakRefContext(badRef, timing, { tStarMin: 20 }), /non-positive/);

  // Patlak rejects all-zero and all-negative TACs as low_activity and never produces NaN R^2 on large Float32 scale
  const zeroFit = fitPatlakRefOne(new Float64Array(timing.frames), patlakCtx, { minR2: 0 });
  assert.equal(zeroFit.valid, false);
  assert.equal(zeroFit.reason, 'low_activity');
  const negPropFit = fitPatlakRefOne(Float64Array.from(refTac, (v) => -v), patlakCtx, { minR2: 0 });
  assert.equal(negPropFit.valid, false);
  assert.equal(negPropFit.reason, 'low_activity');
  const hugeTac = Float64Array.from(irrevTac, (v) => v * 1e30);
  const hugeFit = fitPatlakRefOne(hugeTac, patlakCtx, { minR2: 0.9 });
  assert.equal(hugeFit.valid, true);
  assert.ok(Number.isFinite(hugeFit.r2) && hugeFit.r2 > 0.999);

  // LoganRef also refuses zero late reference frames globally
  assert.throws(() => buildLoganRefContext(badRef, timing, { tStarMin: 20, k2prime: 0.2 }), /activity floor/);

  // 2. Reversible SRTM curve evaluated with LoganRef (using true k2')
  const trueR1 = 1.05;
  const trueK2 = 0.21;
  const trueBp = 1.8;
  const trueK2p = trueK2 / trueR1; // 0.20 min^-1
  const trueTheta3 = trueK2 / (1 + trueBp);
  const B = convolveExpLinear(refTac, timing.midMin, trueTheta3);
  const revTac = Float64Array.from(refTac, (c, i) => trueR1 * c + (trueK2 - trueR1 * trueTheta3) * B[i]);

  const loganCtx = buildLoganRefContext(refTac, timing, { tStarMin: 30, k2prime: trueK2p });
  const lFit = fitLoganRefOne(revTac, loganCtx, { minR2: 0.9, computeGraphical: true });
  assert.equal(lFit.valid, true);
  assert.ok(Math.abs(lFit.bpNd - trueBp) / trueBp < 0.02, `LoganRef BP_ND ${lFit.bpNd} vs ${trueBp}`);
  assert.ok(lFit.r2 > 0.999);

  // LoganRef invalidates a TAC with any non-positive frame at t >= t* (never cherry-picks noise frames)
  const dropFrame = new Float64Array(revTac);
  dropFrame[timing.frames - 2] = -5.0;
  const lDrop = fitLoganRefOne(dropFrame, loganCtx, { minR2: 0 });
  assert.equal(lDrop.valid, false);
  assert.equal(lDrop.reason, 'low_activity');
});

test('End-to-end analyzePetKinetics handles reference ROI, SRTM2 auto-k2prime, and all 4 models', () => {
  const timingRows = hrrtTimingRows();
  const timing = parseFrameTiming(timingRows);
  const refTac = syntheticRefTac(timing.midMin);
  const intRef = integrateFramedTac(refTac, timing.durationMin);

  // Small 4x4x4 volume: label 0 background, label 6 reference, label 1 low binding, label 3 high binding
  const N = 64;
  const T = timing.frames;
  const labels = new Int16Array(N);
  const petData = new Float32Array(T * N);

  const b1 = convolveExpLinear(refTac, timing.midMin, 0.22 / 1.8); // BP = 0.8
  const b3 = convolveExpLinear(refTac, timing.midMin, 0.24 / 4.2); // BP = 3.2
  const tac1 = Float64Array.from(refTac, (c, i) => 1.1 * c + (0.22 - 1.1 * (0.22 / 1.8)) * b1[i]);
  const tac3 = Float64Array.from(refTac, (c, i) => 1.2 * c + (0.24 - 1.2 * (0.24 / 4.2)) * b3[i]);

  for (let i = 0; i < N; i++) {
    if (i < 16) labels[i] = 0;
    else if (i < 32) labels[i] = 6;
    else if (i < 48) labels[i] = 1;
    else labels[i] = 3;
  }
  for (let t = 0; t < T; t++) {
    const base = t * N;
    for (let i = 0; i < N; i++) {
      if (labels[i] === 6) petData[base + i] = refTac[t];
      else if (labels[i] === 1) petData[base + i] = tac1[t];
      else if (labels[i] === 3) petData[base + i] = tac3[t];
      else petData[base + i] = 0.01 * intRef[t]; // ignored background
    }
  }

  for (const model of ['SRTM', 'SRTM2', 'LoganRef', 'PatlakRef']) {
    const res = analyzePetKinetics({
      petData,
      labels,
      timingRows,
      voxelVolumeMm3: 8,
      model,
      reference: 6,
      k2primeMode: model === 'LoganRef' ? 'none' : 'auto',
      minR2: 0.5,
    });
    assert.equal(res.roiResults.length, 3);
    const refRow = res.roiResults.find((r) => r.label === 6);
    assert.equal(refRow.isReference, true);
    assert.equal(refRow.k2, null);
    assert.equal(res.voxelSummary.inMaskVoxels, 48);
    if (model === 'SRTM' || model === 'SRTM2') {
      const r3 = res.roiResults.find((r) => r.label === 3);
      assert.ok(Math.abs(r3.bpNd - 3.2) < 0.05, `${model} label 3 BP_ND=${r3.bpNd}`);
      assert.ok(res.maps.bp_nd && res.maps.r1);
      assert.equal(res.maps.ki_ref, null);
    }
    if (model === 'SRTM2') {
      assert.ok(Math.abs(res.resolvedK2prime - 0.2) < 0.01, `Auto k2'=${res.resolvedK2prime}`);
    }
    if (model === 'LoganRef') {
      assert.ok(res.maps.bp_nd && res.maps.dvr);
    }
    if (model === 'PatlakRef') {
      assert.ok(res.maps.ki_ref && res.maps.v0);
      assert.equal(res.maps.bp_nd, null);
    }
  }

  // SRTM2 rejects k2primeMode = 'none'
  assert.throws(
    () => analyzePetKinetics({ petData, labels, timingRows, model: 'SRTM2', reference: 6, k2primeMode: 'none' }),
    /requires a positive reference efflux/,
  );

  // LoganRef reference row reports exact intercept = -1 / k2' when k2' is enabled
  const loganAuto = analyzePetKinetics({
    petData,
    labels,
    timingRows,
    voxelVolumeMm3: 8,
    model: 'LoganRef',
    reference: 6,
    k2primeMode: 'auto',
    minR2: 0.5,
  });
  const loganRefRow = loganAuto.roiResults.find((r) => r.label === 6);
  assert.ok(Math.abs(loganRefRow.intercept - -1 / loganAuto.resolvedK2prime) < 1e-12);

  // Auto k2' refuses when the only non-reference ROI is proportional to C_R (unidentifiable rate)
  const propPet = new Float32Array(T * N);
  const propLabels = new Int16Array(N);
  for (let i = 0; i < N; i++) propLabels[i] = i < 32 ? 6 : 1;
  for (let t = 0; t < T; t++) {
    for (let i = 0; i < N; i++) propPet[t * N + i] = propLabels[i] === 6 ? refTac[t] : 2.0 * refTac[t];
  }
  assert.throws(
    () => analyzePetKinetics({ petData: propPet, labels: propLabels, timingRows, model: 'SRTM2', reference: 6, k2primeMode: 'auto' }),
    /Could not auto-estimate reference efflux/,
  );

  // Frame timings accidentally entered in minutes (total duration 2 min instead of 120 min) emit a unit warning
  const minuteRows = timingRows.map((r) => ({ start_s: r.start_s / 60, duration_s: r.duration_s / 60 }));
  const resMin = analyzePetKinetics({
    petData,
    labels,
    timingRows: minuteRows,
    voxelVolumeMm3: 8,
    model: 'SRTM',
    reference: 6,
    minR2: 0.0,
  });
  assert.ok(resMin.warnings.some((w) => /seconds.*minutes/i.test(w)));

  // Standard 120-min scan emits no timing unit warning
  const resStd = analyzePetKinetics({
    petData,
    labels,
    timingRows,
    voxelVolumeMm3: 8,
    model: 'SRTM',
    reference: 6,
    minR2: 0.5,
  });
  assert.equal(resStd.warnings.length, 0);
});
