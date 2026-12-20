// Biophysical FRAP recovery model fitting:
// - Constant null model (baseline for significance gating)
// - Single-exponential recovery: y0 + A * (1 - exp(-k * tau))
// - Double-exponential recovery: y0 + A1 * (1 - exp(-k1 * tau)) + A2 * (1 - exp(-k2 * tau))
// - Soumpasis (1983) circular-bleach 2D diffusion: y0 + A * (I0e(2*tauD/tau) + I1e(2*tauD/tau))
//
// Fitting uses Stage-1 VarPro coarse search (exact active-set bounded linear least squares with
// signed intercept y0 and non-negative amplitudes A_i) followed by Stage-2 multi-start
// box-bounded Levenberg-Marquardt with exact analytic Jacobians and scale-invariant cosine
// optimality, plus Gauss-Newton covariance SEs, exact implicit-differentiation SE for 2-exp
// half-time, AICc model selection, identifiability guards, and lag-1 autocorrelation diagnostics.

import {
  SOUMPASIS_T_HALF_OVER_TAU_D,
  soumpasisDPhiDTauD,
  soumpasisPhi,
} from "./bessel.js";

const LN2 = Math.LN2;

// Explicit box bounds (in double/single/full-scale units)
const Y0_LOWER = -0.5;
const Y0_UPPER = 1.25;
const A_LOWER = 0.0;
const A_UPPER = 2.0;

// --- Small dense linear algebra (2x2 .. 5x5) ---

function solveLinearSystem(A, b) {
  const m = b.length;
  const M = Array.from({ length: m }, (_, i) => Float64Array.from([...A[i], b[i]]));
  for (let col = 0; col < m; col++) {
    let piv = col;
    let pivAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < m; r++) {
      const a = Math.abs(M[r][col]);
      if (a > pivAbs) {
        pivAbs = a;
        piv = r;
      }
    }
    if (!(pivAbs > 1e-15)) return null;
    if (piv !== col) {
      const tmp = M[col];
      M[col] = M[piv];
      M[piv] = tmp;
    }
    const diag = M[col][col];
    for (let c = col; c <= m; c++) M[col][c] /= diag;
    for (let r = 0; r < m; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let c = col; c <= m; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Float64Array(m);
  for (let i = 0; i < m; i++) x[i] = M[i][m];
  return x;
}

function invertSymmetric(A) {
  const m = A.length;
  const M = Array.from({ length: m }, (_, i) => {
    const row = new Float64Array(2 * m);
    for (let j = 0; j < m; j++) row[j] = A[i][j];
    row[m + i] = 1;
    return row;
  });
  for (let col = 0; col < m; col++) {
    let piv = col;
    let pivAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < m; r++) {
      const a = Math.abs(M[r][col]);
      if (a > pivAbs) {
        pivAbs = a;
        piv = r;
      }
    }
    if (!(pivAbs > 1e-15)) return null;
    if (piv !== col) {
      const tmp = M[col];
      M[col] = M[piv];
      M[piv] = tmp;
    }
    const diag = M[col][col];
    for (let c = 0; c < 2 * m; c++) M[col][c] /= diag;
    for (let r = 0; r < m; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let c = 0; c < 2 * m; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row) => row.slice(m));
}

function matrixNorm1(A) {
  const m = A.length;
  let maxCol = 0;
  for (let j = 0; j < m; j++) {
    let s = 0;
    for (let i = 0; i < m; i++) s += Math.abs(A[i][j]);
    if (s > maxCol) maxCol = s;
  }
  return maxCol;
}

/**
 * Exact bounded linear least squares for 2 parameters [y0, A] with box bounds:
 *   y0 in [lo0, hi0], A in [lo1, hi1], minimizing ||y0 + A*phi - y||^2.
 */
function solveBoundedLinear2(phi, y, lo0, hi0, lo1, hi1) {
  const n = y.length;
  let s1 = 0;
  let s11 = 0;
  let sy = 0;
  let s1y = 0;
  for (let i = 0; i < n; i++) {
    const p = phi[i];
    const yi = y[i];
    s1 += p;
    s11 += p * p;
    sy += yi;
    s1y += p * yi;
  }

  let bestX = [Math.min(hi0, Math.max(lo0, sy / n)), Math.max(lo1, 0)];
  let bestSse = Infinity;
  const evalCand = (c0, c1) => {
    if (c0 < lo0 - 1e-12 || c0 > hi0 + 1e-12 || c1 < lo1 - 1e-12 || c1 > hi1 + 1e-12) return;
    const x0 = Math.min(hi0, Math.max(lo0, c0));
    const x1 = Math.min(hi1, Math.max(lo1, c1));
    let sse = 0;
    for (let i = 0; i < n; i++) {
      const r = x0 + x1 * phi[i] - y[i];
      sse += r * r;
    }
    if (sse < bestSse) {
      bestSse = sse;
      bestX = [x0, x1];
    }
  };

  // Unconstrained 2x2 solution
  const det = n * s11 - s1 * s1;
  if (Math.abs(det) > 1e-15) {
    evalCand((s11 * sy - s1 * s1y) / det, (n * s1y - s1 * sy) / det);
  }
  // 1D boundary faces (4 edges + 4 corners)
  for (const c1 of [lo1, hi1]) {
    const c0 = (sy - c1 * s1) / n;
    evalCand(c0, c1);
    evalCand(lo0, c1);
    evalCand(hi0, c1);
  }
  if (s11 > 1e-15) {
    for (const c0 of [lo0, hi0]) {
      evalCand(c0, (s1y - c0 * s1) / s11);
    }
  }
  return { x: bestX, sse: bestSse };
}

