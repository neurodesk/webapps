/**
 * Bayesian Linear Regression (BLR) matching PCNtoolkit v1.4.1
 * (pcntoolkit/regression_model/blr.py).
 */

import {
  cholesky,
  choleskyLogDet,
  choleskySolve,
  matMulAtA,
  matVec,
  matVecAt,
  predictiveEpistemicVar,
} from './linalg.js';
import { createBasisFunction, createDesignMatrix } from './basis.js';
import { createWarp } from './warp.js';
import { fminLbfgsB, fminNelderMead } from './lbfgsb.js';
import { normPdf } from './stats.js';

const LOG_2PI = Math.log(2 * Math.PI);
const DBL_MAX = Number.MAX_VALUE;

export class BLR {
  /**
   * @param {{
   *   name?: string,
   *   basisType?: 'bspline' | 'polynomial' | 'linear',
   *   basisOptions?: object,
   *   fixedEffect?: boolean,
   *   fixedEffectSlope?: boolean,
   *   fixedEffectSlopeIndices?: number[] | null,
   *   warpName?: string | null,
   *   optimizer?: 'l-bfgs-b' | 'nelder-mead',
   *   lBfgsBL?: number,
   *   lBfgsBEpsilon?: number,
   *   lBfgsBNorm?: 'l1' | 'l2',
   *   ard?: boolean,
   *   hyp0?: number[] | null,
   * }} [options]
   */
  constructor(options = {}) {
    this.name = options.name ?? 'blr';
    this.basisType = options.basisType ?? 'bspline';
    this.basisOptions = options.basisOptions ?? {};
    this.basisFunctionMean = createBasisFunction(this.basisType, this.basisOptions);
    this.fixedEffect = options.fixedEffect ?? true;
    this.fixedEffectSlope = options.fixedEffectSlope ?? false;
    this.fixedEffectSlopeIndices = options.fixedEffectSlopeIndices ?? null;
    this.warpName = options.warpName ?? null;
    this.warp = createWarp(this.warpName);
    this.nGamma = this.warp ? this.warp.nParams : 0;
    this.optimizer = (options.optimizer ?? 'l-bfgs-b').toLowerCase();
    this.lBfgsBL = options.lBfgsBL ?? 0.1;
    this.lBfgsBEpsilon = options.lBfgsBEpsilon ?? 0.1;
    this.lBfgsBNorm = (options.lBfgsBNorm ?? 'l2').toLowerCase();
    this.ard = options.ard ?? false;
    this.hyp0 = options.hyp0 ?? null;

    this.isFitted = false;
    this.batchLevelCounts = [];
    this.D = 0;
    this.N = 0;
    this.hyp = null;
    this.nlZ = NaN;
    this.penalizedNlZ = NaN;
    this.beta = NaN;
    this.alpha = null;
    this.gamma = null;
    this.A = null;
    this.L = null;
    this.m = null;
    this.optimizerInfo = null;
  }

  /**
   * Build design matrix Phi for covariates X (N x P) and encoded batch effects be (N x B).
   * @param {Float64Array} X
   * @param {number} N
   * @param {number} P
   * @param {Int32Array | null} be
   * @param {number[]} batchLevelCounts
   */
  buildPhi(X, N, P, be, batchLevelCounts) {
    if (!this.basisFunctionMean.isFitted) {
      this.basisFunctionMean.fit(X, N, P);
    }
    const transformed = this.basisFunctionMean.transform(X, N, P);
    const slopeIndices = this.fixedEffectSlopeIndices ?? [this.basisFunctionMean.basisColumn ?? 0];
    return createDesignMatrix(transformed.data, N, transformed.cols, be, batchLevelCounts, {
      linear: true,
      intercept: true,
      fixedEffect: this.fixedEffect && batchLevelCounts.length > 0,
      fixedEffectSlope: this.fixedEffectSlope && batchLevelCounts.length > 0,
      fixedEffectSlopeIndices: slopeIndices,
      rawX: X,
      rawP: P,
    });
  }

  /**
   * Parse hyperparameter vector hyp into { alpha (Float64Array), beta (number), gamma (Float64Array | null) }.
   * @param {ArrayLike<number>} hyp
   */
  parseHyps(hyp) {
    const beta = Math.exp(hyp[0]);
    let offset = 1;
    let gamma = null;
    if (this.warp) {
      gamma = new Float64Array(this.nGamma);
      for (let i = 0; i < this.nGamma; i++) gamma[i] = hyp[offset + i];
      offset += this.nGamma;
    }
    const nAlpha = hyp.length - offset;
    const alpha = new Float64Array(nAlpha);
    for (let i = 0; i < nAlpha; i++) alpha[i] = Math.exp(hyp[offset + i]);
    return { alpha, beta, gamma };
  }

