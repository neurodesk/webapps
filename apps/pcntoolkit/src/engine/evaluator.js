/**
 * Normative model evaluation metrics matching PCNtoolkit v1.4.1 (pcntoolkit/util/evaluator.py).
 */

import {
  adjustedKurtosis,
  adjustedSkewness,
  shapiroWilkW,
  spearmanRho,
} from './stats.js';

const LOG_2PI = Math.log(2 * Math.PI);

/**
 * Baseline Gaussian log-probability on scaled Y (matching NormativeModel.elemwise_logp_baseline_model).
 * Note: PCNtoolkit 1.4.1 computes baseline mean and std from the evaluated (test) scaled Y.
 * @param {Float64Array} yScaled
 * @returns {Float64Array}
 */
export function baselineGaussianLogp(yScaled) {
  const n = yScaled.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += yScaled[i];
  mean /= n;
  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const d = yScaled[i] - mean;
    varSum += d * d;
  }
  const sigma2 = varSum / n;
  const out = new Float64Array(n);
  if (sigma2 <= 0) {
    out.fill(NaN);
    return out;
  }
  const c = -0.5 * (LOG_2PI + Math.log(sigma2));
  for (let i = 0; i < n; i++) {
    const d = yScaled[i] - mean;
    out[i] = c - (d * d) / (2 * sigma2);
  }
  return out;
}

/**
 * Evaluate all PCNtoolkit v1.4.1 metrics for a single response variable.
 * @param {{
 *   y: Float64Array,
 *   yhat: Float64Array,
 *   z: Float64Array,
 *   yScaled: Float64Array,
 *   logp: Float64Array,
 *   centileLevels: number[],
 *   centiles: Float64Array[],
 *   batchKeys?: string[] | null,
 * }} input
 */
export function evaluateResponse(input) {
  const { y, yhat, z, yScaled, logp, centileLevels, centiles, batchKeys } = input;
  const n = y.length;

  let yMean = 0;
  let errMean = 0;
  let mse = 0;
  let mapeSum = 0;

  for (let i = 0; i < n; i++) {
    yMean += y[i];
    const e = y[i] - yhat[i];
    errMean += e;
    mse += e * e;
    // Matches sklearn.metrics.mean_absolute_percentage_error (eps = finfo(float64).eps)
    mapeSum += Math.abs(e) / Math.max(Math.abs(y[i]), Number.EPSILON);
  }
  yMean /= n;
  errMean /= n;
  mse /= n;

  let yVar = 0;
  let errVar = 0;
  for (let i = 0; i < n; i++) {
    const dy = y[i] - yMean;
    yVar += dy * dy;
    const de = (y[i] - yhat[i]) - errMean;
    errVar += de * de;
  }
  yVar /= n;
  errVar /= n;

  const RMSE = Math.sqrt(mse);
  const SMSE = yVar !== 0 ? mse / yVar : 0;
  const R2 = yVar !== 0 ? 1 - mse / yVar : 0;
  const EXPV = yVar !== 0 ? 1 - errVar / yVar : 0;
  const MAPE = mapeSum / n;
  const { rho: Rho, p: Rho_p } = spearmanRho(y, yhat);

  let mllSum = 0;
  for (let i = 0; i < n; i++) mllSum += -logp[i];
  const MLL = mllSum / n;

  const baseLogp = baselineGaussianLogp(yScaled);
  let baseMllSum = 0;
  for (let i = 0; i < n; i++) baseMllSum += -baseLogp[i];
  const MSLL = MLL - baseMllSum / n;

  const Skewness = adjustedSkewness(z);
  const Kurtosis = adjustedKurtosis(z);
  const ShapiroW = shapiroWilkW(z);

  // Unstratified MACE: mean(|c - mean(centile_c >= y)|)
  let unstratMace = 0;
  for (let ci = 0; ci < centileLevels.length; ci++) {
    const cCurve = centiles[ci];
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (cCurve[i] >= y[i]) count += 1;
    }
    unstratMace += Math.abs(centileLevels[ci] - count / n);
  }
  const MACE_unstratified = unstratMace / centileLevels.length;

  // Batch-stratified MACE (matching Evaluator._evaluate_mace in PCNtoolkit 1.4.1)
  let MACE = MACE_unstratified;
  if (batchKeys && batchKeys.length === n) {
    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const k = batchKeys[i];
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(i);
    }
    if (groups.size > 0) {
      let groupMaceSum = 0;
      for (const indices of groups.values()) {
        let gm = 0;
        for (let ci = 0; ci < centileLevels.length; ci++) {
          const cCurve = centiles[ci];
          let count = 0;
          for (const idx of indices) {
            if (cCurve[idx] >= y[idx]) count += 1;
          }
          gm += Math.abs(centileLevels[ci] - count / indices.length);
        }
        groupMaceSum += gm / centileLevels.length;
      }
      MACE = groupMaceSum / groups.size;
    }
  }

  let outlier196Count = 0;
  let outlier258Count = 0;
  for (let i = 0; i < n; i++) {
    const az = Math.abs(z[i]);
    if (az > 1.96) outlier196Count += 1;
    if (az > 2.58) outlier258Count += 1;
  }

  return {
    EXPV,
    Rho,
    Rho_p,
    R2,
    RMSE,
    SMSE,
    MSLL,
    MLL,
    MACE,
    MACE_unstratified,
    MAPE,
    ShapiroW,
    Skewness,
    Kurtosis,
    nEvaluated: n,
    outlier196Count,
    outlier196Pct: (100 * outlier196Count) / n,
    outlier258Count,
    outlier258Pct: (100 * outlier258Count) / n,
  };
}
