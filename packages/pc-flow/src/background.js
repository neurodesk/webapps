import { buildTissueMask } from "./decode.js";

export const BACKGROUND_ORDERS = ["none", "constant", "linear", "quadratic"];

const ORDER_TO_DEGREE = {
  none: -1,
  constant: 0,
  linear: 1,
  quadratic: 2,
};

const DEGREE_TO_ORDER = ["constant", "linear", "quadratic"];

function evalBasis(u, w, degree, out) {
  out[0] = 1;
  if (degree >= 1) {
    out[1] = u;
    out[2] = w;
  }
  if (degree >= 2) {
    out[3] = u * u;
    out[4] = u * w;
    out[5] = w * w;
  }
}

function nTermsForDegree(degree) {
  if (degree === 0) return 1;
  if (degree === 1) return 3;
  return 6;
}

/**
 * Weighted Householder QR least squares in Float64.
 * Returns { beta, R, rCondRatio, residualSd } where R is p×p upper-triangular
 * row-major, or null if rank-deficient.
 */
function solveWeightedQr(uArr, wArr, yArr, weights, degree) {
  const n = uArr.length;
  const p = nTermsForDegree(degree);
  if (n < Math.max(30, 5 * p)) {
    return { ok: false, reason: `Insufficient static pixels (${n} < ${Math.max(30, 5 * p)}).` };
  }

  // Build weighted matrix A (n × p, column-major for fast Householder) and rhs b (n)
  const cols = new Array(p);
  for (let j = 0; j < p; j++) cols[j] = new Float64Array(n);
  const rhs = new Float64Array(n);
  const basis = new Float64Array(p);

  for (let i = 0; i < n; i++) {
    const sw = Math.sqrt(weights[i]);
    evalBasis(uArr[i], wArr[i], degree, basis);
    for (let j = 0; j < p; j++) cols[j][i] = basis[j] * sw;
    rhs[i] = yArr[i] * sw;
  }

  // In-place Householder QR
  const R = new Float64Array(p * p);
  for (let k = 0; k < p; k++) {
    const colK = cols[k];
    let normSq = 0;
    for (let i = k; i < n; i++) normSq += colK[i] * colK[i];
    const norm = Math.sqrt(normSq);
    if (!Number.isFinite(norm) || norm === 0) {
      return { ok: false, reason: "Rank-deficient static-tissue design matrix." };
    }
    const sign = colK[k] >= 0 ? 1 : -1;
    const rkk = -sign * norm;
    const u0 = colK[k] - rkk;
    const vNormSq = normSq - colK[k] * colK[k] + u0 * u0;
    if (vNormSq === 0) {
      return { ok: false, reason: "Degenerate Householder reflector." };
    }
    colK[k] = u0;
    R[k * p + k] = rkk;

    const betaScale = 2 / vNormSq;
    for (let j = k + 1; j < p; j++) {
      const colJ = cols[j];
      let dot = 0;
      for (let i = k; i < n; i++) dot += colK[i] * colJ[i];
      const factor = betaScale * dot;
      for (let i = k; i < n; i++) colJ[i] -= factor * colK[i];
      R[k * p + j] = colJ[k];
    }

    let dotRhs = 0;
    for (let i = k; i < n; i++) dotRhs += colK[i] * rhs[i];
    const factorRhs = betaScale * dotRhs;
    for (let i = k; i < n; i++) rhs[i] -= factorRhs * colK[i];
  }

  // Conditioning check on diag(R)
  let minDiag = Infinity;
  let maxDiag = 0;
  for (let k = 0; k < p; k++) {
    const d = Math.abs(R[k * p + k]);
    if (d < minDiag) minDiag = d;
    if (d > maxDiag) maxDiag = d;
  }
  const rCondRatio = maxDiag > 0 ? minDiag / maxDiag : 0;
  if (!Number.isFinite(rCondRatio) || rCondRatio <= 1e-6) {
    return {
      ok: false,
      rCondRatio,
      reason: `Ill-conditioned polynomial surface (diag(R) ratio ${rCondRatio.toExponential(2)}).`,
    };
  }

  // Back-substitution for beta
  const beta = new Float64Array(p);
  for (let k = p - 1; k >= 0; k--) {
    let sum = rhs[k];
    for (let j = k + 1; j < p; j++) sum -= R[k * p + j] * beta[j];
    beta[k] = sum / R[k * p + k];
  }

  // Weighted residual variance s^2 = sum(w_i * r_i^2) / (n - p)
  let wrss = 0;
  for (let i = 0; i < n; i++) {
    evalBasis(uArr[i], wArr[i], degree, basis);
    let pred = 0;
    for (let j = 0; j < p; j++) pred += basis[j] * beta[j];
    const r = yArr[i] - pred;
    wrss += weights[i] * r * r;
  }
  const residualSd = Math.sqrt(wrss / (n - p));

  return { ok: true, beta, R, p, rCondRatio, residualSd };
}

