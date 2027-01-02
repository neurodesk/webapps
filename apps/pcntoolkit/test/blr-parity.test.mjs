import assert from 'node:assert/strict';
import test from 'node:test';
import { createScaler } from '../src/engine/scaler.js';
import { createBasisFunction } from '../src/engine/basis.js';
import { WarpSinhArcsinh } from '../src/engine/warp.js';
import { fminLbfgsB, fminNelderMead } from '../src/engine/lbfgsb.js';
import { BLR } from '../src/engine/blr.js';
import { evaluateResponse } from '../src/engine/evaluator.js';
import {
  encodeBatchCols,
  evaluateCentileCurveFromState,
  fitBatchMaps,
  fitPredictResponse,
  mulberry32,
  stratifiedSplit,
} from '../src/engine/normative.js';

function makeSyntheticCohort(n = 160, seed = 7) {
  const rng = mulberry32(seed);
  const ages = new Float64Array(n);
  const sex = new Array(n);
  const site = new Array(n);
  const yLin = new Float64Array(n);
  const ySkew = new Float64Array(n);
  const sites = ['SiteA', 'SiteB', 'SiteC'];

  // Box-Muller normal samples
  const randn = () => {
    const u = Math.max(1e-12, rng());
    const v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };

  for (let i = 0; i < n; i++) {
    const age = 15 + 60 * rng();
    const s = i % 2 === 0 ? 'F' : 'M';
    const st = sites[i % sites.length];
    const siteOffset = st === 'SiteA' ? 0.12 : st === 'SiteB' ? -0.08 : 0.0;
    const sexOffset = s === 'M' ? 0.05 : -0.05;
    const mean = 2.8 - 0.008 * age + 0.00004 * (age - 40) ** 2 + siteOffset + sexOffset;
    const eps = 0.09 * randn();
    ages[i] = age;
    sex[i] = s;
    site[i] = st;
    yLin[i] = mean + eps;
    ySkew[i] = mean + Math.exp(0.35 * eps) - 1;
  }
  return { ages, sex, site, yLin, ySkew };
}

test('B-spline basis satisfies partition of unity inside support and extrapolates smoothly', () => {
  const x = Float64Array.from({ length: 50 }, (_, i) => i / 49);
  const uniform = createBasisFunction('bspline', { degree: 3, nknots: 5, knotMethod: 'uniform' });
  uniform.fit(x, x.length, 1);
  const { data, cols } = uniform.transform(x, x.length, 1);
  assert.equal(cols, 7);
  for (let r = 0; r < x.length; r++) {
    let rowSum = 0;
    for (let c = 0; c < cols; c++) rowSum += data[r * cols + c];
    assert.ok(Math.abs(rowSum - 1) < 1e-12, `Row ${r} partition of unity violated: ${rowSum}`);
  }

  const quantile = createBasisFunction('bspline', { degree: 3, nknots: 5, knotMethod: 'quantile' });
  quantile.fit(x, x.length, 1);
  const outRange = Float64Array.from([-0.5, 1.5]);
  const extrap = quantile.transform(outRange, 2, 1);
  assert.equal(extrap.cols, 7);
  for (let i = 0; i < extrap.data.length; i++) {
    assert.ok(Number.isFinite(extrap.data[i]));
  }
});

test('WarpSinhArcsinh forward/inverse roundtrip and derivative match finite differences', () => {
  const warp = new WarpSinhArcsinh();
  const param = [0.35, Math.log(1.4)];
  const x = Float64Array.from([-2.5, -0.7, 0.0, 0.8, 3.1]);
  const y = warp.f(x, param);
  const xRec = warp.invf(y, param);
  const df = warp.df(x, param);

  for (let i = 0; i < x.length; i++) {
    assert.ok(Math.abs(xRec[i] - x[i]) < 1e-12);
    const h = 1e-7;
    const fd = (warp.f(Float64Array.from([x[i] + h]), param)[0] - warp.f(Float64Array.from([x[i] - h]), param)[0]) / (2 * h);
    assert.ok(Math.abs(df[i] - fd) < 1e-6);
  }
});

