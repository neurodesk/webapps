/**
 * NormativeModel orchestration, stratified splitting, batch encoding,
 * extrapolation detection, and centile curve grid evaluation.
 */

import { BLR } from './blr.js';
import { createScaler } from './scaler.js';
import { evaluateResponse } from './evaluator.js';
import { normPpf } from './stats.js';

export const DEFAULT_CENTILES = [0.05, 0.25, 0.5, 0.75, 0.95];

/**
 * Deterministic Mulberry32 PRNG for reproducible in-browser train/test splits.
 * @param {number} seed
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Seeded stratified train/test split. Handles singleton strata (n=1) by keeping them in train
 * so every batch level in test is guaranteed to appear in train.
 * @param {number} nRows
 * @param {string[] | null} strataKeys
 * @param {number} trainFraction - e.g. 0.8
 * @param {number} seed
 * @returns {{ trainIndices: number[], testIndices: number[] }}
 */
export function stratifiedSplit(nRows, strataKeys, trainFraction = 0.8, seed = 42) {
  const rng = mulberry32(seed);
  const groups = new Map();
  for (let i = 0; i < nRows; i++) {
    const key = strataKeys ? strataKeys[i] : '__all__';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }

  const trainIndices = [];
  const testIndices = [];
  const testFraction = 1 - trainFraction;

  for (const indices of groups.values()) {
    // Fisher-Yates shuffle
    const arr = indices.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    if (arr.length <= 1) {
      trainIndices.push(...arr);
      continue;
    }
    const nTest = Math.max(1, Math.min(arr.length - 1, Math.round(arr.length * testFraction)));
    for (let i = 0; i < nTest; i++) testIndices.push(arr[i]);
    for (let i = nTest; i < arr.length; i++) trainIndices.push(arr[i]);
  }

  trainIndices.sort((a, b) => a - b);
  testIndices.sort((a, b) => a - b);
  return { trainIndices, testIndices };
}

/**
 * Build batch-effect level maps from training batch columns (sorted lexicographically,
 * matching PCNtoolkit's np.unique ordering).
 * @param {string[][]} trainBatchCols - array of length B, each of length N_train
 * @param {string[]} batchNames
 * @returns {{ beMaps: Record<string, Record<string, number>>, batchLevelCounts: number[], encoded: Int32Array }}
 */
export function fitBatchMaps(trainBatchCols, batchNames) {
  const B = batchNames.length;
  const N = B > 0 ? trainBatchCols[0].length : 0;
  const beMaps = {};
  const batchLevelCounts = [];
  const encoded = new Int32Array(N * B);

  for (let d = 0; d < B; d++) {
    const col = trainBatchCols[d];
    const unique = [...new Set(col)].sort();
    const map = {};
    unique.forEach((lvl, idx) => {
      map[lvl] = idx;
    });
    beMaps[batchNames[d]] = map;
    batchLevelCounts.push(unique.length);
    for (let i = 0; i < N; i++) {
      encoded[i * B + d] = map[col[i]];
    }
  }
  return { beMaps, batchLevelCounts, encoded };
}

/**
 * Encode test batch columns using training beMaps, detecting unseen batch levels.
 * @param {string[][]} testBatchCols
 * @param {string[]} batchNames
 * @param {Record<string, Record<string, number>>} beMaps
 * @returns {{
 *   encoded: Int32Array,
 *   unseenRows: number[],
 *   unseenSummary: Array<{ column: string, level: string, count: number }>,
 * }}
 */
export function encodeBatchCols(testBatchCols, batchNames, beMaps) {
  const B = batchNames.length;
  const N = B > 0 ? testBatchCols[0].length : 0;
  const encoded = new Int32Array(N * B);
  const unseenCounts = new Map();
  const unseenRowSet = new Set();

  for (let d = 0; d < B; d++) {
    const colName = batchNames[d];
    const map = beMaps[colName];
    const col = testBatchCols[d];
    for (let i = 0; i < N; i++) {
      const val = col[i];
      if (Object.prototype.hasOwnProperty.call(map, val)) {
        encoded[i * B + d] = map[val];
      } else {
        encoded[i * B + d] = -1;
        unseenRowSet.add(i);
        const key = `${colName}\u0000${val}`;
        unseenCounts.set(key, (unseenCounts.get(key) ?? 0) + 1);
      }
    }
  }

  const unseenSummary = [...unseenCounts.entries()].map(([key, count]) => {
    const [column, level] = key.split('\u0000');
    return { column, level, count };
  });
  return {
    encoded,
    unseenRows: [...unseenRowSet].sort((a, b) => a - b),
    unseenSummary,
  };
}