/**
 * Compute maximum WLS prediction standard error over evaluation pixel indices:
 * solve R^T z = phi(u, w), SE = residualSd * ||z||_2.
 */
function maxPredictionSe(fit, evalIndices, nx, xm, ym, xs, ys, degree) {
  const { R, p, residualSd } = fit;
  const phi = new Float64Array(p);
  const z = new Float64Array(p);
  let maxSe = 0;
  for (let k = 0; k < evalIndices.length; k++) {
    const idx = evalIndices[k];
    const y = Math.floor(idx / nx);
    const x = idx - y * nx;
    evalBasis((x - xm) / xs, (y - ym) / ys, degree, phi);
    // Forward solve R^T z = phi (R^T is lower-triangular: R^T[i,j] = R[j,i])
    let normSq = 0;
    for (let i = 0; i < p; i++) {
      let sum = phi[i];
      for (let j = 0; j < i; j++) sum -= R[j * p + i] * z[j];
      const zi = sum / R[i * p + i];
      z[i] = zi;
      normSq += zi * zi;
    }
    const se = residualSd * Math.sqrt(normSq);
    if (se > maxSe) maxSe = se;
  }
  return maxSe;
}

function medianOf(arr) {
  if (!arr.length) return 0;
  const copy = Array.from(arr);
  copy.sort((a, b) => a - b);
  const mid = copy.length >> 1;
  return copy.length % 2 === 1 ? copy[mid] : 0.5 * (copy[mid - 1] + copy[mid]);
}

/**
 * Static-tissue weighted polynomial background velocity correction (Walker 1993,
 * Gatehouse 2010, Dyverfeldt 2015).
 *
 * Fits a time-averaged 2D polynomial (constant / linear / quadratic) on static
 * tissue selected by exact rank (lowest staticFraction temporal SD) with robust
 * steady-flow exclusion (|vMean - median| <= min(5, 0.1*VENC)) and optional
 * ROI exclusion, gated by conditioning and prediction SE at the target ROI(s).
 */
