/**
 * Longitudinal tumor growth & regression kinetics:
 * - Interval & endpoint Specific Growth Rate (SGR) and Volume Doubling / Halving
 *   Time (VDT / T_1/2; Mehrara et al., Cancer Res 2007).
 * - Multi-start bounded nonlinear least squares (Levenberg-Marquardt with exact
 *   analytical Jacobians) in common Gaussian volume space for:
 *     1. Exponential (2 params: V0, r)
 *     2. Gompertz (3 params: V0, K, beta; Laird 1964, Benzekry 2014)
 *     3. Logistic / Verhulst (3 params: V0, K, r; Benzekry 2014)
 * - Identifiability & convergence diagnostics (bound hits, degenerate-fit
 *   rejection, finite-difference/analytical Jacobian condition number for K,
 *   non-monotonic trajectory flag).
 * - Unified BIC model selection across all n >= 4 (reporting RMSE, R^2, R^2_adj,
 *   AIC, BIC, and AICc when n > k_eff + 1, plus deltaBic weak-evidence flag).
 */

const LN2 = Math.LN2;

function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r += 1) {
      const v = Math.abs(M[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivot = r;
      }
    }
    if (!(maxAbs > 1e-18)) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    for (let r = col + 1; r < n; r += 1) {
      const f = M[r][col] / diag;
      for (let c = col; c <= n; c += 1) {
        M[r][c] -= f * M[col][c];
      }
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r -= 1) {
    let s = M[r][n];
    for (let c = r + 1; c < n; c += 1) s -= M[r][c] * x[c];
    x[r] = s / M[r][r];
    if (!Number.isFinite(x[r])) return null;
  }
  return x;
}

/**
 * Compute condition number kappa_2(J) = sqrt(lambda_max(J^T J) / lambda_min(J^T J))
 * for a small (p <= 3) Jacobian using Jacobi symmetric eigendecomposition on J^T J.
 */
function jacobianConditionNumber(J) {
  const n = J.length;
  const p = J[0].length;
  const G = Array.from({ length: p }, () => new Array(p).fill(0));
  for (let i = 0; i < n; i += 1) {
    const row = J[i];
    for (let a = 0; a < p; a += 1) {
      for (let b = 0; b < p; b += 1) {
        G[a][b] += row[a] * row[b];
      }
    }
  }
  // Symmetric Jacobi eigenvalues on p x p matrix (p <= 3)
  const A = G.map((r) => [...r]);
  for (let iter = 0; iter < 50; iter += 1) {
    let maxOff = 0;
    let pi = 0;
    let qi = 1;
    for (let a = 0; a < p; a += 1) {
      for (let b = a + 1; b < p; b += 1) {
        if (Math.abs(A[a][b]) > maxOff) {
          maxOff = Math.abs(A[a][b]);
          pi = a;
          qi = b;
        }
      }
    }
    if (maxOff < 1e-18) break;
    const diff = A[qi][qi] - A[pi][pi];
    const tau = diff / (2 * A[pi][qi]);
    const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
    const c = 1 / Math.hypot(1, t);
    const s = t * c;
    const app = A[pi][pi];
    const aqq = A[qi][qi];
    const apq = A[pi][qi];
    A[pi][pi] = app - t * apq;
    A[qi][qi] = aqq + t * apq;
    A[pi][qi] = 0;
    A[qi][pi] = 0;
    for (let k = 0; k < p; k += 1) {
      if (k === pi || k === qi) continue;
      const akp = A[k][pi];
      const akq = A[k][qi];
      A[k][pi] = c * akp - s * akq;
      A[pi][k] = A[k][pi];
      A[k][qi] = s * akp + c * akq;
      A[qi][k] = A[k][qi];
    }
  }
  const eigs = Array.from({ length: p }, (_, i) => A[i][i]);
  const lMax = Math.max(...eigs);
  const lMin = Math.min(...eigs);
  if (!(lMax > 0) || !(lMin > 0)) return Infinity;
  return Math.sqrt(lMax / lMin);
}

/**
 * Bounded Levenberg-Marquardt optimizer with exact analytical Jacobian and
 * trust-region damping.
 */
