/**
 * Bounded Levenberg-Marquardt nonlinear least-squares solver with analytical Jacobians
 * for 1-pool water B0 estimation (WASSR-style) and 3-pool / 4-pool CEST Lorentzian fitting.
 *
 * Model convention (Zaiss et al., JMR 2011; pulseq-cest-library MPLD):
 *   Z(w) = Zi - sum_k A_k * (G_k / 2)^2 / ((G_k / 2)^2 + (w - c_k - dB0)^2)
 * where A_k is pool amplitude, G_k is FWHM (ppm), c_k is fixed relative shift (ppm),
 * and dB0 is the common water center shift (ppm).
 */

const MIN_REX_Z = 0.02;

export const POOL_SHIFTS = {
  water: 0.0,
  amide: 3.5,
  noe: -3.5,
  mt: -2.5,
};

/**
 * Solve an n x n linear system A x = b via Gaussian elimination with partial pivoting.
 * Returns null if singular.
 */
function solveLinearSystem(A, b, n) {
  const M = new Float64Array(n * n);
  const rhs = new Float64Array(n);
  for (let i = 0; i < n * n; i++) M[i] = A[i];
  for (let i = 0; i < n; i++) rhs[i] = b[i];

  for (let k = 0; k < n; k++) {
    let pivotRow = k;
    let maxVal = Math.abs(M[k * n + k]);
    for (let i = k + 1; i < n; i++) {
      const v = Math.abs(M[i * n + k]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = i;
      }
    }
    if (!Number.isFinite(maxVal) || maxVal < 1e-30) return null;
    if (pivotRow !== k) {
      for (let j = k; j < n; j++) {
        const tmp = M[k * n + j];
        M[k * n + j] = M[pivotRow * n + j];
        M[pivotRow * n + j] = tmp;
      }
      const tr = rhs[k];
      rhs[k] = rhs[pivotRow];
      rhs[pivotRow] = tr;
    }
    const diag = M[k * n + k];
    for (let i = k + 1; i < n; i++) {
      const factor = M[i * n + k] / diag;
      if (factor === 0) continue;
      for (let j = k + 1; j < n; j++) {
        M[i * n + j] -= factor * M[k * n + j];
      }
      rhs[i] -= factor * rhs[k];
    }
  }

  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = rhs[i];
    for (let j = i + 1; j < n; j++) s -= M[i * n + j] * x[j];
    const v = s / M[i * n + i];
    if (!Number.isFinite(v)) return null;
    x[i] = v;
  }
  return x;
}

/**
 * Projected bounded Levenberg-Marquardt solver using exact analytical Jacobians.
 *
 * @param {function} evalResJac (p, rOut, JOut) => void filling residuals r (m) and Jacobian J (m*k row-major)
 * @param {number} m Number of residuals
 * @param {Float64Array|number[]} p0 Initial parameter vector (length k)
 * @param {Float64Array|number[]} lb Lower bounds (length k)
 * @param {Float64Array|number[]} ub Upper bounds (length k)
 * @param {object} [opts]
 */