  /**
   * Evaluate negative marginal log-likelihood nlZ at hyp, using precomputed PhiTPhi for speed.
   * Returns { nlZ, L, m, A } or { nlZ: DBL_MAX } on failure.
   */
  evaluateLoglik(hyp, Phi, PhiTPhi, y, N, D) {
    const { alpha, beta, gamma } = this.parseHyps(hyp);
    if (!Number.isFinite(beta) || beta <= 0) return { nlZ: DBL_MAX };
    for (let i = 0; i < alpha.length; i++) {
      if (!Number.isFinite(alpha[i]) || alpha[i] <= 0) return { nlZ: DBL_MAX };
    }

    let yEff = y;
    let warpLogDet = 0;
    if (this.warp) {
      yEff = this.warp.f(y, gamma);
      const df = this.warp.df(y, gamma);
      for (let i = 0; i < N; i++) {
        const yi = yEff[i];
        const dfi = df[i];
        if (!Number.isFinite(yi) || !Number.isFinite(dfi) || dfi <= 0) {
          return { nlZ: DBL_MAX };
        }
        warpLogDet += Math.log(dfi);
      }
    }

    // A = beta * Phi^T Phi + diag(alpha)
    const A = new Float64Array(D * D);
    for (let i = 0; i < D * D; i++) A[i] = beta * PhiTPhi[i];
    if (alpha.length === 1) {
      const a0 = alpha[0];
      for (let i = 0; i < D; i++) A[i * D + i] += a0;
    } else {
      for (let i = 0; i < D; i++) A[i * D + i] += alpha[i];
    }

    const L = cholesky(A, D);
    if (!L) return { nlZ: DBL_MAX };

    const phiTy = matVecAt(Phi, yEff, N, D);
    for (let i = 0; i < D; i++) phiTy[i] *= beta;
    const m = choleskySolve(L, phiTy, D);

    // Residuals and quadratic forms
    const pred = matVec(Phi, m, N, D);
    let dataTerm = 0;
    for (let i = 0; i < N; i++) {
      const r = yEff[i] - pred[i];
      dataTerm += r * r;
    }
    dataTerm *= beta;

    let priorTerm = 0;
    let logdetSigmaA = 0;
    if (alpha.length === 1) {
      const a0 = alpha[0];
      for (let i = 0; i < D; i++) priorTerm += m[i] * m[i];
      priorTerm *= a0;
      logdetSigmaA = -D * Math.log(a0);
    } else {
      for (let i = 0; i < D; i++) {
        priorTerm += alpha[i] * m[i] * m[i];
        logdetSigmaA -= Math.log(alpha[i]);
      }
    }

    const logdetSigmaN = -N * Math.log(beta);
    const logdetA = choleskyLogDet(L, D);

    let nlZ = -0.5 * (
      -N * LOG_2PI
      - logdetSigmaN
      - logdetSigmaA
      - dataTerm
      - priorTerm
      - logdetA
    );
    if (this.warp) {
      nlZ -= warpLogDet;
    }
    if (!Number.isFinite(nlZ)) return { nlZ: DBL_MAX };
    return { nlZ, L, m, A, alpha, beta, gamma };
  }

  /**
   * Penalized negative log-likelihood matching BLR.penalized_loglik().
   */
  evaluatePenalizedLoglik(hyp, Phi, PhiTPhi, y, N, D) {
    const res = this.evaluateLoglik(hyp, Phi, PhiTPhi, y, N, D);
    if (res.nlZ === DBL_MAX) return DBL_MAX;
    let penalty = 0;
    if (this.lBfgsBNorm === 'l1') {
      for (let i = 0; i < hyp.length; i++) penalty += Math.abs(hyp[i]);
    } else {
      let sq = 0;
      for (let i = 0; i < hyp.length; i++) sq += hyp[i] * hyp[i];
      penalty = Math.sqrt(sq);
    }
    const val = res.nlZ + this.lBfgsBL * penalty;
    return Number.isFinite(val) ? val : DBL_MAX;
  }