/**
 * Fit a single response variable with NormativeModel scaling + BLR + evaluation.
 * @param {{
 *   responseName: string,
 *   trainX: Float64Array,
 *   nTrain: number,
 *   P: number,
 *   trainBe: Int32Array | null,
 *   trainY: Float64Array,
 *   testX: Float64Array,
 *   nTest: number,
 *   testBe: Int32Array | null,
 *   testY: Float64Array,
 *   testBatchKeys: string[] | null,
 *   batchLevelCounts: number[],
 *   inscalers: ReturnType<typeof createScaler>[],
 *   outscalerType: 'standardize' | 'minmax' | 'id' | 'none',
 *   blrOptions: object,
 *   centileLevels?: number[],
 * }} params
 */
export function fitPredictResponse(params) {
  const {
    responseName,
    trainX,
    nTrain,
    P,
    trainBe,
    trainY,
    testX,
    nTest,
    testBe,
    testY,
    testBatchKeys,
    batchLevelCounts,
    inscalers,
    outscalerType,
    blrOptions,
    centileLevels = DEFAULT_CENTILES,
  } = params;

  // Check for constant / zero-variance training response
  let yMin = Infinity;
  let yMax = -Infinity;
  for (let i = 0; i < nTrain; i++) {
    if (trainY[i] < yMin) yMin = trainY[i];
    if (trainY[i] > yMax) yMax = trainY[i];
  }
  if (yMax - yMin === 0) {
    return {
      responseName,
      skipped: true,
      skipReason: 'Zero variance (constant column) in training set.',
    };
  }

  // Scale Y on train
  const outscaler = createScaler(outscalerType);
  outscaler.fit(trainY);
  if (outscaler.type === 'standardize' && outscaler.std === 0) {
    return {
      responseName,
      skipped: true,
      skipReason: 'Zero standard deviation in training set.',
    };
  }
  const trainYScaled = outscaler.transform(trainY);
  const testYScaled = outscaler.transform(testY);

  // Fit BLR
  const blr = new BLR({ ...blrOptions, name: responseName });
  blr.fit(trainX, nTrain, P, trainBe, batchLevelCounts, trainYScaled);

  // Predict on test
  const { z, ys, s2 } = blr.forward(testX, nTest, P, testBe, testYScaled);
  const yhatScaled = blr.computeYhatScaled(ys, s2);
  const yhat = outscaler.inverseTransform(yhatScaled);
  const logp = blr.elemwiseLogp(ys, s2, testYScaled);

  const centiles = centileLevels.map((c) => {
    const zc = normPpf(c);
    const cScaled = blr.backwardScalar(ys, s2, zc);
    return outscaler.inverseTransform(cScaled);
  });

  // Scale predictive std back to Y space for linear models (or latent std for warped)
  const ysUnscaled = outscaler.inverseTransform(ys);
  const s2Unscaled = new Float64Array(nTest);
  const scaleFactor = outscaler.type === 'standardize'
    ? outscaler.std
    : outscaler.type === 'minmax'
      ? (outscaler.max - outscaler.min)
      : 1;
  for (let i = 0; i < nTest; i++) {
    s2Unscaled[i] = s2[i] * scaleFactor * scaleFactor;
  }

  // Flag test observations outside the training primary covariate range
  const primaryCol = blr.basisFunctionMean.basisColumn ?? 0;
  const xMinScaled = blr.basisFunctionMean.min;
  const xMaxScaled = blr.basisFunctionMean.max;
  const extrapolated = new Uint8Array(nTest);
  let extrapolatedCount = 0;
  for (let i = 0; i < nTest; i++) {
    const xv = testX[i * P + primaryCol];
    if (xv < xMinScaled || xv > xMaxScaled) {
      extrapolated[i] = 1;
      extrapolatedCount += 1;
    }
  }

  const metrics = evaluateResponse({
    y: testY,
    yhat,
    z,
    yScaled: testYScaled,
    logp,
    centileLevels,
    centiles,
    batchKeys: testBatchKeys,
  });

  return {
    responseName,
    skipped: false,
    blr,
    outscaler,
    inscalers,
    nTrain,
    nTest,
    z,
    yhat,
    ys: ysUnscaled,
    s2: s2Unscaled,
    ysScaled: ys,
    s2Scaled: s2,
    logp,
    centileLevels,
    centiles,
    extrapolated,
    extrapolatedCount,
    metrics,
    modelSummary: blr.toJSON(),
  };
}

/**
 * Evaluate smooth normative centile curves across a grid within the training covariate range
 * for a specific batch combination.
 * @param {{
 *   blr: BLR,
 *   outscaler: ReturnType<typeof createScaler>,
 *   inscalers: ReturnType<typeof createScaler>[],
 *   P: number,
 *   covariateMeans: number[],
 *   batchCodes: number[],
 *   centileLevels?: number[],
 *   nGrid?: number,
 * }} params
 */