export function solveBoundedLM(evalResJac, m, p0, lb, ub, opts = {}) {
  const k = p0.length;
  const maxIter = opts.maxIter ?? 150;
  const ftol = opts.ftol ?? 1e-13;
  const xtol = opts.xtol ?? 1e-11;
  const gtol = opts.gtol ?? 1e-11;

  const p = new Float64Array(k);
  const pTrial = new Float64Array(k);
  for (let j = 0; j < k; j++) {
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
  for (let i = 0; i < m; i++) cost += 0.5 * r[i] * r[i];

  let lambda = 1e-3;
  let converged = false;
  let iter = 0;

  for (; iter < maxIter; iter++) {
    // Compute J^T J and g = J^T r
    JtJ.fill(0);
    grad.fill(0);
    for (let i = 0; i < m; i++) {
      const ri = r[i];
      const row = i * k;
      for (let a = 0; a < k; a++) {
        const Ja = J[row + a];
        grad[a] += Ja * ri;
        for (let b = a; b < k; b++) {
          JtJ[a * k + b] += Ja * J[row + b];
        }
      }
    }
    for (let a = 0; a < k; a++) {
      for (let b = 0; b < a; b++) {
        JtJ[a * k + b] = JtJ[b * k + a];
      }
    }

    // Active-set projected gradient check
    let pgMax = 0;
    let nFree = 0;
    for (let j = 0; j < k; j++) {
      const atLower = p[j] <= lb[j] + 1e-14 && grad[j] > 0;
      const atUpper = p[j] >= ub[j] - 1e-14 && grad[j] < 0;
      const fixed = ub[j] <= lb[j];
      if (!atLower && !atUpper && !fixed) {
        const ag = Math.abs(grad[j]);
        if (ag > pgMax) pgMax = ag;
        freeIdx[nFree++] = j;
      }
    }
    if (pgMax <= gtol || nFree === 0) {
      converged = true;
      break;
    }

    let accepted = false;
    for (let inner = 0; inner < 12; inner++) {
      // Build reduced (nFree x nFree) damped normal matrix
      for (let a = 0; a < nFree; a++) {
        const ja = freeIdx[a];
        negG[a] = -grad[ja];
        for (let b = 0; b < nFree; b++) {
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

      for (let j = 0; j < k; j++) pTrial[j] = p[j];
      let stepNorm = 0;
      let pNorm = 1;
      for (let a = 0; a < nFree; a++) {
        const j = freeIdx[a];
        const nv = Math.min(ub[j], Math.max(lb[j], p[j] + step[a]));
        const dp = nv - p[j];
        stepNorm += dp * dp;
        pNorm += p[j] * p[j];
        pTrial[j] = nv;
      }

      evalResJac(pTrial, rTrial, JTrial);
      let trialCost = 0;
      for (let i = 0; i < m; i++) trialCost += 0.5 * rTrial[i] * rTrial[i];

      if (Number.isFinite(trialCost) && trialCost < cost) {
        const dCost = cost - trialCost;
        p.set(pTrial);
        r.set(rTrial);
        J.set(JTrial);
        cost = trialCost;
        lambda = Math.max(1e-12, lambda * 0.3);
        accepted = true;

        if (
          dCost <= ftol * Math.max(1e-16, cost) ||
          Math.sqrt(stepNorm) <= xtol * Math.sqrt(pNorm)
        ) {
          converged = true;
        }
        break;
      }

      // Backtracking projected line search along step if active bounds clipped full LM step
      let alpha = 0.5;
      let lsAccepted = false;
      for (let ls = 0; ls < 4; ls++) {
        for (let j = 0; j < k; j++) pTrial[j] = p[j];
        for (let a = 0; a < nFree; a++) {
          const j = freeIdx[a];
          pTrial[j] = Math.min(ub[j], Math.max(lb[j], p[j] + alpha * step[a]));
        }
        evalResJac(pTrial, rTrial, JTrial);
        let lsCost = 0;
        for (let i = 0; i < m; i++) lsCost += 0.5 * rTrial[i] * rTrial[i];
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
  for (let j = 0; j < k; j++) {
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

/**
 * Evaluate single Lorentzian dip:
 *   L(w; A, G, c) = A * (G/2)^2 / ((G/2)^2 + (w - c)^2)
 */
export function lorentzDip(w, A, G, c) {
  const halfG = 0.5 * G;
  const g2 = halfG * halfG;
  const dw = w - c;
  return (A * g2) / (g2 + dw * dw);
}

/**
 * WASSR-style 1-pool direct water saturation Lorentzian B0 estimation.
 * Fits Z(w) = Zi - A0 * (G0/2)^2 / ((G0/2)^2 + (w - dB0)^2) strictly within
 * the acquired near-water window |w - w_min| <= windowPpm (default 1.5 ppm).
 * Rejects spectra with < 5 points in the window or flat/unbracketed minima.
 */
export function fitWaterLorentzianB0(offsets, z, opts = {}) {
  const searchRangePpm = opts.searchRangePpm ?? 1.0;
  const windowPpm = opts.windowPpm ?? 1.5;
  const n = offsets.length;

  // Locate discrete minimum strictly inside [-searchRangePpm, +searchRangePpm]
  let minIdx = -1;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    if (offsets[i] >= -searchRangePpm - 1e-9 && offsets[i] <= searchRangePpm + 1e-9) {
      if (z[i] < minZ) {
        minZ = z[i];
        minIdx = i;
      }
    }
    if (z[i] > maxZ) maxZ = z[i];
  }
  if (minIdx < 0) {
    return { shiftPpm: NaN, converged: false, reason: "no_samples_in_b0_range" };
  }
  if (maxZ - minZ < 0.02) {
    return { shiftPpm: NaN, converged: false, reason: "flat_spectrum" };
  }

  const wCenter = offsets[minIdx];
  const selW = [];
  const selZ = [];
  for (let i = 0; i < n; i++) {
    if (Math.abs(offsets[i] - wCenter) <= windowPpm + 1e-9) {
      selW.push(offsets[i]);
      selZ.push(z[i]);
    }
  }
  if (selW.length < 5) {
    return { shiftPpm: NaN, converged: false, reason: "insufficient_near_water_samples" };
  }

  let winMin = Infinity;
  let winMax = -Infinity;
  let winMinIdx = 0;
  for (let i = 0; i < selZ.length; i++) {
    if (selZ[i] < winMin) {
      winMin = selZ[i];
      winMinIdx = i;
    }
    if (selZ[i] > winMax) winMax = selZ[i];
  }
  // Reject unbracketed minimum sitting at the edge of a nearly flat window
  if ((winMinIdx === 0 || winMinIdx === selZ.length - 1) && winMax - winMin < 0.05) {
    return { shiftPpm: NaN, converged: false, reason: "unbracketed_minimum" };
  }

  const m = selW.length;
  const ws = Float64Array.from(selW);
  const zs = Float64Array.from(selZ);

  const b0Lo = Math.max(-searchRangePpm, ws[0]);
  const b0Hi = Math.min(searchRangePpm, ws[m - 1]);
  const lb = [0.1, 0.02, 0.1, b0Lo];
  const ub = [1.2, 1.2, 10.0, b0Hi];
  const initZi = Math.min(1.15, Math.max(0.15, winMax));
  const initA = Math.min(1.1, Math.max(0.05, winMax - winMin));
  const initB0 = Math.min(b0Hi, Math.max(b0Lo, wCenter));

  const evalRJ = (p, rOut, JOut) => {
    const zi = p[0];
    const A = p[1];
    const G = p[2];
    const d0 = p[3];
    const halfG = 0.5 * G;
    const g2 = halfG * halfG;
    for (let i = 0; i < m; i++) {
      const dw = ws[i] - d0;
      const dw2 = dw * dw;
      const denom = g2 + dw2;
      const invD = 1 / denom;
      const L = A * g2 * invD;
      rOut[i] = zi - L - zs[i];
      const row = i * 4;
      JOut[row] = 1;
      JOut[row + 1] = -g2 * invD;
      // d(-L)/dG = -A * 0.5 * G * dw^2 / (g2 + dw^2)^2
      JOut[row + 2] = -(A * halfG * dw2) * invD * invD;
      // d(-L)/d(d0) = -2 * A * g2 * dw / (g2 + dw^2)^2
      JOut[row + 3] = -(2 * A * g2 * dw) * invD * invD;
    }
  };

  const fit = solveBoundedLM(evalRJ, m, [initZi, initA, 1.0, initB0], lb, ub, { maxIter: 80 });
  return {
    shiftPpm: fit.params[3],
    waterAmplitude: fit.params[1],
    waterFwhmPpm: fit.params[2],
    zi: fit.params[0],
    rmse: fit.rmse,
    converged: fit.converged,
    hitBound: fit.hitBound,
  };
}

/**
 * Pool layout and canonical bounds for 3-pool and 4-pool multi-pool Lorentzian fitting.
 *
 * Full parameter vector:
 *   3pool (8):  [Zi, Aw, Gw, dB0, A_apt, G_apt, A_noe, G_noe]
 *   4pool (10): [Zi, Aw, Gw, dB0, A_apt, G_apt, A_noe, G_noe, A_mt, G_mt]
 */
export function getMultiPoolSpec(model = "4pool", b0SearchRangePpm = 1.0) {
  if (model === "3pool") {
    return {
      model: "3pool",
      poolNames: ["water", "amide", "noe"],
      relShifts: [POOL_SHIFTS.water, POOL_SHIFTS.amide, POOL_SHIFTS.noe],
      lb: [0.5, 0.05, 0.3, -b0SearchRangePpm, 0.0, 0.4, 0.0, 0.5],
      ub: [1.05, 1.0, 10.0, b0SearchRangePpm, 0.3, 8.0, 0.3, 10.0],
      p0: [0.98, 0.85, 1.8, 0.0, 0.02, 1.8, 0.04, 3.0],
    };
  }
  if (model === "4pool") {
    return {
      model: "4pool",
      poolNames: ["water", "amide", "noe", "mt"],
      relShifts: [POOL_SHIFTS.water, POOL_SHIFTS.amide, POOL_SHIFTS.noe, POOL_SHIFTS.mt],
      lb: [0.5, 0.05, 0.3, -b0SearchRangePpm, 0.0, 0.4, 0.0, 1.0, 0.0, 15.0],
      ub: [1.05, 1.0, 10.0, b0SearchRangePpm, 0.3, 10.0, 0.3, 12.5, 0.5, 120.0],
      p0: [1.0, 0.85, 2.3, 0.0, 0.02, 2.0, 0.05, 4.0, 0.1, 60.0],
    };
  }
  throw new Error(`Unsupported Lorentzian model "${model}". Use "4pool" or "3pool".`);
}

/**
 * Evaluate the multi-pool Lorentzian Z-spectrum at an array of offsets (ppm).
 */
export function evalMultiPoolLorentzian(offsets, params, model = "4pool") {
  const spec = getMultiPoolSpec(model);
  const n = offsets.length;
  const out = new Float64Array(n);
  const zi = params[0];
  const dB0 = params[3];
  const nPools = spec.relShifts.length;

  for (let i = 0; i < n; i++) {
    const w = offsets[i];
    let val = zi - lorentzDip(w, params[1], params[2], dB0);
    for (let p = 1; p < nPools; p++) {
      const idx = 4 + (p - 1) * 2;
      val -= lorentzDip(w, params[idx], params[idx + 1], dB0 + spec.relShifts[p]);
    }
    out[i] = val;
  }
  return out;
}

/**
 * Fit 3-pool or 4-pool multi-pool Lorentzian model to a normalized Z-spectrum.
 *
 * When `fixedB0` is a finite number (used for `b0Method === "external"` and `"none"`),
 * dB0 is held strictly fixed and is NOT modified by the optimizer.
 * Otherwise, `initialB0` seeds dB0 and the optimizer jointly refines dB0 within
 * [-b0SearchRangePpm, +b0SearchRangePpm].
 */
export function fitMultiPoolLorentzian(offsets, z, opts = {}) {
  const model = opts.model ?? "4pool";
  const b0SearchRangePpm = opts.b0SearchRangePpm ?? 1.0;
  const fixedB0 = opts.fixedB0;
  const isFixedB0 = Number.isFinite(fixedB0);
  const spec = getMultiPoolSpec(model, b0SearchRangePpm);
  const nPools = spec.relShifts.length;
  const fullDim = spec.p0.length;
  const nFreeParams = isFixedB0 ? fullDim - 1 : fullDim;

  // For 3-pool on wide spectra (|w| > 10 ppm), restrict fit window to |w| <= 10 ppm
  // so an unmodeled broad semisolid MT baseline is not absorbed into Amide/rNOE widths.
  let ws = offsets;
  let zs = z;
  if (model === "3pool") {
    let maxAbs = 0;
    for (let i = 0; i < offsets.length; i++) {
      const a = Math.abs(offsets[i]);
      if (a > maxAbs) maxAbs = a;
    }
    if (maxAbs > 10.0) {
      const sw = [];
      const sz = [];
      for (let i = 0; i < offsets.length; i++) {
        if (Math.abs(offsets[i]) <= 10.0 + 1e-9) {
          sw.push(offsets[i]);
          sz.push(z[i]);
        }
      }
      if (sw.length >= nFreeParams + 2) {
        ws = Float64Array.from(sw);
        zs = Float64Array.from(sz);
      }
    }
  }

  const m = ws.length;
  const lb = Float64Array.from(spec.lb);
  const ub = Float64Array.from(spec.ub);
  const p0 = Float64Array.from(spec.p0);

  let zMin = Infinity;
  let zMax = -Infinity;
  for (let i = 0; i < m; i++) {
    if (zs[i] < zMin) zMin = zs[i];
    if (zs[i] > zMax) zMax = zs[i];
  }
  p0[0] = Math.min(ub[0], Math.max(lb[0], zMax));
  p0[1] = Math.min(ub[1], Math.max(lb[1], zMax - zMin));

  if (isFixedB0) {
    // Fix parameter index 3 strictly to fixedB0 (zero optimization width)
    lb[3] = fixedB0;
    ub[3] = fixedB0;
    p0[3] = fixedB0;
  } else {
    const seedB0 = Number.isFinite(opts.initialB0) ? opts.initialB0 : 0;
    p0[3] = Math.min(ub[3], Math.max(lb[3], seedB0));
  }

  const evalRJ = (p, rOut, JOut) => {
    const zi = p[0];
    const aw = p[1];
    const gw = p[2];
    const dB0 = p[3];
    const halfGw = 0.5 * gw;
    const gw2 = halfGw * halfGw;

    for (let i = 0; i < m; i++) {
      const w = ws[i];
      const row = i * fullDim;

      // Water pool (k = 0)
      const dw0 = w - dB0;
      const denom0 = gw2 + dw0 * dw0;
      const invD0 = 1 / denom0;
      let val = zi - aw * gw2 * invD0;
      JOut[row] = 1;
      JOut[row + 1] = -gw2 * invD0;
      JOut[row + 2] = -(aw * halfGw * dw0 * dw0) * invD0 * invD0;
      let dValDdB0 = -(2 * aw * gw2 * dw0) * invD0 * invD0;

      // Exchange & MT pools (k = 1..nPools-1)
      for (let pool = 1; pool < nPools; pool++) {
        const idx = 4 + (pool - 1) * 2;
        const Ak = p[idx];
        const Gk = p[idx + 1];
        const halfGk = 0.5 * Gk;
        const gk2 = halfGk * halfGk;
        const dwk = w - dB0 - spec.relShifts[pool];
        const denomk = gk2 + dwk * dwk;
        const invDk = 1 / denomk;
        val -= Ak * gk2 * invDk;
        JOut[row + idx] = -gk2 * invDk;
        JOut[row + idx + 1] = -(Ak * halfGk * dwk * dwk) * invDk * invDk;
        dValDdB0 -= (2 * Ak * gk2 * dwk) * invDk * invDk;
      }

      JOut[row + 3] = isFixedB0 ? 0 : dValDdB0;
      rOut[i] = val - zs[i];
    }
  };

  let best = solveBoundedLM(evalRJ, m, p0, lb, ub, { maxIter: opts.maxIter ?? 140 });

  // Secondary start if primary fit shows elevated residual (avoids rare local minima)
  if (best.rmse > 0.025) {
    const pAlt = Float64Array.from(p0);
    pAlt[2] = p0[2] > 1.8 ? 1.0 : 3.2;
    if (model === "4pool") {
      pAlt[8] = 0.05;
      pAlt[9] = 35.0;
    }
    const alt = solveBoundedLM(evalRJ, m, pAlt, lb, ub, { maxIter: opts.maxIter ?? 140 });
    if (alt.cost < best.cost) best = alt;
  }

  const p = best.params;
  const dB0 = p[3];
  const amideCenter = dB0 + POOL_SHIFTS.amide;
  const zLabAmide = evalMultiPoolLorentzian([amideCenter], p, model)[0];
  const lAmideAtPeak = p[4]; // At w = amideCenter, L_amide = A_amide
  const zRefAmide = zLabAmide + lAmideAtPeak;
  const mtrRexAmidePct =
    Number.isFinite(zLabAmide) &&
    Number.isFinite(zRefAmide) &&
    zLabAmide >= MIN_REX_Z &&
    zRefAmide >= MIN_REX_Z
      ? 100 * (1 / zLabAmide - 1 / zRefAmide)
      : NaN;

  return {
    model,
    params: p,
    zi: p[0],
    waterAmplitude: p[1],
    waterFwhmPpm: p[2],
    b0Ppm: dB0,
    amideAmpPct: 100 * p[4],
    amideFwhmPpm: p[5],
    noeAmpPct: 100 * p[6],
    noeFwhmPpm: p[7],
    mtAmpPct: model === "4pool" ? 100 * p[8] : NaN,
    mtFwhmPpm: model === "4pool" ? p[9] : NaN,
    mtrRexAmidePct,
    zLabAmide,
    zRefAmide,
    rmse: best.rmse,
    iterations: best.iterations,
    converged: best.converged,
    hitBound: best.hitBound,
  };
}