/**
 * Exact active-set bounded linear least squares for 3 parameters [y0, A1, A2] with
 * box bounds y0 in [lo0, hi0], A1 in [lo1, hi1], A2 in [lo2, hi2].
 */
function solveBoundedLinear3(phi1, phi2, y, lo, hi) {
  const n = y.length;
  let s1 = 0;
  let s2 = 0;
  let s11 = 0;
  let s12 = 0;
  let s22 = 0;
  let sy = 0;
  let s1y = 0;
  let s2y = 0;
  for (let i = 0; i < n; i++) {
    const p1 = phi1[i];
    const p2 = phi2[i];
    const yi = y[i];
    s1 += p1;
    s2 += p2;
    s11 += p1 * p1;
    s12 += p1 * p2;
    s22 += p2 * p2;
    sy += yi;
    s1y += p1 * yi;
    s2y += p2 * yi;
  }
  const G = [
    [n, s1, s2],
    [s1, s11, s12],
    [s2, s12, s22],
  ];
  const rhs = [sy, s1y, s2y];

  let bestX = [Math.min(hi[0], Math.max(lo[0], sy / n)), 0, 0];
  let bestSse = Infinity;
  const evalCand = (x0, x1, x2) => {
    if (
      x0 < lo[0] - 1e-11 ||
      x0 > hi[0] + 1e-11 ||
      x1 < lo[1] - 1e-11 ||
      x1 > hi[1] + 1e-11 ||
      x2 < lo[2] - 1e-11 ||
      x2 > hi[2] + 1e-11
    ) {
      return;
    }
    const c0 = Math.min(hi[0], Math.max(lo[0], x0));
    const c1 = Math.min(hi[1], Math.max(lo[1], x1));
    const c2 = Math.min(hi[2], Math.max(lo[2], x2));
    let sse = 0;
    for (let i = 0; i < n; i++) {
      const r = c0 + c1 * phi1[i] + c2 * phi2[i] - y[i];
      sse += r * r;
    }
    if (sse < bestSse) {
      bestSse = sse;
      bestX = [c0, c1, c2];
    }
  };

  // Enumerate all 3^3 = 27 active-set states (0=free, 1=lower, 2=upper) — tiny & exact!
  for (let s0 = 0; s0 < 3; s0++) {
    for (let s1State = 0; s1State < 3; s1State++) {
      for (let s2State = 0; s2State < 3; s2State++) {
        const states = [s0, s1State, s2State];
        const free = [];
        const fixed = [0, 0, 0];
        for (let k = 0; k < 3; k++) {
          if (states[k] === 0) free.push(k);
          else fixed[k] = states[k] === 1 ? lo[k] : hi[k];
        }
        if (free.length === 0) {
          evalCand(fixed[0], fixed[1], fixed[2]);
          continue;
        }
        const m = free.length;
        const subA = Array.from({ length: m }, (_, r) =>
          Float64Array.from(free.map((c) => G[free[r]][c])),
        );
        const subB = new Float64Array(m);
        for (let r = 0; r < m; r++) {
          let v = rhs[free[r]];
          for (let k = 0; k < 3; k++) {
            if (states[k] !== 0) v -= G[free[r]][k] * fixed[k];
          }
          subB[r] = v;
        }
        const sol = solveLinearSystem(subA, subB);
        if (!sol) continue;
        const cand = [...fixed];
        for (let r = 0; r < m; r++) cand[free[r]] = sol[r];
        evalCand(cand[0], cand[1], cand[2]);
      }
    }
  }
  return { x: bestX, sse: bestSse };
}

/**
 * Projected box-bounded Levenberg-Marquardt optimizer with scale-invariant cosine optimality.
 * @param {object} spec
 * @param {Float64Array} spec.x0 Initial parameter vector
 * @param {number[]} spec.lower Lower box bounds
 * @param {number[]} spec.upper Upper box bounds
 * @param {(x: Float64Array, res: Float64Array, jac: Float64Array[]) => number} spec.evalFn
 * @param {number} spec.n Number of residuals
 * @param {number} [spec.maxIter=250]
 */