function boundedLM(evalFn, p0, lower, upper, maxIter = 400) {
  const pDim = p0.length;
  const clamp = (p) =>
    p.map((v, i) => {
      if (!Number.isFinite(v)) return 0.5 * (lower[i] + upper[i]);
      return Math.min(upper[i], Math.max(lower[i], v));
    });

  let p = clamp(p0);
  let cur = evalFn(p);
  if (!cur || !Number.isFinite(cur.sse)) {
    return { params: p, sse: Infinity, converged: false, iterations: 0, jacobian: null };
  }

  let lambda = 1e-3;
  let converged = false;
  let iter = 0;

  for (iter = 0; iter < maxIter; iter += 1) {
    const { res, J, sse } = cur;
    const n = res.length;
    const JtJ = Array.from({ length: pDim }, () => new Array(pDim).fill(0));
    const Jtr = new Array(pDim).fill(0);

    for (let i = 0; i < n; i += 1) {
      const Ji = J[i];
      const ri = res[i];
      for (let a = 0; a < pDim; a += 1) {
        Jtr[a] -= Ji[a] * ri;
        for (let b = 0; b < pDim; b += 1) {
          JtJ[a][b] += Ji[a] * Ji[b];
        }
      }
    }

    // Check scale-invariant projected cosine gradient optimality (More / SciPy gtol)
    const resNorm = Math.sqrt(sse);
    let maxCosGrad = 0;
    for (let a = 0; a < pDim; a += 1) {
      const g = Jtr[a]; // descent direction component
      const atLo = p[a] <= lower[a] + 1e-15 && g < 0;
      const atHi = p[a] >= upper[a] - 1e-15 && g > 0;
      if (!atLo && !atHi) {
        const colNorm = Math.sqrt(Math.max(JtJ[a][a], 0));
        const cosGrad = colNorm > 0 && resNorm > 0 ? Math.abs(g) / (colNorm * resNorm) : Math.abs(g);
        if (cosGrad > maxCosGrad) maxCosGrad = cosGrad;
      }
    }
    if (maxCosGrad < 1e-9 || sse < 1e-26) {
      converged = true;
      break;
    }

    let accepted = false;
    for (let tries = 0; tries < 25; tries += 1) {
      const damped = JtJ.map((row, a) =>
        row.map((val, b) => (a === b ? val + lambda * Math.max(val, 1e-12) : val)),
      );
      const step = solveLinearSystem(damped, Jtr);
      if (!step) {
        lambda *= 10;
        continue;
      }
      const candP = clamp(p.map((v, a) => v + step[a]));
      const cand = evalFn(candP);
      if (cand && Number.isFinite(cand.sse) && cand.sse < sse) {
        const relImp = (sse - cand.sse) / Math.max(sse, 1e-15);
        const stepNorm = Math.hypot(...candP.map((v, a) => (v - p[a]) / (Math.abs(p[a]) + 1e-12)));
        p = candP;
        cur = cand;
        lambda = Math.max(1e-12, lambda * 0.3);
        accepted = true;
        if (relImp < 1e-14 && stepNorm < 1e-10) {
          converged = true;
        }
        break;
      }
      lambda = Math.min(1e14, lambda * 5);
    }

    if (converged) break;
    if (!accepted) {
      if (maxCosGrad < 1e-5) converged = true;
      break;
    }
  }

  return {
    params: p,
    sse: cur.sse,
    predictions: cur.pred,
    jacobian: cur.J,
    converged,
    iterations: iter,
  };
}

function computeModelStats(volumes, predictions, numParams) {
  const n = volumes.length;
  const meanV = volumes.reduce((s, v) => s + v, 0) / n;
  let sse = 0;
  let sst = 0;
  for (let i = 0; i < n; i += 1) {
    const err = predictions[i] - volumes[i];
    sse += err * err;
    const dv = volumes[i] - meanV;
    sst += dv * dv;
  }
  const rmse = Math.sqrt(sse / n);
  const r2 = sst > 0 ? 1 - sse / sst : null;
  const r2Adj =
    r2 !== null && n > numParams + 1
      ? 1 - (sse / (n - numParams)) / (sst / (n - 1))
      : null;

  const kEff = numParams + 1; // parameters + residual variance sigma^2
  const exactZeroSse = sse === 0;
  const aic = exactZeroSse ? -Infinity : n * Math.log(sse / n) + 2 * kEff;
  const bic = exactZeroSse ? -Infinity : n * Math.log(sse / n) + kEff * Math.log(n);
  const aicc =
    n > kEff + 1
      ? exactZeroSse
        ? -Infinity
        : aic + (2 * kEff * (kEff + 1)) / (n - kEff - 1)
      : null;

  return { sse, rmse, r2, r2Adj, aic, bic, aicc, kEff, exactZeroSse };
}