test('L-BFGS-B and Nelder-Mead minimize Rosenbrock and BLR marginal likelihood accurately', () => {
  const rosen = (v) => (1 - v[0]) ** 2 + 100 * (v[1] - v[0] ** 2) ** 2;
  const rLbfgs = fminLbfgsB(rosen, [-1.2, 1.0], { epsilon: 1e-7, pgtol: 1e-7, factr: 10 });
  assert.ok(Math.abs(rLbfgs.x[0] - 1) < 1e-3 && Math.abs(rLbfgs.x[1] - 1) < 1e-3);

  const rNm = fminNelderMead(rosen, [-1.2, 1.0], { xatol: 1e-6, fatol: 1e-6 });
  assert.ok(Math.abs(rNm.x[0] - 1) < 1e-4 && Math.abs(rNm.x[1] - 1) < 1e-4);

  // BLR fit on synthetic multi-site cohort recovers strong EXPV and calibrated Z-scores
  const cohort = makeSyntheticCohort(180, 11);
  const strata = cohort.sex.map((s, i) => `${s}:${cohort.site[i]}`);
  const { trainIndices, testIndices } = stratifiedSplit(180, strata, 0.8, 0); // seed=0 test
  const inscaler = createScaler('standardize').fit(Float64Array.from(trainIndices, (i) => cohort.ages[i]));
  const trainX = inscaler.transform(Float64Array.from(trainIndices, (i) => cohort.ages[i]));
  const testX = inscaler.transform(Float64Array.from(testIndices, (i) => cohort.ages[i]));
  const { beMaps, batchLevelCounts, encoded: trainBe } = fitBatchMaps(
    [trainIndices.map((i) => cohort.sex[i]), trainIndices.map((i) => cohort.site[i])],
    ['sex', 'site'],
  );
  const { encoded: testBe } = encodeBatchCols(
    [testIndices.map((i) => cohort.sex[i]), testIndices.map((i) => cohort.site[i])],
    ['sex', 'site'],
    beMaps,
  );
  const testBatchKeys = testIndices.map((i) => `${cohort.sex[i]}\u0000${cohort.site[i]}`);

  const unwarped = fitPredictResponse({
    responseName: 'cortical_thickness',
    trainX,
    nTrain: trainIndices.length,
    P: 1,
    trainBe,
    trainY: Float64Array.from(trainIndices, (i) => cohort.yLin[i]),
    testX,
    nTest: testIndices.length,
    testBe,
    testY: Float64Array.from(testIndices, (i) => cohort.yLin[i]),
    testBatchKeys,
    batchLevelCounts,
    inscalers: [inscaler],
    outscalerType: 'standardize',
    blrOptions: { basisType: 'bspline', basisOptions: { degree: 3, nknots: 5 }, fixedEffect: true, optimizer: 'l-bfgs-b' },
  });

  assert.equal(unwarped.skipped, false);
  assert.ok(unwarped.metrics.EXPV > 0.65, `Expected EXPV > 0.65, got ${unwarped.metrics.EXPV}`);
  assert.ok(unwarped.metrics.MSLL < -0.5, `Expected MSLL < -0.5, got ${unwarped.metrics.MSLL}`);
  assert.ok(unwarped.metrics.ShapiroW > 0.92);

  // Main-thread curve reconstruction matches fitted model ordering (c05 < c25 < c50 < c75 < c95)
  const curve = evaluateCentileCurveFromState(
    {
      modelSummary: unwarped.modelSummary,
      L: Array.from(unwarped.blr.L),
      batchLevelCounts,
      outscaler: unwarped.outscaler.toJSON(),
      inscalers: [inscaler.toJSON()],
      P: 1,
      covariateMeans: [inscaler.mean],
    },
    [0, 0],
    25,
  );
  assert.equal(curve.x.length, 25);
  assert.equal(curve.curves.length, 5);
  for (let i = 0; i < 25; i++) {
    assert.ok(curve.curves[0][i] < curve.curves[2][i] && curve.curves[2][i] < curve.curves[4][i]);
  }
});

test('handles constant columns, unseen batch levels, singleton strata, extrapolation, and zero-Y MAPE', () => {
  const cohort = makeSyntheticCohort(60, 5);
  const inscaler = createScaler('standardize').fit(cohort.ages.subarray(0, 48));
  const trainX = inscaler.transform(cohort.ages.subarray(0, 48));
  const testX = inscaler.transform(cohort.ages.subarray(48, 60));

  // Constant column skipped
  const constRes = fitPredictResponse({
    responseName: 'constant_col',
    trainX,
    nTrain: 48,
    P: 1,
    trainBe: null,
    trainY: new Float64Array(48).fill(3.14),
    testX,
    nTest: 12,
    testBe: null,
    testY: new Float64Array(12).fill(3.14),
    testBatchKeys: null,
    batchLevelCounts: [],
    inscalers: [inscaler],
    outscalerType: 'standardize',
    blrOptions: { basisType: 'linear', fixedEffect: false },
  });
  assert.equal(constRes.skipped, true);
  assert.match(constRes.skipReason, /Zero variance/i);

  // Unseen batch detection
  const { beMaps } = fitBatchMaps([['SiteA', 'SiteA', 'SiteB', 'SiteB']], ['site']);
  const enc = encodeBatchCols([['SiteA', 'SiteC', 'SiteB', 'SiteC']], ['site'], beMaps);
  assert.deepEqual(enc.unseenRows, [1, 3]);
  assert.deepEqual(enc.unseenSummary, [{ column: 'site', level: 'SiteC', count: 2 }]);

  // Singleton strata stay in train
  const split = stratifiedSplit(7, ['A', 'A', 'A', 'A', 'B', 'B', 'SINGLE'], 0.8, 0);
  assert.ok(split.trainIndices.includes(6));

  // Extrapolation flagged when test age exceeds training max
  const xExtrap = Float64Array.from([inscaler.transform([99])[0], inscaler.transform([35])[0]]);
  const extrapRes = fitPredictResponse({
    responseName: 'extrap_check',
    trainX,
    nTrain: 48,
    P: 1,
    trainBe: null,
    trainY: cohort.yLin.subarray(0, 48),
    testX: xExtrap,
    nTest: 2,
    testBe: null,
    testY: Float64Array.from([2.2, 2.5]),
    testBatchKeys: null,
    batchLevelCounts: [],
    inscalers: [inscaler],
    outscalerType: 'standardize',
    blrOptions: { basisType: 'polynomial', basisOptions: { degree: 2 }, fixedEffect: false },
  });
  assert.equal(extrapRes.extrapolated[0], 1);
  assert.equal(extrapRes.extrapolated[1], 0);
  assert.ok(extrapRes.blr instanceof BLR);

  // MAPE matches sklearn when Y contains zero (uses eps floor instead of skipping)
  const ev = evaluateResponse({
    y: Float64Array.from([0, 2, 4]),
    yhat: Float64Array.from([0, 2.2, 3.6]),
    z: Float64Array.from([0, -0.5, 0.5]),
    yScaled: Float64Array.from([-1, 0, 1]),
    logp: Float64Array.from([-1.0, -1.0, -1.0]),
    centileLevels: [0.5],
    centiles: [Float64Array.from([0, 2.2, 3.6])],
    batchKeys: null,
  });
  assert.ok(Math.abs(ev.MAPE - (0 + 0.1 + 0.1) / 3) < 1e-12);
});
