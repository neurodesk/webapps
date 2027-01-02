// Projected box-bounded Levenberg-Marquardt nonlinear least-squares solver
// with analytical Jacobians and backtracking projected line search.
import { solveLinearSystem } from './linalg.js';

/**
 * Projected bounded Levenberg-Marquardt solver using exact analytical Jacobians.
 *
 * @param {(p: Float64Array, rOut: Float64Array, JOut: Float64Array) => void} evalResJac
 * @param {number} m Number of residuals
 * @param {ArrayLike<number>} p0 Initial parameter vector (length k)
 * @param {ArrayLike<number>} lb Lower bounds (length k)
 * @param {ArrayLike<number>} ub Upper bounds (length k)
 * @param {{ maxIter?: number, ftol?: number, xtol?: number, gtol?: number, lambda0?: number }} [opts]
 */
export function solveBoundedLM(evalResJac, m, p0, lb, ub, opts = {}) {
  const k = p0.length;
  const maxIter = opts.maxIter ?? 150;
  const ftol = opts.ftol ?? 1e-13;
  const xtol = opts.xtol ?? 1e-11;
  const gtol = opts.gtol ?? 1e-11;

  const p = new Float64Array(k);
  const pTrial = new Float64Array(k);
  for (let j = 0; j < k; j += 1) {
    p[j] = Math.min(ub[j], Math.max(lb[j], p0[j]));
  }

  const r = new Float64Array(m);
  const rTrial = new Float64Array(m);
  const J = new Float64Array(m * k);
  const JTrial = new Float64Array(m * k);
  const JtJ = new Float64Array(k * k);
  const grad = new Float64Array(k);
  const H = new Float64Array(k * k);
  const negG = new Float64Array(k);
  const freeIdx = new Int32Array(k);

  evalResJac(p, r, J);
  let cost = 0;
  for (let i = 0; i < m; i += 1) cost += 0.5 * r[i] * r[i];

  let lambda = opts.lambda0 ?? 1e-3;
  let converged = false;
  let iter = 0;

  for (; iter < maxIter; iter += 1) {
    JtJ.fill(0);
    grad.fill(0);
    for (let i = 0; i < m; i += 1) {
      const ri = r[i];
      const row = i * k;
      for (let a = 0; a < k; a += 1) {
        const Ja = J[row + a];
        grad[a] += Ja * ri;
        for (let b = a; b < k; b += 1) {
          JtJ[a * k + b] += Ja * J[row + b];
        }
      }
    }
    for (let a = 0; a < k; a += 1) {
      for (let b = 0; b < a; b += 1) {
        JtJ[a * k + b] = JtJ[b * k + a];
      }
    }

    let pgMax = 0;
    let nFree = 0;
    for (let j = 0; j < k; j += 1) {
      const atLower = p[j] <= lb[j] + 1e-14 && grad[j] > 0;
      const atUpper = p[j] >= ub[j] - 1e-14 && grad[j] < 0;
      const fixed = ub[j] <= lb[j];
      if (!atLower && !atUpper && !fixed) {
        const ag = Math.abs(grad[j]);
        if (ag > pgMax) pgMax = ag;
        freeIdx[nFree] = j;
        nFree += 1;
      }
    }
    if (pgMax <= gtol || nFree === 0) {
      converged = true;
      break;
    }

    let accepted = false;
    for (let inner = 0; inner < 12; inner += 1) {
      for (let a = 0; a < nFree; a += 1) {
        const ja = freeIdx[a];
        negG[a] = -grad[ja];
        for (let b = 0; b < nFree; b += 1) {
          const jb = freeIdx[b];
          let v = JtJ[ja * k + jb];
          if (a === b) {
            const scale = Math.max(v, 1e-8);
            v += lambda * scale;
          }
          H[a * nFree + b] = v;
        }
      }

      const step = solveLinearSystem(H, negG, nFree);
      if (!step) {
        lambda *= 10;
        continue;
      }

      for (let j = 0; j < k; j += 1) pTrial[j] = p[j];
      let stepNorm = 0;
      let pNorm = 1;
      for (let a = 0; a < nFree; a += 1) {
        const j = freeIdx[a];
        const nv = Math.min(ub[j], Math.max(lb[j], p[j] + step[a]));
        const dp = nv - p[j];
        stepNorm += dp * dp;
        pNorm += p[j] * p[j];
        pTrial[j] = nv;
      }

      evalResJac(pTrial, rTrial, JTrial);
      let trialCost = 0;
      for (let i = 0; i < m; i += 1) trialCost += 0.5 * rTrial[i] * rTrial[i];

      if (Number.isFinite(trialCost) && trialCost < cost) {
        const dCost = cost - trialCost;
        p.set(pTrial);
        r.set(rTrial);
        J.set(JTrial);
        cost = trialCost;
        lambda = Math.max(1e-12, lambda * 0.3);
        accepted = true;

        if (
          dCost <= ftol * Math.max(1e-16, cost)
          || Math.sqrt(stepNorm) <= xtol * Math.sqrt(pNorm)
        ) {
          converged = true;
        }
        break;
      }

      let alpha = 0.5;
      let lsAccepted = false;
      for (let ls = 0; ls < 4; ls += 1) {
        for (let j = 0; j < k; j += 1) pTrial[j] = p[j];
        for (let a = 0; a < nFree; a += 1) {
          const j = freeIdx[a];
          pTrial[j] = Math.min(ub[j], Math.max(lb[j], p[j] + alpha * step[a]));
        }
        evalResJac(pTrial, rTrial, JTrial);
        let lsCost = 0;
        for (let i = 0; i < m; i += 1) lsCost += 0.5 * rTrial[i] * rTrial[i];
        if (Number.isFinite(lsCost) && lsCost < cost) {
          const dCost = cost - lsCost;
          p.set(pTrial);
          r.set(rTrial);
          J.set(JTrial);
          cost = lsCost;
          lsAccepted = true;
          accepted = true;
          if (dCost <= ftol * Math.max(1e-16, cost)) converged = true;
          break;
        }
        alpha *= 0.5;
      }
      if (lsAccepted) break;

      lambda = Math.min(1e12, lambda * 5);
    }

    if (converged || !accepted) {
      if (!accepted) converged = pgMax <= 1e-6;
      break;
    }
  }

  let hitBound = false;
  for (let j = 0; j < k; j += 1) {
    if (ub[j] > lb[j]) {
      const tol = 1e-7 * Math.max(1, Math.abs(ub[j] - lb[j]));
      if (p[j] <= lb[j] + tol || p[j] >= ub[j] - tol) {
        hitBound = true;
        break;
      }
    }
  }

  const rmse = Math.sqrt((2 * cost) / Math.max(1, m));
  return { params: p, cost, rmse, iterations: iter, converged, hitBound };
}
