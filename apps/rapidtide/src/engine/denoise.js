// GLM lag-shifted physiological sLFO denoising matching rapidtide.workflows.regressfrommaps
// and rapidtide.linfitfiltpass. Pure ESM, zero DOM dependencies.

import { FastResampler } from "./resample.js";

/**
 * Perform voxel-wise OLS linear regression of `y(t)` on `[1, x(t)]`:
 *   y(t) = intercept + beta * x(t) + residual(t)
 * Matches rapidtide.linfitfiltpass._procOneRegressionFitItem (univariate case)
 * and sklearn LinearRegression(fit_intercept=True).
 */
export function fitUnivariateOls(x, y) {
  const n = y.length;
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i += 1) {
    meanX += x[i];
    meanY += y[i];
  }
  meanX /= n;
  meanY /= n;

  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = x[i] - meanX;
    const dy = y[i] - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }

  if (sxx <= 1e-18 || syy <= 1e-18) {
    return { intercept: meanY, beta: 0, r2: 0, r: 0 };
  }
  const beta = sxy / sxx;
  const intercept = meanY - beta * meanX;
  const r2 = Math.max(0, Math.min(1, (sxy * sxy) / (sxx * syy)));
  const r = (beta < 0 ? -1 : 1) * Math.sqrt(r2);
  return { intercept, beta, r2, r };
}

/**
 * Regress voxel-specific lag-shifted sLFO probe regressor from 4D BOLD data.
 *
 * Produces:
 *  - denoisedBold: Float32Array (4D frame-major: t * nVox + v), raw BOLD minus beta * ev(t - lag)
 *  - glmR2: Float32Array (3D), fraction of voxel BOLD variance explained by shifted sLFO
 *  - fitCoeff: Float32Array (3D), GLM regression slope (beta)
 *  - fitNorm: Float32Array (3D), percent signal change beta / mean
 *  - noiseRemoved: Float64Array (nt), spatial variance of removed signal at each TR
 *  - varianceExplainedPct: overall percent variance removed across fitted brain voxels.
 */
export function regressOutSLFO({
  boldData,
  dims: [nx, ny, nz, nt],
  validVoxels,
  initialX,
  lagTimes,
  fitMask,
  regressorTimeAxis,
  regressorValues,
}) {
  const nVox = nx * ny * nz;
  const resampler = new FastResampler(regressorTimeAxis, regressorValues);

  // Copy raw BOLD into denoised output so unmasked / unfitted voxels stay intact
  const denoisedBold = Float32Array.from(boldData);
  const glmR2 = new Float32Array(nVox);
  const fitCoeff = new Float32Array(nVox);
  const fitNorm = new Float32Array(nVox);
  const removedSum = new Float64Array(nt);
  const removedSqSum = new Float64Array(nt);

  const ev = new Float64Array(nt);
  const y = new Float64Array(nt);
  let totalInitialVar = 0;
  let totalResidualVar = 0;
  let denoisedCount = 0;

  for (let i = 0; i < validVoxels.length; i += 1) {
    if (!fitMask[i]) continue;
    const vox = validVoxels[i];
    const lag = lagTimes[i];

    // Evaluate shifted sLFO regressor: ev(t) = sLFO(t - lag)
    resampler.shiftedAt(initialX, lag, ev);

    let meanY = 0;
    for (let t = 0; t < nt; t += 1) {
      const val = boldData[t * nVox + vox];
      y[t] = val;
      meanY += val;
    }
    meanY /= nt;

    const { intercept, beta, r2 } = fitUnivariateOls(ev, y);
    glmR2[vox] = r2;
    fitCoeff[vox] = beta;
    fitNorm[vox] = Math.abs(intercept) > 1e-9 ? beta / intercept : 0;

    let initSs = 0;
    let residSs = 0;
    let residMean = 0;
    for (let t = 0; t < nt; t += 1) {
      const rem = beta * ev[t];
      const cleaned = y[t] - rem;
      denoisedBold[t * nVox + vox] = cleaned;
      removedSum[t] += rem;
      removedSqSum[t] += rem * rem;
      const d0 = y[t] - meanY;
      initSs += d0 * d0;
      residMean += cleaned;
    }
    residMean /= nt;
    for (let t = 0; t < nt; t += 1) {
      const dr = denoisedBold[t * nVox + vox] - residMean;
      residSs += dr * dr;
    }
    totalInitialVar += initSs / nt;
    totalResidualVar += residSs / nt;
    denoisedCount += 1;
  }

  const noiseRemoved = new Float64Array(nt);
  if (denoisedCount > 0) {
    for (let t = 0; t < nt; t += 1) {
      const m = removedSum[t] / denoisedCount;
      noiseRemoved[t] = Math.max(0, removedSqSum[t] / denoisedCount - m * m);
    }
  }

  const varianceExplainedPct =
    totalInitialVar > 0 ? Math.max(0, (1 - totalResidualVar / totalInitialVar) * 100) : 0;

  return {
    denoisedBold,
    glmR2,
    fitCoeff,
    fitNorm,
    noiseRemoved,
    denoisedCount,
    varianceExplainedPct,
  };
}