function fitExponential(tau, volumes) {
  const n = tau.length;
  const tSpan = tau[n - 1] - tau[0];
  const vMax = Math.max(...volumes);
  if (!(tSpan > 0) || !(vMax > 0)) {
    return { eligible: false, reason: 'No positive tumor volume or zero time span.' };
  }

  // Log-linear OLS seed over positive volumes
  const posIdx = [];
  for (let i = 0; i < n; i += 1) if (volumes[i] > 0) posIdx.push(i);
  if (posIdx.length < 2) {
    return { eligible: false, reason: 'At least 2 positive volume observations are required.' };
  }

  let meanT = 0;
  let meanLogV = 0;
  for (let k = 0; k < posIdx.length; k += 1) {
    meanT += tau[posIdx[k]];
    meanLogV += Math.log(volumes[posIdx[k]]);
  }
  meanT /= posIdx.length;
  meanLogV /= posIdx.length;
  let num = 0;
  let den = 0;
  for (let k = 0; k < posIdx.length; k += 1) {
    const dt = tau[posIdx[k]] - meanT;
    num += dt * (Math.log(volumes[posIdx[k]]) - meanLogV);
    den += dt * dt;
  }
  const rSeed = den > 0 ? num / den : 0;
  const v0Seed = Math.exp(meanLogV - rSeed * meanT);

  // Sensible physical bounds preventing degenerate r -> infinity / V0 -> 0 blow-ups
  const rBound = Math.min(2.0, 25.0 / tSpan);
  const lower = [Math.max(1e-9, vMax * 1e-6), -rBound];
  const upper = [vMax * 10.0, rBound];

  const evalFn = (p) => {
    const [v0, r] = p;
    const pred = new Array(n);
    const res = new Array(n);
    const J = new Array(n);
    let sse = 0;
    for (let i = 0; i < n; i += 1) {
      const e = Math.exp(r * tau[i]);
      const y = v0 * e;
      if (!Number.isFinite(y)) return null;
      pred[i] = y;
      res[i] = y - volumes[i];
      sse += res[i] * res[i];
      J[i] = [e, y * tau[i]];
    }
    return { pred, res, J, sse };
  };

  const seeds = [
    [v0Seed, rSeed],
    [Math.max(volumes[0], lower[0]), 0],
    [Math.max(volumes[0], lower[0]), 0.005],
    [Math.max(volumes[0], lower[0]), -0.005],
    [Math.max(volumes[0], lower[0]), 0.02],
    [Math.max(volumes[0], lower[0]), -0.02],
  ];

  let best = null;
  for (let s = 0; s < seeds.length; s += 1) {
    const fit = boundedLM(evalFn, seeds[s], lower, upper, 400);
    if (!best || fit.sse < best.sse) best = fit;
  }

  const [v0, r] = best.params;
  const boundHit =
    v0 <= lower[0] * (1 + 1e-4) ||
    v0 >= upper[0] * (1 - 1e-4) ||
    Math.abs(r) >= rBound * (1 - 1e-4);
  const identifiable = best.converged && !boundHit;
  const stats = computeModelStats(volumes, best.predictions, 2);
  const vdtDays = Math.abs(r) > 1e-12 ? LN2 / r : null;

  return {
    model: 'exponential',
    eligible: true,
    converged: best.converged,
    boundHit,
    identifiable,
    params: {
      v0Ml: v0,
      ratePerDay: r,
      sgrPctPerDay: r * 100,
      vdtDays,
      halvingTimeDays: r < -1e-12 ? -LN2 / r : null,
    },
    predictions: best.predictions,
    jacobianCond: best.jacobian ? jacobianConditionNumber(best.jacobian) : Infinity,
    ...stats,
  };
}