export function evaluateCentileCurve(params) {
  const {
    blr,
    outscaler,
    inscalers,
    P,
    covariateMeans,
    batchCodes,
    centileLevels = DEFAULT_CENTILES,
    nGrid = 100,
  } = params;

  const primaryCol = blr.basisFunctionMean.basisColumn ?? 0;
  const primaryScaler = inscalers[primaryCol];
  const minRaw = primaryScaler.min;
  const maxRaw = primaryScaler.max;

  const xGridRaw = new Float64Array(nGrid);
  for (let i = 0; i < nGrid; i++) {
    xGridRaw[i] = minRaw + ((maxRaw - minRaw) * i) / (nGrid - 1);
  }

  const xGridScaled = new Float64Array(nGrid * P);
  const primaryScaled = primaryScaler.transform(xGridRaw);
  for (let p = 0; p < P; p++) {
    if (p === primaryCol) {
      for (let i = 0; i < nGrid; i++) xGridScaled[i * P + p] = primaryScaled[i];
    } else {
      const meanScaled = inscalers[p].transform([covariateMeans[p]])[0];
      for (let i = 0; i < nGrid; i++) xGridScaled[i * P + p] = meanScaled;
    }
  }

  const B = batchCodes.length;
  const beGrid = B > 0 ? new Int32Array(nGrid * B) : null;
  if (beGrid) {
    for (let i = 0; i < nGrid; i++) {
      for (let d = 0; d < B; d++) beGrid[i * B + d] = batchCodes[d];
    }
  }

  const { ys, s2 } = blr.ysS2(xGridScaled, nGrid, P, beGrid);
  const curves = centileLevels.map((c) => {
    const zc = normPpf(c);
    return outscaler.inverseTransform(blr.backwardScalar(ys, s2, zc));
  });

  return {
    x: xGridRaw,
    centileLevels,
    curves,
  };
}

/**
 * Reconstruct a fitted BLR and evaluate centile curves on the main thread from serialized
 * curve state (so cancelled/partial runs still render centile curves after worker termination).
 */
export function evaluateCentileCurveFromState(curveState, batchCodes, nGrid = 100) {
  const {
    modelSummary,
    L,
    batchLevelCounts,
    outscaler: outscalerData,
    inscalers: inscalersData,
    P,
    covariateMeans,
  } = curveState;

  const restoreScaler = (s) => {
    const sc = createScaler(s.scaler_type);
    sc.min = s.min;
    sc.max = s.max;
    if (s.scaler_type === 'standardize') {
      sc.mean = s.mean;
      sc.std = s.std;
    }
    sc.isFitted = true;
    return sc;
  };

  const outscaler = restoreScaler(outscalerData);
  const inscalers = inscalersData.map(restoreScaler);

  const bfJson = modelSummary.basis_function_mean;
  const basisType = bfJson.basis_function === 'BsplineBasisFunction'
    ? 'bspline'
    : bfJson.basis_function === 'PolynomialBasisFunction'
      ? 'polynomial'
      : 'linear';

  const blr = new BLR({
    name: modelSummary.name,
    basisType,
    basisOptions: {
      basisColumn: bfJson.basis_column,
      degree: bfJson.degree,
      nknots: bfJson.nknots,
      leftExpand: bfJson.left_expand,
      rightExpand: bfJson.right_expand,
      knotMethod: bfJson.knot_method,
      includeLinear: bfJson.include_linear,
    },
    fixedEffect: modelSummary.fixed_effect,
    fixedEffectSlope: modelSummary.fixed_effect_slope,
    warpName: modelSummary.warp_name,
    optimizer: modelSummary.optimizer,
  });
  blr.basisFunctionMean.min = bfJson.min;
  blr.basisFunctionMean.max = bfJson.max;
  if (bfJson.knots) blr.basisFunctionMean.knots = Float64Array.from(bfJson.knots);
  blr.basisFunctionMean.isFitted = true;
  blr.batchLevelCounts = batchLevelCounts;
  blr.D = modelSummary.D;
  blr.N = modelSummary.N;
  blr.hyp = Float64Array.from(modelSummary.hyp);
  blr.beta = modelSummary.beta;
  blr.alpha = Float64Array.from(modelSummary.alpha);
  blr.gamma = modelSummary.gamma ? Float64Array.from(modelSummary.gamma) : null;
  blr.m = Float64Array.from(modelSummary.m);
  blr.L = Float64Array.from(L);
  blr.isFitted = true;

  return evaluateCentileCurve({
    blr,
    outscaler,
    inscalers,
    P,
    covariateMeans,
    batchCodes,
    centileLevels: DEFAULT_CENTILES,
    nGrid,
  });
}