function boundedLM({ x0, lower, upper, evalFn, n, maxIter = 250 }) {
  const p = x0.length;
  const x = Float64Array.from(x0);
  for (let a = 0; a < p; a++) x[a] = Math.min(upper[a], Math.max(lower[a], x[a]));

  const res = new Float64Array(n);
  const jac = Array.from({ length: p }, () => new Float64Array(n));
  const candX = new Float64Array(p);
  const candRes = new Float64Array(n);
  const dummyJac = Array.from({ length: p }, () => new Float64Array(n));

  let sse = evalFn(x, res, jac);
  let lambda = 1e-3;
  let converged = false;

  for (let iter = 0; iter < maxIter; iter++) {
    // Build normal equations J^T J and gradient J^T r
    const JtJ = Array.from({ length: p }, () => new Float64Array(p));
    const Jtr = new Float64Array(p);
    const colNorm = new Float64Array(p);
    for (let a = 0; a < p; a++) {
      const ja = jac[a];
      let g = 0;
      let cn2 = 0;
      for (let i = 0; i < n; i++) {
        const v = ja[i];
        g += v * res[i];
        cn2 += v * v;
      }
      Jtr[a] = g;
      colNorm[a] = Math.sqrt(cn2);
      JtJ[a][a] = cn2;
      for (let b = a + 1; b < p; b++) {
        const jb = jac[b];
        let dot = 0;
        for (let i = 0; i < n; i++) dot += ja[i] * jb[i];
        JtJ[a][b] = dot;
        JtJ[b][a] = dot;
      }
    }

    // Scale-invariant projected cosine optimality check
    const resNorm = Math.sqrt(Math.max(sse, 1e-300));
    let maxCos = 0;
    for (let a = 0; a < p; a++) {
      // Negative gradient -Jtr[a] is the descent direction
      const atLower = x[a] <= lower[a] + 1e-12 * Math.max(1, Math.abs(lower[a]));
      const atUpper = x[a] >= upper[a] - 1e-12 * Math.max(1, Math.abs(upper[a]));
      if (atLower && Jtr[a] >= 0) continue;
      if (atUpper && Jtr[a] <= 0) continue;
      if (colNorm[a] > 1e-15) {
        const cos = Math.abs(Jtr[a]) / (colNorm[a] * resNorm);
        if (cos > maxCos) maxCos = cos;
      }
    }
    if (sse < 1e-26 || maxCos < 1e-9) {
      converged = true;
      break;
    }

    // Attempt damped LM step with projection + backtracking
    let accepted = false;
    for (let trial = 0; trial < 14; trial++) {
      const A = Array.from({ length: p }, (_, r) => {
        const row = Float64Array.from(JtJ[r]);
        row[r] += lambda * Math.max(JtJ[r][r], 1e-8);
        return row;
      });
      const rhs = new Float64Array(p);
      for (let a = 0; a < p; a++) rhs[a] = -Jtr[a];
      const step = solveLinearSystem(A, rhs);
      if (!step) {
        lambda = Math.min(lambda * 10, 1e12);
        continue;
      }

      // Projected step with optional half-step line search along feasible direction
      let alpha = 1.0;
      let trialAccepted = false;
      for (let ls = 0; ls < 4; ls++) {
        let stepNorm = 0;
        for (let a = 0; a < p; a++) {
          const next = Math.min(upper[a], Math.max(lower[a], x[a] + alpha * step[a]));
          const d = next - x[a];
          candX[a] = next;
          stepNorm = Math.max(stepNorm, Math.abs(d) / Math.max(1, Math.abs(x[a])));
        }
        const candSse = evalFn(candX, candRes, dummyJac);
        if (candSse < sse) {
          const relDrop = (sse - candSse) / Math.max(sse, 1e-30);
          x.set(candX);
          sse = evalFn(x, res, jac);
          lambda = Math.max(lambda * 0.35, 1e-12);
          accepted = true;
          trialAccepted = true;
          if (stepNorm < 1e-11 || (relDrop < 1e-13 && maxCos < 1e-6)) {
            converged = true;
          }
          break;
        }
        alpha *= 0.5;
      }
      if (trialAccepted) break;
      lambda = Math.min(lambda * 5, 1e12);
    }

    if (converged) break;
    if (!accepted) {
      // Stalled at machine precision
      converged = maxCos < 1e-5;
      break;
    }
  }

  // Final Jacobian & normal matrix at solution
  sse = evalFn(x, res, jac);
  const JtJ = Array.from({ length: p }, () => new Float64Array(p));
  for (let a = 0; a < p; a++) {
    for (let b = a; b < p; b++) {
      let dot = 0;
      for (let i = 0; i < n; i++) dot += jac[a][i] * jac[b][i];
      JtJ[a][b] = dot;
      JtJ[b][a] = dot;
    }
  }

  return { x, sse, residuals: res, JtJ, converged };
}

function isAtBound(val, lo, hi, scaleInvariant = false) {
  if (scaleInvariant && lo > 0 && hi > 0) {
    return val <= lo * (1 + 1e-4) || val >= hi * (1 - 1e-4);
  }
  const tolLo = Math.max(1e-6, 1e-4 * Math.abs(lo));
  const tolHi = Math.max(1e-6, 1e-4 * Math.abs(hi));
  return val <= lo + tolLo || val >= hi - tolHi;
}

function computeAicc(n, sse, paramCount) {
  const k = paramCount + 1; // Gaussian variance sigma^2 is an extra parameter
  if (n <= k + 1) return null;
  return n * Math.log(Math.max(sse / n, 1e-300)) + 2 * k + (2 * k * (k + 1)) / (n - k - 1);
}

function computeLag1Autocorr(residuals) {
  const n = residuals.length;
  if (n < 4) return null;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += residuals[i];
  mean /= n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const d = residuals[i] - mean;
    den += d * d;
    if (i > 0) num += (residuals[i] - mean) * (residuals[i - 1] - mean);
  }
  return den > 1e-30 ? num / den : 0;
}

function computeCovariance(JtJ, sse, n, p) {
  if (n <= p) return null;
  const inv = invertSymmetric(JtJ);
  if (!inv) return null;
  const cond = matrixNorm1(JtJ) * matrixNorm1(inv);
  if (!Number.isFinite(cond) || cond > 1e10) return null;
  const sigma2 = sse / (n - p);
  return {
    cond,
    cov: inv.map((row) => Float64Array.from(row, (v) => v * sigma2)),
  };
}