function fitGompertz(tau, volumes) {
  const n = tau.length;
  const tSpan = tau[n - 1] - tau[0];
  const vMax = Math.max(...volumes);
  const lower = [Math.max(1e-9, vMax * 1e-6), vMax * 0.5, 1e-6];
  const upper = [vMax * 2.0, vMax * 50.0, Math.min(2.0, 20.0 / tSpan)];

  const evalFn = (p) => {
    const [v0, K, beta] = p;
    if (!(v0 > 0 && K > v0 && beta > 0)) return null;
    const lnRatio = Math.log(v0 / K);
    const pred = new Array(n);
    const res = new Array(n);
    const J = new Array(n);
    let sse = 0;
    for (let i = 0; i < n; i += 1) {
      const ti = tau[i];
      const eb = Math.exp(-beta * ti);
      const y = K * Math.exp(lnRatio * eb);
      if (!Number.isFinite(y)) return null;
      pred[i] = y;
      res[i] = y - volumes[i];
      sse += res[i] * res[i];
      const dyDv0 = y * (eb / v0);
      const dyDK = y * ((1 - eb) / K);
      const dyDbeta = y * (-lnRatio * ti * eb);
      J[i] = [dyDv0, dyDK, dyDbeta];
    }
    return { pred, res, J, sse };
  };

  const kMults = [1.05, 1.2, 1.5, 2.2, 4.0, 8.0];
  const betaSeeds = [0.002, 0.008, 0.02, 0.05, 0.15];
  let best = null;
  for (let ki = 0; ki < kMults.length; ki += 1) {
    const kSeed = Math.max(vMax * kMults[ki], volumes[0] * 1.15);
    for (let bi = 0; bi < betaSeeds.length; bi += 1) {
      const v0Seed = Math.min(kSeed * 0.95, Math.max(volumes[0], lower[0]));
      const fit = boundedLM(evalFn, [v0Seed, kSeed, betaSeeds[bi]], lower, upper, 500);
      if (!best || fit.sse < best.sse) best = fit;
    }
  }

  if (!best || !Number.isFinite(best.sse)) {
    return { model: 'gompertz', eligible: true, converged: false, identifiable: false };
  }

  const [v0, K, beta] = best.params;
  const boundHit =
    v0 <= lower[0] * (1 + 1e-4) ||
    K <= lower[1] * (1 + 1e-4) ||
    K >= upper[1] * (1 - 1e-4) ||
    beta <= lower[2] * (1 + 1e-4) ||
    beta >= upper[2] * (1 - 1e-4);
  const carryingCapacityUnbounded = K >= 10 * vMax;
  const jacobianCond = best.jacobian ? jacobianConditionNumber(best.jacobian) : Infinity;
  const carryingCapacityIllConditioned = !Number.isFinite(jacobianCond) || jacobianCond > 1e4;
  const stats = computeModelStats(volumes, best.predictions, 3);
  const alpha0 = beta * Math.log(K / v0);
  const inflectionVolumeMl = K / Math.E;
  const inflectionDay = v0 < inflectionVolumeMl ? Math.log(Math.log(K / v0)) / beta : null;

  return {
    model: 'gompertz',
    eligible: true,
    converged: best.converged,
    boundHit,
    identifiable: best.converged && !boundHit && !carryingCapacityUnbounded,
    carryingCapacityUnbounded,
    carryingCapacityIllConditioned,
    jacobianCond,
    params: {
      v0Ml: v0,
      carryingCapacityMl: K,
      betaPerDay: beta,
      initialSgrPctPerDay: alpha0 * 100,
      inflectionVolumeMl,
      inflectionDay,
    },
    predictions: best.predictions,
    ...stats,
  };
}