  /**
   * Fit BLR model to training data.
   * @param {Float64Array} X - N x P scaled covariates
   * @param {number} N
   * @param {number} P
   * @param {Int32Array | null} be - N x B encoded batch effects
   * @param {number[]} batchLevelCounts
   * @param {Float64Array} y - length N scaled responses
   */
  fit(X, N, P, be, batchLevelCounts, y) {
    this.N = N;
    this.batchLevelCounts = [...batchLevelCounts];
    const { data: Phi, cols: D } = this.buildPhi(X, N, P, be, batchLevelCounts);
    this.D = D;
    const PhiTPhi = matMulAtA(Phi, N, D);

    const nAlpha = this.ard ? D : 1;
    const nHyp = 1 + this.nGamma + nAlpha;
    const hyp0 = this.hyp0 ? Float64Array.from(this.hyp0) : new Float64Array(nHyp).fill(1.0);

    let optResult;
    if (this.optimizer === 'l-bfgs-b') {
      optResult = fminLbfgsB(
        (h) => this.evaluatePenalizedLoglik(h, Phi, PhiTPhi, y, N, D),
        hyp0,
        {
          m: 10,
          factr: 1e7,
          pgtol: 1e-5,
          epsilon: this.lBfgsBEpsilon,
          maxls: 20,
        },
      );
    } else if (this.optimizer === 'nelder-mead') {
      optResult = fminNelderMead(
        (h) => this.evaluateLoglik(h, Phi, PhiTPhi, y, N, D).nlZ,
        hyp0,
      );
    } else {
      throw new Error(`Unsupported optimizer: ${this.optimizer}`);
    }

    // Recompute posterior at final hyp (PCNtoolkit issue #550 fix)
    const finalEval = this.evaluateLoglik(optResult.x, Phi, PhiTPhi, y, N, D);
    if (finalEval.nlZ === DBL_MAX || !finalEval.L) {
      throw new Error('BLR posterior Cholesky factorization failed at final hyperparameters.');
    }

    this.hyp = Float64Array.from(optResult.x);
    this.nlZ = finalEval.nlZ;
    this.penalizedNlZ = optResult.fun;
    this.L = finalEval.L;
    this.A = finalEval.A;
    this.m = finalEval.m;
    this.alpha = finalEval.alpha;
    this.beta = finalEval.beta;
    this.gamma = finalEval.gamma;
    this.optimizerInfo = {
      optimizer: this.optimizer,
      status: optResult.status,
      message: optResult.message,
      nit: optResult.nit,
      nfev: optResult.nfev,
      warnflag: optResult.warnflag,
    };
    this.isFitted = true;
    return this;
  }

  /**
   * Compute predictive mean ys and predictive variance s2 in latent (warped/scaled) space.
   */
  ysS2(X, N, P, be) {
    if (!this.isFitted) throw new Error('BLR model is not fitted.');
    const { data: Phi, cols: D } = this.buildPhi(X, N, P, be, this.batchLevelCounts);
    const ys = matVec(Phi, this.m, N, D);
    const epistemic = predictiveEpistemicVar(Phi, this.L, N, D);
    const s2n = 1.0 / this.beta;
    const s2 = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      s2[i] = s2n + epistemic[i];
    }
    return { ys, s2 };
  }

  /**
   * Map scaled Y values to normative Z-scores.
   */
  forward(X, N, P, be, y) {
    const { ys, s2 } = this.ysS2(X, N, P, be);
    const yEff = this.warp ? this.warp.f(y, this.gamma) : y;
    const z = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      z[i] = (yEff[i] - ys[i]) / Math.sqrt(s2[i]);
    }
    return { z, ys, s2 };
  }

  /**
   * Map a constant Z value (e.g. normPpf(centile)) to scaled Y space.
   */
  backwardScalar(ys, s2, zScalar) {
    const N = ys.length;
    const out = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      out[i] = zScalar * Math.sqrt(s2[i]) + ys[i];
    }
    return this.warp ? this.warp.invf(out, this.gamma) : out;
  }

  /**
   * Compute predicted mean Yhat in scaled Y space, matching RegressionModel.compute_yhat().
   * For unwarped Gaussian BLR, E[Y] = ys exactly.
   * For warped BLR, integrates backward(z) over 200 points in [-4, 4] weighted by norm.pdf(z).
   */
  computeYhatScaled(ys, s2) {
    if (!this.warp) return Float64Array.from(ys);
    const N = ys.length;
    const nSamples = 200;
    const out = new Float64Array(N);
    let pdfSum = 0;
    for (let s = 0; s < nSamples; s++) {
      const zVal = -4.0 + (8.0 * s) / (nSamples - 1);
      const w = normPdf(zVal);
      pdfSum += w;
      const ySlice = this.backwardScalar(ys, s2, zVal);
      for (let i = 0; i < N; i++) out[i] += ySlice[i] * w;
    }
    for (let i = 0; i < N; i++) out[i] /= pdfSum;
    return out;
  }

  /**
   * Compute per-observation log-probability in scaled Y space (including warp Jacobian).
   */
  elemwiseLogp(ys, s2, y) {
    const N = ys.length;
    const yEff = this.warp ? this.warp.f(y, this.gamma) : y;
    const df = this.warp ? this.warp.df(y, this.gamma) : null;
    const logp = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const diff = yEff[i] - ys[i];
      let lp = -0.5 * (LOG_2PI + Math.log(s2[i]) + (diff * diff) / s2[i]);
      if (df) lp += Math.log(df[i]);
      logp[i] = lp;
    }
    return logp;
  }

  toJSON() {
    return {
      name: this.name,
      type: 'BLR',
      is_fitted: this.isFitted,
      fixed_effect: this.fixedEffect,
      fixed_effect_slope: this.fixedEffectSlope,
      warp_name: this.warpName,
      optimizer: this.optimizer,
      optimizer_info: this.optimizerInfo,
      basis_function_mean: this.basisFunctionMean.toJSON(),
      D: this.D,
      N: this.N,
      hyp: this.hyp ? Array.from(this.hyp) : null,
      nlZ: this.nlZ,
      beta: this.beta,
      alpha: this.alpha ? Array.from(this.alpha) : null,
      gamma: this.gamma ? Array.from(this.gamma) : null,
      m: this.m ? Array.from(this.m) : null,
    };
  }
}