export function fitBackgroundOffset({
  velocity,
  magnitude,
  nx,
  ny,
  nt,
  order = "linear",
  roiUnion = null,
  vencCmS = null,
  magThreshFrac = 0.15,
  staticFraction = 0.6,
  maxPredSeCmS = 0.5,
  tissueInfo = null,
}) {
  if (!BACKGROUND_ORDERS.includes(order)) {
    throw new Error(`Unsupported background correction order "${order}".`);
  }
  const nPix = nx * ny;
  if (order === "none") {
    return {
      correctedVelocity: new Float64Array(velocity),
      backgroundSurface: new Float64Array(nPix),
      staticMask: new Uint8Array(nPix),
      tissueMask: tissueInfo ? tissueInfo.tissueMask : new Uint8Array(nPix),
      requestedOrder: "none",
      appliedOrder: "none",
      downgraded: false,
      fallbackReason: null,
      staticPixelCount: 0,
      residualSdCmS: null,
      maxPredSeCmS: 0,
      rCondRatio: null,
      coefficients: [],
    };
  }

  if (!magnitude) {
    throw new Error("Static-tissue background correction requires a magnitude/modulus series.");
  }

  const info = tissueInfo ?? buildTissueMask(magnitude, nx, ny, nt, magThreshFrac);
  const { magMean, tissueMask } = info;

  // Compute time-mean velocity and population temporal SD on tissue pixels
  const vMean = new Float64Array(nPix);
  const tStd = new Float64Array(nPix);
  const tissueIndices = [];
  for (let i = 0; i < nPix; i++) {
    if (!tissueMask[i]) continue;
    tissueIndices.push(i);
    let sum = 0;
    for (let t = 0; t < nt; t++) sum += velocity[t * nPix + i];
    const m = sum / nt;
    vMean[i] = m;
    let sumSq = 0;
    for (let t = 0; t < nt; t++) {
      const d = velocity[t * nPix + i] - m;
      sumSq += d * d;
    }
    tStd[i] = Math.sqrt(sumSq / nt);
  }

  // Exact rank selection of lowest staticFraction temporal SD (before ROI exclusion)
  tissueIndices.sort((a, b) => {
    const diff = tStd[a] - tStd[b];
    return diff !== 0 ? diff : a - b;
  });
  const kKeep = Math.floor(staticFraction * tissueIndices.length);
  const lowSdIndices = tissueIndices.slice(0, kKeep);

  // Exclude ROI pixels first to build Pass-1 low-SD candidate pool
  const pass1Indices = [];
  for (let k = 0; k < lowSdIndices.length; k++) {
    const idx = lowSdIndices[k];
    if (roiUnion && roiUnion[idx]) continue;
    pass1Indices.push(idx);
  }

  // Two-pass residual-based steady-flow exclusion:
  // Fit an initial surface on Pass-1 low-SD candidates (preserving steep true linear/quadratic
  // background ramps), then exclude steady-flow outliers whose residual exceeds vCap.
  const vCap = Number.isFinite(vencCmS) && vencCmS > 0 ? Math.min(5.0, 0.1 * vencCmS) : 5.0;
  const requestedDegree = ORDER_TO_DEGREE[order];
  const staticMask = new Uint8Array(nPix);
  const staticIndices = [];

  if (pass1Indices.length > 0) {
    let p1SumX = 0;
    let p1SumY = 0;
    for (let k = 0; k < pass1Indices.length; k++) {
      const idx = pass1Indices[k];
      const y = Math.floor(idx / nx);
      p1SumX += idx - y * nx;
      p1SumY += y;
    }
    const p1Xm = p1SumX / pass1Indices.length;
    const p1Ym = p1SumY / pass1Indices.length;
    let p1MaxX = 0;
    let p1MaxY = 0;
    for (let k = 0; k < pass1Indices.length; k++) {
      const idx = pass1Indices[k];
      const y = Math.floor(idx / nx);
      const dx = Math.abs(idx - y * nx - p1Xm);
      const dy = Math.abs(y - p1Ym);
      if (dx > p1MaxX) p1MaxX = dx;
      if (dy > p1MaxY) p1MaxY = dy;
    }
    const p1Xs = Math.max(p1MaxX, 1);
    const p1Ys = Math.max(p1MaxY, 1);

    const p1U = new Float64Array(pass1Indices.length);
    const p1W = new Float64Array(pass1Indices.length);
    const p1Y = new Float64Array(pass1Indices.length);
    const p1Wt = new Float64Array(pass1Indices.length);
    let p1MeanW = 0;
    for (let k = 0; k < pass1Indices.length; k++) {
      const idx = pass1Indices[k];
      const y = Math.floor(idx / nx);
      p1U[k] = (idx - y * nx - p1Xm) / p1Xs;
      p1W[k] = (y - p1Ym) / p1Ys;
      p1Y[k] = vMean[idx];
      const m = magMean[idx];
      p1Wt[k] = m * m;
      p1MeanW += m * m;
    }
    if (p1MeanW > 0) {
      const inv = pass1Indices.length / p1MeanW;
      for (let k = 0; k < pass1Indices.length; k++) p1Wt[k] *= inv;
    }

    let p1Fit = null;
    let p1Deg = -1;
    for (let deg = requestedDegree; deg >= 0; deg--) {
      const candidate = solveWeightedQr(p1U, p1W, p1Y, p1Wt, deg);
      if (candidate.ok) {
        p1Fit = candidate;
        p1Deg = deg;
        break;
      }
    }

    if (p1Fit) {
      const basis = new Float64Array(p1Fit.p);
      for (let k = 0; k < pass1Indices.length; k++) {
        const idx = pass1Indices[k];
        evalBasis(p1U[k], p1W[k], p1Deg, basis);
        let pred = 0;
        for (let j = 0; j < p1Fit.p; j++) pred += basis[j] * p1Fit.beta[j];
        if (Math.abs(vMean[idx] - pred) <= vCap) {
          staticMask[idx] = 1;
          staticIndices.push(idx);
        }
      }
    } else {
      const medV = medianOf(p1Y);
      for (let k = 0; k < pass1Indices.length; k++) {
        const idx = pass1Indices[k];
        if (Math.abs(vMean[idx] - medV) <= vCap) {
          staticMask[idx] = 1;
          staticIndices.push(idx);
        }
      }
    }
  }
  const excludedSteadyFraction =
    pass1Indices.length > 0 ? (pass1Indices.length - staticIndices.length) / pass1Indices.length : 0;

  const nStatic = staticIndices.length;
  // Determine ROI evaluation indices (for prediction SE guard)
  const evalIndices = [];
  if (roiUnion) {
    for (let i = 0; i < nPix; i++) {
      if (roiUnion[i]) evalIndices.push(i);
    }
  }
  const seTargetIndices = evalIndices.length > 0 ? evalIndices : tissueIndices;

  // Center and scale static coordinates
  let sumX = 0;
  let sumY = 0;
  for (let k = 0; k < nStatic; k++) {
    const idx = staticIndices[k];
    const y = Math.floor(idx / nx);
    const x = idx - y * nx;
    sumX += x;
    sumY += y;
  }
  const xm = nStatic > 0 ? sumX / nStatic : 0;
  const ym = nStatic > 0 ? sumY / nStatic : 0;
  let maxAbsX = 0;
  let maxAbsY = 0;
  for (let k = 0; k < nStatic; k++) {
    const idx = staticIndices[k];
    const y = Math.floor(idx / nx);
    const x = idx - y * nx;
    const dx = Math.abs(x - xm);
    const dy = Math.abs(y - ym);
    if (dx > maxAbsX) maxAbsX = dx;
    if (dy > maxAbsY) maxAbsY = dy;
  }
  const xs = Math.max(maxAbsX, 1);
  const ys = Math.max(maxAbsY, 1);

  const uArr = new Float64Array(nStatic);
  const wArr = new Float64Array(nStatic);
  const yArr = new Float64Array(nStatic);
  const weights = new Float64Array(nStatic);
  let meanW = 0;
  for (let k = 0; k < nStatic; k++) {
    const idx = staticIndices[k];
    const y = Math.floor(idx / nx);
    const x = idx - y * nx;
    uArr[k] = (x - xm) / xs;
    wArr[k] = (y - ym) / ys;
    yArr[k] = vMean[idx];
    const m = magMean[idx];
    const wi = m * m;
    weights[k] = wi;
    meanW += wi;
  }
  if (nStatic > 0 && meanW > 0) {
    const invMeanW = nStatic / meanW;
    for (let k = 0; k < nStatic; k++) weights[k] *= invMeanW;
  }

  let chosenFit = null;
  let chosenDegree = -1;
  let chosenMaxSe = 0;
  let firstFailureReason = null;

  for (let deg = requestedDegree; deg >= 0; deg--) {
    const fit = solveWeightedQr(uArr, wArr, yArr, weights, deg);
    if (!fit.ok) {
      if (!firstFailureReason) firstFailureReason = fit.reason;
      continue;
    }
    const maxSe = maxPredictionSe(fit, seTargetIndices, nx, xm, ym, xs, ys, deg);
    if (!Number.isFinite(maxSe) || maxSe > maxPredSeCmS) {
      if (!firstFailureReason) {
        firstFailureReason = `${DEGREE_TO_ORDER[deg]} surface prediction SE at ROI (${maxSe.toFixed(3)} cm/s) exceeds ${maxPredSeCmS} cm/s guard.`;
      }
      continue;
    }
    chosenFit = fit;
    chosenDegree = deg;
    chosenMaxSe = maxSe;
    break;
  }

  const backgroundSurface = new Float64Array(nPix);
  const correctedVelocity = new Float64Array(velocity);

  if (!chosenFit) {
    return {
      correctedVelocity,
      backgroundSurface,
      staticMask,
      tissueMask,
      requestedOrder: order,
      appliedOrder: "none",
      downgraded: true,
      fallbackReason: firstFailureReason || "Unable to fit a stable static-tissue surface.",
      staticPixelCount: nStatic,
      excludedSteadyFraction,
      residualSdCmS: null,
      maxPredSeCmS: null,
      rCondRatio: null,
      coefficients: [],
    };
  }

  // Evaluate fitted surface on tissue and ROI support only (zero in background air)
  const basis = new Float64Array(chosenFit.p);
  for (let i = 0; i < nPix; i++) {
    if (!tissueMask[i] && !(roiUnion && roiUnion[i])) continue;
    const y = Math.floor(i / nx);
    const x = i - y * nx;
    evalBasis((x - xm) / xs, (y - ym) / ys, chosenDegree, basis);
    let bg = 0;
    for (let j = 0; j < chosenFit.p; j++) bg += basis[j] * chosenFit.beta[j];
    backgroundSurface[i] = bg;
    for (let t = 0; t < nt; t++) {
      correctedVelocity[t * nPix + i] -= bg;
    }
  }

  const appliedOrder = DEGREE_TO_ORDER[chosenDegree];
  return {
    correctedVelocity,
    backgroundSurface,
    staticMask,
    tissueMask,
    requestedOrder: order,
    appliedOrder,
    downgraded: appliedOrder !== order,
    fallbackReason: appliedOrder !== order ? firstFailureReason : null,
    staticPixelCount: nStatic,
    excludedSteadyFraction,
    residualSdCmS: chosenFit.residualSd,
    maxPredSeCmS: chosenMaxSe,
    rCondRatio: chosenFit.rCondRatio,
    coefficients: Array.from(chosenFit.beta),
  };
}