function fitLogistic(tau, volumes) {
  const n = tau.length;
  const tSpan = tau[n - 1] - tau[0];
  const vMax = Math.max(...volumes);
  const lower = [Math.max(1e-9, vMax * 1e-6), vMax * 0.5, 1e-6];
  const upper = [vMax * 2.0, vMax * 50.0, Math.min(2.0, 20.0 / tSpan)];

  const evalFn = (p) => {
    const [v0, K, r] = p;
    if (!(v0 > 0 && K > v0 && r > 0)) return null;
    const pred = new Array(n);
    const res = new Array(n);
    const J = new Array(n);
    let sse = 0;
    for (let i = 0; i < n; i += 1) {
      const ti = tau[i];
      const er = Math.exp(-r * ti);
      const ratio = (K - v0) / v0;
      const denom = 1 + ratio * er;
      const y = K / denom;
      if (!Number.isFinite(y)) return null;
      pred[i] = y;
      res[i] = y - volumes[i];
      sse += res[i] * res[i];
      // Analytical partial derivatives of y = K / (1 + ((K-v0)/v0)*exp(-r*t))
      const invDen2 = 1 / (denom * denom);
      const dyDv0 = (K * K * er) / (v0 * v0) * invDen2;
      const dyDK = (denom - (K * er) / v0) * invDen2;
      const dyDr = K * ratio * ti * er * invDen2;
      J[i] = [dyDv0, dyDK, dyDr];
    }
    return { pred, res, J, sse };
  };

  const kMults = [1.05, 1.2, 1.5, 2.2, 4.0, 8.0];
  const rSeeds = [0.004, 0.012, 0.03, 0.08, 0.2];
  let best = null;
  for (let ki = 0; ki < kMults.length; ki += 1) {
    const kSeed = Math.max(vMax * kMults[ki], volumes[0] * 1.15);
    for (let ri = 0; ri < rSeeds.length; ri += 1) {
      const v0Seed = Math.min(kSeed * 0.95, Math.max(volumes[0], lower[0]));
      const fit = boundedLM(evalFn, [v0Seed, kSeed, rSeeds[ri]], lower, upper, 500);
      if (!best || fit.sse < best.sse) best = fit;
    }
  }

  if (!best || !Number.isFinite(best.sse)) {
    return { model: 'logistic', eligible: true, converged: false, identifiable: false };
  }

  const [v0, K, r] = best.params;
  const boundHit =
    v0 <= lower[0] * (1 + 1e-4) ||
    K <= lower[1] * (1 + 1e-4) ||
    K >= upper[1] * (1 - 1e-4) ||
    r <= lower[2] * (1 + 1e-4) ||
    r >= upper[2] * (1 - 1e-4);
  const carryingCapacityUnbounded = K >= 10 * vMax;
  const jacobianCond = best.jacobian ? jacobianConditionNumber(best.jacobian) : Infinity;
  const carryingCapacityIllConditioned = !Number.isFinite(jacobianCond) || jacobianCond > 1e4;
  const stats = computeModelStats(volumes, best.predictions, 3);
  const inflectionVolumeMl = K / 2;
  const inflectionDay = v0 < inflectionVolumeMl ? Math.log((K - v0) / v0) / r : null;

  return {
    model: 'logistic',
    eligible: true,
    converged: best.converged,
    boundHit,
    identifiable: best.converged && !boundHit && !carryingCapacityUnbounded,
    carryingCapacityUnbounded,
    carryingCapacityIllConditioned,
    jacobianCond,
    params: {
      v0Ml: v0,
      carryingCapacityMl: K,
      ratePerDay: r,
      inflectionVolumeMl,
      inflectionDay,
    },
    predictions: best.predictions,
    ...stats,
  };
}

/**
 * Compute interval/endpoint SGR & VDT and fit nonlinear growth models.
 */