function quadFormSe(grad, cov) {
  if (!cov) return null;
  const p = grad.length;
  let v = 0;
  for (let i = 0; i < p; i++) {
    for (let j = 0; j < p; j++) v += grad[i] * cov[i][j] * grad[j];
  }
  return v >= 0 && Number.isFinite(v) ? Math.sqrt(v) : null;
}

/**
 * Solve A1*(1 - exp(-k1*t)) + A2*(1 - exp(-k2*t)) = 0.5*(A1 + A2) via bracketed bisection/Brent.
 */
function solveDoubleExpHalfTime(A1, k1, A2, k2) {
  const total = A1 + A2;
  if (!(total > 1e-15)) return null;
  const target = 0.5 * total;
  const f = (t) => A1 * (1 - Math.exp(-k1 * t)) + A2 * (1 - Math.exp(-k2 * t)) - target;
  let lo = 0;
  let hi = LN2 / Math.min(k1, k2);
  while (f(hi) < 0 && hi < 1e12) hi *= 2;
  if (f(hi) < 0) return null;
  for (let iter = 0; iter < 100; iter++) {
    const mid = 0.5 * (lo + hi);
    if (hi - lo <= 1e-13 * Math.max(1, mid)) return mid;
    if (f(mid) < 0) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

function logGrid(lo, hi, count) {
  const out = new Float64Array(count);
  const logLo = Math.log(lo);
  const logHi = Math.log(hi);
  for (let i = 0; i < count; i++) {
    const frac = count === 1 ? 0.5 : i / (count - 1);
    out[i] = Math.exp(logLo + frac * (logHi - logLo));
  }
  return out;
}

function buildMobileFractionMetrics(y0, amp, cov, idxY0, idxAs) {
  const yInf = y0 + amp;
  const denom = 1.0 - y0;
  if (!(denom > 1e-6)) {
    return { yInf, mobileFraction: null, immobileFraction: null, mobileFractionSe: null, excessRecovery: false };
  }
  const mf = amp / denom;
  let mfSe = null;
  if (cov) {
    const p = cov.length;
    const grad = new Float64Array(p);
    // d(mf)/d(y0) = amp / (1 - y0)^2, d(mf)/d(A_i) = 1 / (1 - y0)
    grad[idxY0] = amp / (denom * denom);
    for (const idxA of idxAs) grad[idxA] = 1.0 / denom;
    mfSe = quadFormSe(grad, cov);
  }
  const excessRecovery = mf > 1.02 || yInf > 1.02;
  const immobileFraction = mf <= 1.0 ? 1.0 - mf : null;
  return { yInf, mobileFraction: mf, immobileFraction, mobileFractionSe: mfSe, excessRecovery };
}

/**
 * Fit constant null, single-exponential, double-exponential, and Soumpasis (1983) models
 * to a normalized post-bleach FRAP curve.
 *
 * @param {object} input
 * @param {Float64Array | number[]} input.timePostSec Post-bleach times >= 0 (including bleachDelaySec)
 * @param {Float64Array | number[]} input.yPost Normalized post-bleach intensities
 * @param {number | null} [input.bleachRadiusUm=null] Circular bleach radius w in µm
 * @param {boolean} [input.geometryValidForSoumpasis=false] Whether circular 2D geometry is confirmed
 * @param {"auto" | "single_exp" | "double_exp" | "soumpasis"} [input.model="auto"]
 */
export function fitFrapModels(input) {
  const {
    timePostSec,
    yPost,
    bleachRadiusUm = null,
    geometryValidForSoumpasis = false,
    model: requestedModel = "auto",
  } = input;

  const n = timePostSec.length;
  if (n < 6) {
    throw new Error(`At least 6 post-bleach time points are required for FRAP kinetic fitting (got ${n}).`);
  }

  let yMean = 0;
  for (let i = 0; i < n; i++) yMean += yPost[i];
  yMean /= n;
  let sst = 0;
  for (let i = 0; i < n; i++) {
    const d = yPost[i] - yMean;
    sst += d * d;
  }

  const Tobs = timePostSec[n - 1] - timePostSec[0];
  let dtMin = Infinity;
  for (let i = 1; i < n; i++) {
    const dt = timePostSec[i] - timePostSec[i - 1];
    if (dt > 0 && dt < dtMin) dtMin = dt;
  }
  if (!(Tobs > 0) || !Number.isFinite(dtMin)) {
    throw new Error("Post-bleach time axis must span a positive duration.");
  }

  const kMin = 1e-4 / Tobs;
  const kMax = 50.0 / dtMin;
  const tauMin = 1e-3 * dtMin;
  const tauMax = 1e3 * Tobs;

  // --- 0. Constant null model ---
  const constantAicc = computeAicc(n, sst, 1);
  const constantRmse = Math.sqrt(sst / n);
  const constantModel = {
    id: "constant",
    label: "Constant (no recovery)",
    params: { c: yMean },
    sse: sst,
    rmse: constantRmse,
    r2: 0,
    aicc: constantAicc,
  };

  // --- 1. Single-exponential: y0 + A * (1 - exp(-k * t)) ---
  const kGrid1 = logGrid(kMin * 1.1, kMax * 0.9, 60);
  const phiBuf = new Float64Array(n);
  const starts1 = [];
  for (let g = 0; g < kGrid1.length; g++) {
    const k = kGrid1[g];
    for (let i = 0; i < n; i++) phiBuf[i] = 1 - Math.exp(-k * timePostSec[i]);
    const lin = solveBoundedLinear2(phiBuf, yPost, Y0_LOWER, Y0_UPPER, A_LOWER, A_UPPER);
    starts1.push({ x0: Float64Array.from([lin.x[0], lin.x[1], k]), sse: lin.sse });
  }
  starts1.sort((a, b) => a.sse - b.sse);

  const eval1 = (p, res, jac) => {
    const [y0, A, k] = p;
    let sse = 0;
    for (let i = 0; i < n; i++) {
      const t = timePostSec[i];
      const e = Math.exp(-k * t);
      const phi = 1 - e;
      const r = y0 + A * phi - yPost[i];
      res[i] = r;
      sse += r * r;
      jac[0][i] = 1;
      jac[1][i] = phi;
      jac[2][i] = A * t * e;
    }
    return sse;
  };
  let best1 = null;
  for (const st of starts1.slice(0, 3)) {
    const fit = boundedLM({
      x0: st.x0,
      lower: [Y0_LOWER, A_LOWER, kMin],
      upper: [Y0_UPPER, A_UPPER, kMax],
      evalFn: eval1,
      n,
    });
    if (!best1 || fit.sse < best1.sse) best1 = fit;
  }

  const [y0_1, A_1, k_1] = best1.x;
  const tHalf1 = LN2 / k_1;
  const boundHit1 =
    isAtBound(y0_1, Y0_LOWER, Y0_UPPER) ||
    isAtBound(A_1, A_LOWER, A_UPPER) ||
    isAtBound(k_1, kMin, kMax, true);
  const aicc1 = computeAicc(n, best1.sse, 3);
  const beatsNull1 = aicc1 != null && constantAicc != null && constantAicc - aicc1 >= 2.0;
  const ident1Reasons = [];
  if (!best1.converged) ident1Reasons.push("optimizer did not converge");
  if (boundHit1) ident1Reasons.push("parameter at box bound");
  if (tHalf1 > 2 * Tobs) ident1Reasons.push(`half-time (${tHalf1.toFixed(1)} s) exceeds 2× observation window`);
  if (!beatsNull1) ident1Reasons.push("does not improve over constant null (ΔAICc < 2)");
  const identifiable1 = ident1Reasons.length === 0;
  const covObj1 = identifiable1 ? computeCovariance(best1.JtJ, best1.sse, n, 3) : null;
  const cov1 = covObj1?.cov ?? null;
  const tHalf1Se = cov1 ? quadFormSe(Float64Array.from([0, 0, -LN2 / (k_1 * k_1)]), cov1) : null;
  const mf1 = buildMobileFractionMetrics(y0_1, A_1, cov1, 0, [1]);
  const fitted1 = new Float64Array(n);
  for (let i = 0; i < n; i++) fitted1[i] = y0_1 + A_1 * (1 - Math.exp(-k_1 * timePostSec[i]));

  const singleExpResult = {
    id: "single_exp",
    label: "Single exponential",
    paramCount: 3,
    params: { y0: y0_1, A: A_1, k: k_1 },
    se: cov1
      ? { y0: Math.sqrt(Math.max(cov1[0][0], 0)), A: Math.sqrt(Math.max(cov1[1][1], 0)), k: Math.sqrt(Math.max(cov1[2][2], 0)) }
      : null,
    halfTimeSec: tHalf1,
    halfTimeSeSec: tHalf1Se,
    ...mf1,
    diffusionUm2PerSec: null,
    diffusionSeUm2PerSec: null,
    sse: best1.sse,
    rmse: Math.sqrt(best1.sse / n),
    r2: sst > 0 ? 1 - best1.sse / sst : 0,
    aicc: aicc1,
    deltaAiccVsNull: aicc1 != null && constantAicc != null ? constantAicc - aicc1 : null,
    lag1Autocorr: computeLag1Autocorr(best1.residuals),
    converged: best1.converged,
    boundHit: boundHit1,
    identifiable: identifiable1,
    identifiabilityNotes: ident1Reasons,
    fitted: fitted1,
    residuals: best1.residuals,
  };

  // --- 2. Double-exponential: y0 + A1*(1-exp(-k1*t)) + A2*(1-exp(-k2*t)) ---
  let doubleExpResult;
  if (n < 8) {
    doubleExpResult = {
      id: "double_exp",
      label: "Double exponential",
      paramCount: 5,
      params: null,
      se: null,
      halfTimeSec: null,
      halfTimeSeSec: null,
      fastHalfTimeSec: null,
      slowHalfTimeSec: null,
      fastFraction: null,
      yInf: null,
      mobileFraction: null,
      immobileFraction: null,
      mobileFractionSe: null,
      excessRecovery: false,
      diffusionUm2PerSec: null,
      diffusionSeUm2PerSec: null,
      sse: null,
      rmse: null,
      r2: null,
      aicc: null,
      deltaAiccVsNull: null,
      lag1Autocorr: null,
      converged: false,
      boundHit: false,
      identifiable: false,
      identifiabilityNotes: ["requires at least 8 post-bleach points for AICc"],
      fitted: null,
      residuals: null,
    };
  } else {
    const kGrid2 = logGrid(kMin * 1.2, kMax * 0.85, 22);
    const phi1Buf = new Float64Array(n);
    const phi2Buf = new Float64Array(n);
    const phiCache = kGrid2.map((k) => {
      const arr = new Float64Array(n);
      for (let i = 0; i < n; i++) arr[i] = 1 - Math.exp(-k * timePostSec[i]);
      return arr;
    });
    const starts2 = [];
    for (let i1 = 2; i1 < kGrid2.length; i1++) {
      for (let i2 = 0; i2 < i1 - 1; i2++) {
        const lin = solveBoundedLinear3(
          phiCache[i1],
          phiCache[i2],
          yPost,
          [Y0_LOWER, A_LOWER, A_LOWER],
          [Y0_UPPER, A_UPPER, A_UPPER],
        );
        starts2.push({
          x0: Float64Array.from([lin.x[0], lin.x[1], kGrid2[i1], lin.x[2], kGrid2[i2]]),
          sse: lin.sse,
        });
      }
    }
    // Also seed around the 1-exp solution split into fast/slow components
    const kFastSeed = Math.min(kMax * 0.8, k_1 * 4.0);
    const kSlowSeed = Math.max(kMin * 1.2, k_1 * 0.25);
    for (let i = 0; i < n; i++) {
      phi1Buf[i] = 1 - Math.exp(-kFastSeed * timePostSec[i]);
      phi2Buf[i] = 1 - Math.exp(-kSlowSeed * timePostSec[i]);
    }
    const linSeed = solveBoundedLinear3(
      phi1Buf,
      phi2Buf,
      yPost,
      [Y0_LOWER, A_LOWER, A_LOWER],
      [Y0_UPPER, A_UPPER, A_UPPER],
    );
    starts2.push({
      x0: Float64Array.from([linSeed.x[0], linSeed.x[1], kFastSeed, linSeed.x[2], kSlowSeed]),
      sse: linSeed.sse,
    });
    starts2.sort((a, b) => a.sse - b.sse);

    const eval2 = (p, res, jac) => {
      const [y0, A1, k1, A2, k2] = p;
      let sse = 0;
      for (let i = 0; i < n; i++) {
        const t = timePostSec[i];
        const e1 = Math.exp(-k1 * t);
        const e2 = Math.exp(-k2 * t);
        const p1 = 1 - e1;
        const p2 = 1 - e2;
        const r = y0 + A1 * p1 + A2 * p2 - yPost[i];
        res[i] = r;
        sse += r * r;
        jac[0][i] = 1;
        jac[1][i] = p1;
        jac[2][i] = A1 * t * e1;
        jac[3][i] = p2;
        jac[4][i] = A2 * t * e2;
      }
      return sse;
    };

    // Pick top 4 distinct seeds (avoiding near-duplicate grid neighbors)
    const distinctStarts2 = [];
    for (const st of starts2) {
      if (distinctStarts2.length >= 4) break;
      const dup = distinctStarts2.some(
        (d) =>
          Math.abs(Math.log(d.x0[2] / st.x0[2])) < 0.35 &&
          Math.abs(Math.log(d.x0[4] / st.x0[4])) < 0.35,
      );
      if (!dup) distinctStarts2.push(st);
    }

    let best2 = null;
    for (const st of distinctStarts2) {
      const fit = boundedLM({
        x0: st.x0,
        lower: [Y0_LOWER, A_LOWER, kMin, A_LOWER, kMin],
        upper: [Y0_UPPER, A_UPPER, kMax, A_UPPER, kMax],
        evalFn: eval2,
        n,
        maxIter: 350,
      });
      if (!best2 || fit.sse < best2.sse) best2 = fit;
    }

    // Order so component 1 is fast (k1 >= k2)
    let [y0_2, A1, k1, A2, k2] = best2.x;
    let JtJ2 = best2.JtJ;
    if (k2 > k1) {
      [A1, A2] = [A2, A1];
      [k1, k2] = [k2, k1];
      const perm = [0, 3, 4, 1, 2];
      JtJ2 = perm.map((r) => Float64Array.from(perm.map((c) => best2.JtJ[r][c])));
    }

    const Atot = A1 + A2;
    const tFast = LN2 / k1;
    const tSlow = LN2 / k2;
    const tHalf2 = solveDoubleExpHalfTime(A1, k1, A2, k2);
    const boundHit2 =
      isAtBound(y0_2, Y0_LOWER, Y0_UPPER) ||
      isAtBound(A1, A_LOWER, A_UPPER) ||
      isAtBound(k1, kMin, kMax, true) ||
      isAtBound(A2, A_LOWER, A_UPPER) ||
      isAtBound(k2, kMin, kMax, true);
    const aicc2 = computeAicc(n, best2.sse, 5);
    const beatsNull2 = aicc2 != null && constantAicc != null && constantAicc - aicc2 >= 2.0;
    const ident2Reasons = [];
    if (!best2.converged) ident2Reasons.push("optimizer did not converge");
    if (boundHit2) ident2Reasons.push("parameter at box bound");
    if (tSlow > 2 * Tobs) ident2Reasons.push(`slow half-time (${tSlow.toFixed(1)} s) exceeds 2× observation window`);
    if (Atot <= 1e-9 || Math.min(A1, A2) / Atot < 0.03) ident2Reasons.push("one exponential component weight < 3%");
    if (k1 / k2 < 1.5) ident2Reasons.push(`rate constants not well separated (k1/k2 = ${(k1 / k2).toFixed(2)} < 1.5)`);
    if (!beatsNull2) ident2Reasons.push("does not improve over constant null (ΔAICc < 2)");
    const identifiable2 = ident2Reasons.length === 0;

    const covObj2 = identifiable2 ? computeCovariance(JtJ2, best2.sse, n, 5) : null;
    const cov2 = covObj2?.cov ?? null;
    // Exact implicit differentiation of g(t, theta) = A1*(1-e^{-k1*t}) + A2*(1-e^{-k2*t}) - 0.5*(A1+A2) = 0
    let tHalf2Se = null;
    if (cov2 && tHalf2 != null) {
      const e1 = Math.exp(-k1 * tHalf2);
      const e2 = Math.exp(-k2 * tHalf2);
      const dgDt = A1 * k1 * e1 + A2 * k2 * e2;
      if (dgDt > 1e-15) {
        const grad = Float64Array.from([
          0,
          -((0.5 - e1) / dgDt),
          -((A1 * tHalf2 * e1) / dgDt),
          -((0.5 - e2) / dgDt),
          -((A2 * tHalf2 * e2) / dgDt),
        ]);
        tHalf2Se = quadFormSe(grad, cov2);
      }
    }
    const mf2 = buildMobileFractionMetrics(y0_2, Atot, cov2, 0, [1, 3]);
    const fitted2 = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const t = timePostSec[i];
      fitted2[i] = y0_2 + A1 * (1 - Math.exp(-k1 * t)) + A2 * (1 - Math.exp(-k2 * t));
    }

    doubleExpResult = {
      id: "double_exp",
      label: "Double exponential",
      paramCount: 5,
      params: { y0: y0_2, A1, k1, A2, k2 },
      se: cov2
        ? {
            y0: Math.sqrt(Math.max(cov2[0][0], 0)),
            A1: Math.sqrt(Math.max(cov2[1][1], 0)),
            k1: Math.sqrt(Math.max(cov2[2][2], 0)),
            A2: Math.sqrt(Math.max(cov2[3][3], 0)),
            k2: Math.sqrt(Math.max(cov2[4][4], 0)),
          }
        : null,
      halfTimeSec: tHalf2,
      halfTimeSeSec: tHalf2Se,
      fastHalfTimeSec: tFast,
      slowHalfTimeSec: tSlow,
      fastFraction: Atot > 1e-12 ? A1 / Atot : null,
      ...mf2,
      diffusionUm2PerSec: null,
      diffusionSeUm2PerSec: null,
      sse: best2.sse,
      rmse: Math.sqrt(best2.sse / n),
      r2: sst > 0 ? 1 - best2.sse / sst : 0,
      aicc: aicc2,
      deltaAiccVsNull: aicc2 != null && constantAicc != null ? constantAicc - aicc2 : null,
      lag1Autocorr: computeLag1Autocorr(best2.residuals),
      converged: best2.converged,
      boundHit: boundHit2,
      identifiable: identifiable2,
      identifiabilityNotes: ident2Reasons,
      fitted: fitted2,
      residuals: best2.residuals,
    };
  }

  // --- 3. Soumpasis (1983) circular-bleach 2D diffusion: y0 + A * phi_S(t; tau_D) ---
  const tauGrid = logGrid(tauMin * 1.1, tauMax * 0.9, 60);
  const startsS = [];
  for (let g = 0; g < tauGrid.length; g++) {
    const tauD = tauGrid[g];
    for (let i = 0; i < n; i++) phiBuf[i] = soumpasisPhi(timePostSec[i], tauD);
    const lin = solveBoundedLinear2(phiBuf, yPost, Y0_LOWER, Y0_UPPER, A_LOWER, A_UPPER);
    startsS.push({ x0: Float64Array.from([lin.x[0], lin.x[1], tauD]), sse: lin.sse });
  }
  startsS.sort((a, b) => a.sse - b.sse);

  const evalS = (p, res, jac) => {
    const [y0, A, tauD] = p;
    let sse = 0;
    for (let i = 0; i < n; i++) {
      const t = timePostSec[i];
      const phi = soumpasisPhi(t, tauD);
      const r = y0 + A * phi - yPost[i];
      res[i] = r;
      sse += r * r;
      jac[0][i] = 1;
      jac[1][i] = phi;
      jac[2][i] = A * soumpasisDPhiDTauD(t, tauD);
    }
    return sse;
  };
  let bestS = null;
  for (const st of startsS.slice(0, 3)) {
    const fit = boundedLM({
      x0: st.x0,
      lower: [Y0_LOWER, A_LOWER, tauMin],
      upper: [Y0_UPPER, A_UPPER, tauMax],
      evalFn: evalS,
      n,
    });
    if (!bestS || fit.sse < bestS.sse) bestS = fit;
  }

  const [y0_S, A_S, tauD] = bestS.x;
  const tHalfS = SOUMPASIS_T_HALF_OVER_TAU_D * tauD;
  const boundHitS =
    isAtBound(y0_S, Y0_LOWER, Y0_UPPER) ||
    isAtBound(A_S, A_LOWER, A_UPPER) ||
    isAtBound(tauD, tauMin, tauMax, true);
  const aiccS = computeAicc(n, bestS.sse, 3);
  const beatsNullS = aiccS != null && constantAicc != null && constantAicc - aiccS >= 2.0;
  const identSReasons = [];
  if (!bestS.converged) identSReasons.push("optimizer did not converge");
  if (boundHitS) identSReasons.push("parameter at box bound");
  if (tHalfS > 2 * Tobs) identSReasons.push(`half-time (${tHalfS.toFixed(1)} s) exceeds 2× observation window`);
  if (!beatsNullS) identSReasons.push("does not improve over constant null (ΔAICc < 2)");
  const identifiableS = identSReasons.length === 0;

  const covObjS = identifiableS ? computeCovariance(bestS.JtJ, bestS.sse, n, 3) : null;
  const covS = covObjS?.cov ?? null;
  const tHalfSSe = covS ? quadFormSe(Float64Array.from([0, 0, SOUMPASIS_T_HALF_OVER_TAU_D]), covS) : null;
  const mfS = buildMobileFractionMetrics(y0_S, A_S, covS, 0, [1]);

  const canComputeD =
    identifiableS &&
    geometryValidForSoumpasis &&
    Number.isFinite(bleachRadiusUm) &&
    bleachRadiusUm > 0 &&
    tauD > 0;
  const diffusionUm2PerSec = canComputeD ? (bleachRadiusUm * bleachRadiusUm) / (4 * tauD) : null;
  const diffusionSeUm2PerSec =
    canComputeD && covS
      ? quadFormSe(
          Float64Array.from([0, 0, -(bleachRadiusUm * bleachRadiusUm) / (4 * tauD * tauD)]),
          covS,
        )
      : null;

  const fittedS = new Float64Array(n);
  for (let i = 0; i < n; i++) fittedS[i] = y0_S + A_S * soumpasisPhi(timePostSec[i], tauD);

  const soumpasisResult = {
    id: "soumpasis",
    label: "Soumpasis 2D diffusion",
    paramCount: 3,
    params: { y0: y0_S, A: A_S, tauD },
    se: covS
      ? {
          y0: Math.sqrt(Math.max(covS[0][0], 0)),
          A: Math.sqrt(Math.max(covS[1][1], 0)),
          tauD: Math.sqrt(Math.max(covS[2][2], 0)),
        }
      : null,
    halfTimeSec: tHalfS,
    halfTimeSeSec: tHalfSSe,
    ...mfS,
    diffusionUm2PerSec,
    diffusionSeUm2PerSec,
    sse: bestS.sse,
    rmse: Math.sqrt(bestS.sse / n),
    r2: sst > 0 ? 1 - bestS.sse / sst : 0,
    aicc: aiccS,
    deltaAiccVsNull: aiccS != null && constantAicc != null ? constantAicc - aiccS : null,
    lag1Autocorr: computeLag1Autocorr(bestS.residuals),
    converged: bestS.converged,
    boundHit: boundHitS,
    identifiable: identifiableS,
    identifiabilityNotes: identSReasons,
    fitted: fittedS,
    residuals: bestS.residuals,
  };

  const models = {
    single_exp: singleExpResult,
    double_exp: doubleExpResult,
    soumpasis: soumpasisResult,
  };

  // Compute ΔAICc across all models with finite AICc
  const allAicc = Object.values(models)
    .map((m) => m.aicc)
    .filter((v) => v != null && Number.isFinite(v));
  const minAiccAll = allAicc.length > 0 ? Math.min(...allAicc) : null;
  for (const m of Object.values(models)) {
    m.deltaAicc = m.aicc != null && minAiccAll != null ? m.aicc - minAiccAll : null;
  }

  // Model selection (explicit "none" outcome if no kinetic model is identifiable & better than null)
  const warnings = [];
  let selectedModel = "none";
  if (requestedModel === "auto") {
    const identifiablePool = Object.values(models).filter((m) => m.identifiable && m.aicc != null);
    if (identifiablePool.length > 0) {
      identifiablePool.sort((a, b) => a.aicc - b.aicc);
      selectedModel = identifiablePool[0].id;
    } else {
      selectedModel = "none";
      warnings.push(
        "No kinetic recovery model passed identifiability and constant-null improvement (ΔAICc ≥ 2); curve may represent an immobile fraction or insufficient observation window.",
      );
    }
  } else if (models[requestedModel]) {
    selectedModel = requestedModel;
    if (!models[requestedModel].identifiable) {
      warnings.push(
        `Requested model (${models[requestedModel].label}) failed identifiability checks (${models[requestedModel].identifiabilityNotes.join("; ")}); conditional SEs are suppressed.`,
      );
    }
  } else {
    throw new Error(`Unknown FRAP model "${requestedModel}".`);
  }

  const active = selectedModel !== "none" ? models[selectedModel] : null;
  if (active?.excessRecovery) {
    warnings.push(
      `Apparent recovery exceeds 100% (Mf = ${(active.mobileFraction * 100).toFixed(1)}%, y∞ = ${active.yInf.toFixed(3)}), which can reflect sample drift, reference mismatch, background error, or model misspecification; immobile fraction is suppressed.`,
    );
  }
  if (active?.lag1Autocorr != null && Math.abs(active.lag1Autocorr) > 0.25) {
    warnings.push(
      `Substantial residual lag-1 autocorrelation (r₁ = ${active.lag1Autocorr.toFixed(2)}); AICc differences and conditional 1σ SEs assume independent errors and are optimistic.`,
    );
  }

  return {
    constantModel,
    models,
    requestedModel,
    selectedModel,
    warnings,
    bounds: {
      y0: [Y0_LOWER, Y0_UPPER],
      A: [A_LOWER, A_UPPER],
      k: [kMin, kMax],
      tauD: [tauMin, tauMax],
    },
  };
}