export function analyzeGrowthKinetics(timepointsDays, volumesMl) {
  const n = timepointsDays.length;
  const t0 = timepointsDays[0];
  const tau = timepointsDays.map((t) => t - t0);

  // Interval SGR & VDT (monotonicity tracked on raw volume differences including zero-volume intervals)
  const intervals = [];
  let posIntervals = 0;
  let negIntervals = 0;
  for (let i = 1; i < n; i += 1) {
    const dt = timepointsDays[i] - timepointsDays[i - 1];
    const vPrev = volumesMl[i - 1];
    const vCur = volumesMl[i];
    if (vCur > vPrev + 1e-12) posIntervals += 1;
    else if (vCur < vPrev - 1e-12) negIntervals += 1;
    let sgrPerDay = null;
    let sgrPctPerDay = null;
    let vdtDays = null;
    let halvingTimeDays = null;
    if (dt > 0 && vPrev > 0 && vCur > 0) {
      sgrPerDay = Math.log(vCur / vPrev) / dt;
      sgrPctPerDay = sgrPerDay * 100;
      if (sgrPerDay > 1e-12) {
        vdtDays = LN2 / sgrPerDay;
      } else if (sgrPerDay < -1e-12) {
        vdtDays = LN2 / sgrPerDay;
        halvingTimeDays = -vdtDays;
      }
    }
    intervals.push({
      fromVisit: i - 1,
      toVisit: i,
      fromDay: timepointsDays[i - 1],
      toDay: timepointsDays[i],
      dtDays: dt,
      fromVolumeMl: vPrev,
      toVolumeMl: vCur,
      sgrPerDay,
      sgrPctPerDay,
      vdtDays,
      halvingTimeDays,
    });
  }

  const nonMonotonic = posIntervals > 0 && negIntervals > 0;

  // Endpoint SGR & VDT (baseline -> final)
  const totalDt = timepointsDays[n - 1] - timepointsDays[0];
  let endpointSgrPerDay = null;
  let endpointSgrPctPerDay = null;
  let endpointVdtDays = null;
  let endpointHalvingTimeDays = null;
  if (totalDt > 0 && volumesMl[0] > 0 && volumesMl[n - 1] > 0) {
    endpointSgrPerDay = Math.log(volumesMl[n - 1] / volumesMl[0]) / totalDt;
    endpointSgrPctPerDay = endpointSgrPerDay * 100;
    if (Math.abs(endpointSgrPerDay) > 1e-12) {
      endpointVdtDays = LN2 / endpointSgrPerDay;
      if (endpointSgrPerDay < 0) endpointHalvingTimeDays = -endpointVdtDays;
    }
  }

  // Fit Exponential (always attempted when >=2 positive volumes)
  const exponential = fitExponential(tau, volumesMl);

  // Strict net endpoint growth eligibility for saturating Gompertz & Logistic models
  const growthEligible =
    n >= 4 &&
    volumesMl[0] > 0 &&
    volumesMl[n - 1] > volumesMl[0] &&
    exponential.eligible &&
    exponential.identifiable &&
    exponential.params.ratePerDay > 0;

  const gompertz = growthEligible
    ? fitGompertz(tau, volumesMl)
    : {
        model: 'gompertz',
        eligible: false,
        reason:
          n < 4
            ? 'Requires at least 4 timepoints.'
            : 'Saturating growth models are only fitted to net-growing trajectories (final volume > baseline volume and positive exponential rate).',
      };

  const logistic = growthEligible
    ? fitLogistic(tau, volumesMl)
    : {
        model: 'logistic',
        eligible: false,
        reason:
          n < 4
            ? 'Requires at least 4 timepoints.'
            : 'Saturating growth models are only fitted to net-growing trajectories (final volume > baseline volume and positive exponential rate).',
      };

  // Unified BIC model selection strictly among converged, identifiable eligible models
  // (never promote a bound-hit or unidentifiable fit as the selected model).
  const selectionPool = [exponential, gompertz, logistic].filter(
    (m) => m.eligible && m.converged && m.identifiable && Number.isFinite(m.sse),
  );

  let selectedModel = null;
  let runnerUpModel = null;
  let deltaBic = null;
  let weakModelEvidence = false;

  if (selectionPool.length > 0) {
    const ranked = [...selectionPool].sort((a, b) => {
      if (a.bic !== b.bic) return a.bic - b.bic;
      // Tie-break: simpler model (fewer parameters), then smaller SSE
      if (a.kEff !== b.kEff) return a.kEff - b.kEff;
      return a.sse - b.sse;
    });
    selectedModel = ranked[0].model;
    if (ranked.length > 1) {
      runnerUpModel = ranked[1].model;
      deltaBic =
        Number.isFinite(ranked[0].bic) && Number.isFinite(ranked[1].bic)
          ? ranked[1].bic - ranked[0].bic
          : null;
      if (deltaBic !== null && deltaBic < 2.0) {
        weakModelEvidence = true;
      }
    }
  }

  const warnings = [];
  if (nonMonotonic) {
    warnings.push(
      'Volume trajectory is non-monotonic (contains both growth and shrinkage intervals); whole-course exponential rates summarize net trend and should be interpreted alongside per-interval SGR.',
    );
  }
  if (exponential.eligible && !exponential.identifiable) {
    warnings.push(
      'Exponential NLS fit hit parameter bounds or did not converge cleanly; global rate estimates may be unidentifiable.',
    );
  }
  if (
    (gompertz.eligible && (gompertz.carryingCapacityUnbounded || gompertz.carryingCapacityIllConditioned)) ||
    (logistic.eligible && (logistic.carryingCapacityUnbounded || logistic.carryingCapacityIllConditioned))
  ) {
    warnings.push(
      'Fitted carrying capacity K is ill-conditioned or near upper bounds; treat K as a descriptive curve-fit parameter rather than a clinical growth forecast.',
    );
  }
  if (weakModelEvidence && runnerUpModel) {
    warnings.push(
      `Model preference between ${selectedModel} and ${runnerUpModel} is weak (ΔBIC = ${deltaBic.toFixed(2)} < 2.0); do not over-interpret biological growth-law selection.`,
    );
  }

  return {
    intervals,
    nonMonotonic,
    endpoint: {
      totalDays: totalDt,
      sgrPerDay: endpointSgrPerDay,
      sgrPctPerDay: endpointSgrPctPerDay,
      vdtDays: endpointVdtDays,
      halvingTimeDays: endpointHalvingTimeDays,
    },
    models: {
      exponential,
      gompertz,
      logistic,
    },
    modelSelection: {
      criterion: 'BIC',
      selectedModel,
      runnerUpModel,
      deltaBic,
      weakModelEvidence,
    },
    warnings,
  };
}
