// Non-negative least squares (NNLS) and Tikhonov regularization routines ported from
// DECAES.jl v0.7.1 (Lawson & Hanson 1974; Whittall & MacKay 1989; Hansen 1992;
// Cultrera & Callegaro 2020; Doucette et al. 2020).
//
// All matrices A (m x n) are stored in column-major order: A[i, j] === A[j * m + i].

const EPS = Number.EPSILON;
const SQRT_EPS = Math.sqrt(EPS);
const PHI = 0.5 * (1 + Math.sqrt(5));
const INV_PHI = 1 / PHI;
const INV_PHI2 = INV_PHI * INV_PHI;
const INV_PHI3 = INV_PHI2 * INV_PHI;
const BRENT_ALPHA = 2 - PHI; // ~0.3819660112501051
const LOG_MIN_NORMAL_HALF = 0.5 * Math.log(2.2250738585072014e-308);
const LOG_MAX_FINITE_HALF = 0.5 * Math.log(Number.MAX_VALUE);

export const LCURVE_SLOPE_MAX_DEFAULT = 10.0;

/**
 * Compute data residual squared ||A x - b||^2 for column-major A (m x n).
 */
export function computeDataResidualSq(A, m, n, b, x) {
  let sumSq = 0;
  for (let i = 0; i < m; i += 1) {
    let pred = 0;
    for (let j = 0; j < n; j += 1) {
      const xj = x[j];
      if (xj !== 0) {
        pred += A[j * m + i] * xj;
      }
    }
    const diff = pred - b[i];
    sumSq += diff * diff;
  }
  return sumSq;
}

/**
 * Solve min ||M x - rhs||_2 for an active subset of p columns of column-major M (rows x n)
 * using full Householder QR factorization. Returns `{ z, R, rankDeficient }`, where `z` has
 * length p and `R` is the p x p upper-triangular factor stored row-major (`R[r * p + c]`).
 */
function solveSubsetHouseholderQR(M, rows, rhs, activeCols, p) {
  // Copy active columns into working column-major matrix W (rows x p) and copy rhs into qtb
  const W = new Float64Array(rows * p);
  for (let k = 0; k < p; k += 1) {
    const srcOff = activeCols[k] * rows;
    W.set(M.subarray(srcOff, srcOff + rows), k * rows);
  }
  const qtb = Float64Array.from(rhs);

  for (let k = 0; k < p; k += 1) {
    const colOff = k * rows;
    let normSq = 0;
    for (let i = k; i < rows; i += 1) {
      const v = W[colOff + i];
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm === 0) {
      continue;
    }
    const alpha = W[colOff + k];
    const beta = alpha >= 0 ? -norm : norm;
    const v0 = alpha - beta;
    let vNormSq = v0 * v0;
    for (let i = k + 1; i < rows; i += 1) {
      const v = W[colOff + i];
      vNormSq += v * v;
    }
    const tau = 2 / vNormSq;
    W[colOff + k] = beta;

    // Apply reflector to remaining columns j = k + 1 .. p - 1
    for (let j = k + 1; j < p; j += 1) {
      const jOff = j * rows;
      let dot = v0 * W[jOff + k];
      for (let i = k + 1; i < rows; i += 1) {
        dot += W[colOff + i] * W[jOff + i];
      }
      const scale = tau * dot;
      W[jOff + k] -= scale * v0;
      for (let i = k + 1; i < rows; i += 1) {
        W[jOff + i] -= scale * W[colOff + i];
      }
    }

    // Apply reflector to rhs
    let dotB = v0 * qtb[k];
    for (let i = k + 1; i < rows; i += 1) {
      dotB += W[colOff + i] * qtb[i];
    }
    const scaleB = tau * dotB;
    qtb[k] -= scaleB * v0;
    for (let i = k + 1; i < rows; i += 1) {
      qtb[i] -= scaleB * W[colOff + i];
    }
  }

  // Extract upper-triangular R (p x p, row-major) and check diagonal conditioning
  const R = new Float64Array(p * p);
  let maxDiag = 0;
  for (let r = 0; r < p; r += 1) {
    const diag = Math.abs(W[r * rows + r]);
    if (diag > maxDiag) {
      maxDiag = diag;
    }
    for (let c = r; c < p; c += 1) {
      R[r * p + c] = W[c * rows + r];
    }
  }

  const diagTol = maxDiag * Math.max(rows, p) * EPS * 16;
  const z = new Float64Array(p);
  let rankDeficient = maxDiag === 0;
  for (let r = p - 1; r >= 0; r -= 1) {
    const diag = R[r * p + r];
    if (Math.abs(diag) <= diagTol) {
      rankDeficient = true;
      z[r] = 0;
      continue;
    }
    let sum = qtb[r];
    for (let c = r + 1; c < p; c += 1) {
      sum -= R[r * p + c] * z[c];
    }
    z[r] = sum / diag;
  }

  return { z, R, rankDeficient };
}

/**
 * Compute quadratic form q = x_P^T (R^T R)^{-1} x_P = ||R^{-T} x_P||^2
 * from upper-triangular row-major R (p x p) and active coefficients xp (length p).
 */
function invQuadFormFromUpperR(R, xp, p) {
  if (p === 0) {
    return 0;
  }
  const y = new Float64Array(p);
  let sumSq = 0;
  for (let i = 0; i < p; i += 1) {
    const diag = R[i * p + i];
    if (diag === 0) {
      return Number.NaN;
    }
    let s = xp[i];
    for (let k = 0; k < i; k += 1) {
      s -= R[k * p + i] * y[k];
    }
    const yi = s / diag;
    y[i] = yi;
    sumSq += yi * yi;
  }
  return sumSq;
}

/**
 * Reference Householder-QR Lawson-Hanson NNLS solver.
 * Solves min_{x >= 0} ||A x - b||_2^2 + mu^2 ||x||_2^2.
 * Handles full passive sets up to p = n (when mu > 0, m_aug = m + n), rank-deficient columns,
 * passive-set deletion, zero right-hand sides, and exact quadratic form q = x^T (A_P^T A_P + mu^2 I)^{-1} x.
 *
 * @param {Float64Array} A - Column-major (m x n)
 * @param {number} m
 * @param {number} n
 * @param {Float64Array} b - Length m
 * @param {number} [mu=0] - Tikhonov penalty weight (>= 0)
 * @param {{ maxIter?: number, seedActive?: Int32Array | number[] | null, seedCount?: number }} [opts]
 */
export function nnlsSolve(A, m, n, b, mu = 0, opts = {}) {
  const maxIter = opts.maxIter ?? Math.max(3 * n, 30);
  const useReg = mu > 0;
  const rows = useReg ? m + n : m;
  const maxPassive = Math.min(rows, n);

  // Build working matrix M (rows x n) and rhs (rows)
  let M = A;
  let rhs = b;
  if (useReg) {
    M = new Float64Array(rows * n);
    for (let j = 0; j < n; j += 1) {
      M.set(A.subarray(j * m, (j + 1) * m), j * rows);
      M[j * rows + m + j] = mu;
    }
    rhs = new Float64Array(rows);
    rhs.set(b, 0);
  }

  // Scale dual tolerance by max |A^T b|
  let cScale = 0;
  for (let j = 0; j < n; j += 1) {
    let dot = 0;
    const colOff = j * m;
    for (let i = 0; i < m; i += 1) {
      dot += A[colOff + i] * b[i];
    }
    const absDot = Math.abs(dot);
    if (absDot > cScale) {
      cScale = absDot;
    }
  }

  const x = new Float64Array(n);
  if (cScale === 0) {
    let resNormSq = 0;
    for (let i = 0; i < m; i += 1) {
      resNormSq += b[i] * b[i];
    }
    return {
      x,
      activeIndices: new Int32Array(0),
      nPassive: 0,
      resNormSq,
      seminormSq: 0,
      invQuadForm: 0,
      converged: true,
    };
  }

  const wTol = 16 * Math.max(m, n) * EPS * cScale;
  const inP = new Uint8Array(n);
  const activeCols = new Int32Array(n);
  let p = 0;

  // Optional warm start (e.g., from Gram solver or adjacent mu)
  if (opts.seedActive && (opts.seedCount ?? opts.seedActive.length) > 0) {
    const seedLen = Math.min(opts.seedCount ?? opts.seedActive.length, maxPassive);
    for (let k = 0; k < seedLen; k += 1) {
      const col = opts.seedActive[k];
      if (col >= 0 && col < n && !inP[col]) {
        inP[col] = 1;
        activeCols[p] = col;
        p += 1;
      }
    }
    // Feasibility pass on seeded active set
    while (p > 0) {
      const { z, rankDeficient } = solveSubsetHouseholderQR(M, rows, rhs, activeCols, p);
      if (rankDeficient) {
        // Fall back to cold start if seed was singular
        inP.fill(0);
        p = 0;
        x.fill(0);
        break;
      }
      let minIdx = -1;
      let minVal = 0;
      for (let k = 0; k < p; k += 1) {
        if (z[k] <= minVal) {
          minVal = z[k];
          minIdx = k;
        }
      }
      if (minIdx >= 0) {
        const dropCol = activeCols[minIdx];
        inP[dropCol] = 0;
        x[dropCol] = 0;
        activeCols[minIdx] = activeCols[p - 1];
        p -= 1;
      } else {
        x.fill(0);
        for (let k = 0; k < p; k += 1) {
          x[activeCols[k]] = z[k];
        }
        break;
      }
    }
  }

  const rVec = new Float64Array(rows);
  const w = new Float64Array(n);
  const blocked = new Uint8Array(n);
  let lastR = null;
  let iter = 0;
  let converged = false;

  while (iter < maxIter) {
    // Compute residual r = rhs - M x
    for (let i = 0; i < rows; i += 1) {
      rVec[i] = rhs[i];
    }
    for (let k = 0; k < p; k += 1) {
      const col = activeCols[k];
      const xk = x[col];
      const colOff = col * rows;
      for (let i = 0; i < rows; i += 1) {
        rVec[i] -= M[colOff + i] * xk;
      }
    }

    // Compute dual w = M^T r for inactive, unblocked columns
    let bestW = wTol;
    let bestCol = -1;
    for (let j = 0; j < n; j += 1) {
      if (inP[j] || blocked[j]) {
        w[j] = 0;
        continue;
      }
      const colOff = j * rows;
      let dot = 0;
      for (let i = 0; i < rows; i += 1) {
        dot += M[colOff + i] * rVec[i];
      }
      w[j] = dot;
      if (dot > bestW) {
        bestW = dot;
        bestCol = j;
      }
    }

    if (bestCol < 0 || p >= maxPassive) {
      converged = true;
      break;
    }

    // Move bestCol into passive set
    inP[bestCol] = 1;
    activeCols[p] = bestCol;
    p += 1;

    // Inner loop: solve unconstrained LS on passive set and enforce x >= 0
    while (iter < maxIter) {
      iter += 1;
      const { z, R, rankDeficient } = solveSubsetHouseholderQR(M, rows, rhs, activeCols, p);
      if (rankDeficient) {
        // Reject collinear column entry
        p -= 1;
        const rejectCol = activeCols[p];
        inP[rejectCol] = 0;
        x[rejectCol] = 0;
        blocked[rejectCol] = 1;
        break;
      }

      let allPositive = true;
      for (let k = 0; k < p; k += 1) {
        if (z[k] <= 0) {
          allPositive = false;
          break;
        }
      }

      if (allPositive) {
        x.fill(0);
        for (let k = 0; k < p; k += 1) {
          x[activeCols[k]] = z[k];
        }
        lastR = R;
        blocked.fill(0);
        break;
      }

      // Compute largest feasible step alpha in (0, 1] along x -> z
      let step = 2;
      for (let k = 0; k < p; k += 1) {
        if (z[k] <= 0) {
          const col = activeCols[k];
          const denom = x[col] - z[k];
          const ratio = denom > 0 ? x[col] / denom : 0;
          if (ratio < step) {
            step = ratio;
          }
        }
      }

      if (step === 0) {
        // Reject newly added column to prevent cycling
        p -= 1;
        const rejectCol = activeCols[p];
        inP[rejectCol] = 0;
        x[rejectCol] = 0;
        blocked[rejectCol] = 1;
        break;
      }

      // Interpolate and drop all variables that hit zero
      for (let k = p - 1; k >= 0; k -= 1) {
        const col = activeCols[k];
        const nextVal = x[col] + step * (z[k] - x[col]);
        if (nextVal <= 0 || Math.abs(nextVal) <= EPS * Math.max(1, Math.abs(x[col]))) {
          x[col] = 0;
          inP[col] = 0;
          activeCols[k] = activeCols[p - 1];
          p -= 1;
        } else {
          x[col] = nextVal;
        }
      }
      lastR = null;
    }
  }

  // Ensure R matches final active set if needed for invQuadForm
  if (p > 0 && lastR === null) {
    const solved = solveSubsetHouseholderQR(M, rows, rhs, activeCols, p);
    lastR = solved.R;
  }

  const activeIndices = activeCols.slice(0, p);
  const xp = new Float64Array(p);
  let seminormSq = 0;
  for (let k = 0; k < p; k += 1) {
    const val = x[activeIndices[k]];
    xp[k] = val;
    seminormSq += val * val;
  }
  const resNormSq = computeDataResidualSq(A, m, n, b, x);
  const invQuadForm = p > 0 && lastR ? invQuadFormFromUpperR(lastR, xp, p) : 0;

  return {
    x,
    activeIndices,
    nPassive: p,
    resNormSq,
    seminormSq,
    invQuadForm,
    converged,
  };
}

/**
 * Compute exact active-set signature (order-independent BigInt bitmask).
 */
export function activeSetSignature(activeIndices, count) {
  let sig = 0n;
  for (let k = 0; k < count; k += 1) {
    sig |= 1n << BigInt(activeIndices[k]);
  }
  return sig;
}

/**
 * Fast Gram Cholesky active-set NNLS workspace ported from DECAES.jl NNLS.NNLSGram.
 * Uses cached active-set Gram block GP (plus optional full precomputed Gram matrix Gfull)
 * and left-looking Cholesky factorization L^T L = GP + mu^2 I, with automatic fallback
 * signals (NaN) whenever pivots are ill-conditioned or iteration cap is reached.
 */
export class NNLSGramWorkspace {
  constructor(m, n) {
    this.m = m;
    this.n = n;
    this.P = new Int32Array(n);
    this.inP = new Uint8Array(n);
    this.np = 0;
    this.GP = new Float64Array(n * n); // column-major n x n
    this.L = new Float64Array(n * n); // upper-triangular column-major L[row + col * n]
    this.c = new Float64Array(n);
    this.cScale = 0;
    this.xp = new Float64Array(n);
    this.r = new Float64Array(m);
    this.w = new Float64Array(n);
    this.dinv = new Float64Array(n);
    this.y = new Float64Array(n);
    this.jfree = new Int32Array(n);
    this.Gfull = null;
  }

  /**
   * Load mu-independent c = A^T b and optional precomputed full Gram matrix Gfull (n x n).
   */
  load(A, b, Gfull = null) {
    const { m, n, c } = this;
    this.Gfull = Gfull;
    let cmax = 0;
    for (let j = 0; j < n; j += 1) {
      const colOff = j * m;
      let sum = 0;
      for (let i = 0; i < m; i += 1) {
        sum += A[colOff + i] * b[i];
      }
      c[j] = sum;
      const absSum = Math.abs(sum);
      if (absSum > cmax) {
        cmax = absSum;
      }
    }
    this.cScale = cmax;
    return this;
  }

  /**
   * Reset active set to `indices[0..count-1]` and rebuild its Gram block.
   */
  setActive(A, indices, count) {
    const { inP, P } = this;
    inP.fill(0);
    for (let t = 0; t < count; t += 1) {
      const j = indices[t];
      P[t] = j;
      inP[j] = 1;
    }
    for (let t = 0; t < count; t += 1) {
      this._fillGramColumn(A, P[t], t, t + 1);
    }
    this.np = count;
    return this;
  }

  /**
   * Rebuild the active-set Gram block GP after switching to a new basis matrix A / Gfull
   * while preserving the warm-started active set P[0..np-1].
   */
  refreshGram(A) {
    const { P, np } = this;
    for (let t = 0; t < np; t += 1) {
      this._fillGramColumn(A, P[t], t, t + 1);
    }
    return this;
  }

  _fillGramColumn(A, j, colPos, len) {
    const { m, n, P, GP, Gfull } = this;
    if (Gfull) {
      const gOff = j * n;
      for (let s = 0; s < len; s += 1) {
        const val = Gfull[gOff + P[s]];
        GP[colPos * n + s] = val;
        GP[s * n + colPos] = val;
      }
      return;
    }
    const jOff = j * m;
    for (let s = 0; s < len; s += 1) {
      const sOff = P[s] * m;
      let dot = 0;
      for (let i = 0; i < m; i += 1) {
        dot += A[jOff + i] * A[sOff + i];
      }
      GP[colPos * n + s] = dot;
      GP[s * n + colPos] = dot;
    }
  }

  _addActive(A, j) {
    const pos = this.np;
    this.P[pos] = j;
    this.inP[j] = 1;
    this.np = pos + 1;
    this._fillGramColumn(A, j, pos, pos + 1);
  }

  _removeActive(pos) {
    const { P, inP, GP, n } = this;
    const last = this.np - 1;
    inP[P[pos]] = 0;
    if (pos < last) {
      P[pos] = P[last];
      const posOff = pos * n;
      const lastOff = last * n;
      for (let s = 0; s <= last; s += 1) {
        GP[posOff + s] = GP[lastOff + s];
      }
      for (let s = 0; s <= last; s += 1) {
        GP[s * n + pos] = GP[s * n + last];
      }
      GP[posOff + pos] = GP[lastOff + last];
    }
    this.np = last;
  }

  seminormSq() {
    let s = 0;
    for (let i = 0; i < this.np; i += 1) {
      const v = this.xp[i];
      s += v * v;
    }
    return s;
  }

  /**
   * Compute q = x_P^T (A_P^T A_P + mu^2 I)^{-1} x_P = ||L^{-T} x_P||^2
   * directly from the current upper Cholesky factor L.
   */
  invQuadForm() {
    const { L, xp, dinv, y, np, n } = this;
    let sumSq = 0;
    for (let i = 0; i < np; i += 1) {
      let t = xp[i];
      const colOff = i * n;
      for (let k = 0; k < i; k += 1) {
        t -= L[colOff + k] * y[k];
      }
      const yi = t * dinv[i];
      y[i] = yi;
      sumSq += yi * yi;
    }
    return sumSq;
  }

  activeSignature() {
    return activeSetSignature(this.P, this.np);
  }

  copySolutionInto(out) {
    out.fill(0);
    for (let i = 0; i < this.np; i += 1) {
      out[this.P[i]] = this.xp[i];
    }
    return out;
  }

  /**
   * Solve min_{x >= 0} ||A x - b||^2 + mu^2 ||x||^2 using warm-started Cholesky active set.
   * Returns data residual squared ||A x - b||^2 on success, or NaN if Cholesky conditioning
   * or iteration guard triggers (signaling caller to fall back to Householder QR).
   */
  solve(A, b, mu) {
    const { m, n, P, inP, GP, L, c, xp, r, w, dinv, jfree } = this;
    const muSq = mu * mu;
    const wTol = Math.pow(EPS, 0.75) * this.cScale;
    const epsPiv = 10 * n * EPS;
    const maxIter = 2 * n + 10;
    const maxP = mu > 0 ? n : Math.min(m, n);

    let iters = 0;
    let lvalid = 0;

    while (true) {
      iters += 1;
      if (iters > maxIter) {
        return Number.NaN;
      }
      const p = this.np;

      // Left-looking upper Cholesky factorization L^T L = GP[0..p-1, 0..p-1] + mu^2 I
      for (let jcol = lvalid; jcol < p; jcol += 1) {
        const jOff = jcol * n;
        for (let k = 0; k < jcol; k += 1) {
          const kOff = k * n;
          let s2 = GP[jOff + k];
          for (let k2 = 0; k2 < k; k2 += 1) {
            s2 -= L[kOff + k2] * L[jOff + k2];
          }
          L[jOff + k] = s2 * dinv[k];
        }
        let s = GP[jOff + jcol] + muSq;
        for (let k = 0; k < jcol; k += 1) {
          const lkj = L[jOff + k];
          s -= lkj * lkj;
        }
        if (!(s > epsPiv * (GP[jOff + jcol] + muSq))) {
          return Number.NaN;
        }
        const Ljj = Math.sqrt(s);
        L[jOff + jcol] = Ljj;
        dinv[jcol] = 1 / Ljj;
      }
      lvalid = p;

      // Forward solve L^T y = c_P
      for (let i = 0; i < p; i += 1) {
        let s = c[P[i]];
        const iOff = i * n;
        for (let k = 0; k < i; k += 1) {
          s -= L[iOff + k] * xp[k];
        }
        xp[i] = s * dinv[i];
      }

      // Back solve L x = y
      for (let i = p - 1; i >= 0; i -= 1) {
        const xi = xp[i] * dinv[i];
        xp[i] = xi;
        const iOff = i * n;
        for (let k = 0; k < i; k += 1) {
          xp[k] -= L[iOff + k] * xi;
        }
      }

      // Feasibility check: drop most negative coefficient
      let imv = -1;
      let xmin = 0;
      for (let i = 0; i < p; i += 1) {
        if (xp[i] <= xmin) {
          xmin = xp[i];
          imv = i;
        }
      }
      if (imv >= 0) {
        this._removeActive(imv);
        if (imv < lvalid) {
          lvalid = imv;
        }
        continue;
      }

      // Inactive duals w_j = A[:, j]^T (b - A_P x_P)
      let nfree = 0;
      for (let j = 0; j < n; j += 1) {
        if (!inP[j]) {
          jfree[nfree] = j;
          nfree += 1;
        }
      }
      let wmax = wTol;
      let jmax = -1;
      const Gfull = this.Gfull;
      if (Gfull) {
        // Fast Gram dual: w_j = c_j - sum_t G[j, P_t] * xp_t (O(n*p) instead of O(n*m))
        for (let t = 0; t < nfree; t += 1) {
          const j = jfree[t];
          const gOff = j * n;
          let dot = c[j];
          for (let s = 0; s < p; s += 1) {
            dot -= Gfull[gOff + P[s]] * xp[s];
          }
          w[j] = dot;
          if (dot > wmax) {
            wmax = dot;
            jmax = j;
          }
        }
      } else {
        for (let i = 0; i < m; i += 1) {
          r[i] = b[i];
        }
        for (let t = 0; t < p; t += 1) {
          const xt = xp[t];
          const colOff = P[t] * m;
          for (let i = 0; i < m; i += 1) {
            r[i] -= xt * A[colOff + i];
          }
        }
        for (let t = 0; t < nfree; t += 1) {
          const j = jfree[t];
          const colOff = j * m;
          let dot = 0;
          for (let i = 0; i < m; i += 1) {
            dot += A[colOff + i] * r[i];
          }
          w[j] = dot;
          if (dot > wmax) {
            wmax = dot;
            jmax = j;
          }
        }
      }

      if (jmax >= 0) {
        if (p >= maxP) {
          return Number.NaN;
        }
        this._addActive(A, jmax);
        // Batch-enter up to 3 additional strong dual violators when regularized (mu > 0).
        // For unregularized mu === 0, single-column entry avoids inserting near-collinear
        // neighboring T2 columns simultaneously into the unregularized Gram Cholesky factor.
        if (mu > 0) {
          const wThresh = Math.max(wTol, 0.2 * wmax);
          for (let extra = 0; extra < 3; extra += 1) {
            if (this.np >= maxP) {
              break;
            }
            let wBest = wThresh;
            let jBest = -1;
            for (let j = 0; j < n; j += 1) {
              if (!inP[j] && w[j] > wBest) {
                wBest = w[j];
                jBest = j;
              }
            }
            if (jBest < 0) {
              break;
            }
            this._addActive(A, jBest);
          }
        }
        continue;
      }

      // Compute exact data residual r = b - A_P x_P and ||r||^2 once upon convergence
      if (Gfull) {
        for (let i = 0; i < m; i += 1) {
          r[i] = b[i];
        }
        for (let t = 0; t < p; t += 1) {
          const xt = xp[t];
          const colOff = P[t] * m;
          for (let i = 0; i < m; i += 1) {
            r[i] -= xt * A[colOff + i];
          }
        }
      }
      let resSq = 0;
      for (let i = 0; i < m; i += 1) {
        resSq += r[i] * r[i];
      }
      return resSq;
    }
  }
}

// ============================================================================
// 1D Root-Finding & Minimization ported from DECAES.jl optimization.jl
// ============================================================================

export function bracketRootMonotonic(f, a0, step0, { dilate = 1.5, mono = 1, maxiters = 6 } = {}) {
  let a = a0;
  let fa = f(a);
  if (!Number.isFinite(fa)) {
    return { a, b: a, fa: Number.NaN, fb: Number.NaN };
  }
  if (fa === 0) {
    return { a, b: a, fa, fb: fa };
  }
  const sgnDelta = Math.sign(mono) * Math.sign(fa);
  let delta = step0;
  let b = a - sgnDelta * delta;
  let fb = f(b);
  if (!Number.isFinite(fb)) {
    return { a, b: a, fa, fb: fa };
  }
  if (fb === 0) {
    return { a: b, b, fa: fb, fb };
  }
  delta *= dilate;
  let cnt = 0;
  while (fa * fb > 0 && cnt < maxiters) {
    a = b;
    fa = fb;
    b = a - sgnDelta * delta;
    fb = f(b);
    if (!Number.isFinite(fb)) {
      return { a, b: a, fa, fb: fa };
    }
    if (fb === 0) {
      return { a: b, b, fa: fb, fb };
    }
    delta *= dilate;
    cnt += 1;
  }
  return a < b ? { a, b, fa, fb } : { a: b, b: a, fa: fb, fb: fa };
}

function secantStep(a, b, fa, fb) {
  return a - (fa * (b - a)) / (fb - fa);
}

function inverseQuadraticStep(a, b, c, fa, fb, fc) {
  let s = 0;
  s += (a * fb * fc) / ((fa - fb) * (fa - fc));
  s += (b * fa * fc) / ((fb - fa) * (fb - fc));
  s += (c * fa * fb) / ((fc - fa) * (fc - fb));
  return s;
}

export function brentRoot(f, x0, x1, fx0, fx1, { xatol = 0, xrtol = 0, ftol = 0, maxiters = 100 } = {}) {
  if (fx0 === 0) {
    return { x: x0, fx: fx0 };
  }
  if (fx1 === 0) {
    return { x: x1, fx: fx1 };
  }
  let a = x0;
  let b = x1;
  let fa = fx0;
  let fb = fx1;
  if (Math.abs(fa) < Math.abs(fb)) {
    [a, b] = [b, a];
    [fa, fb] = [fb, fa];
  }
  let c = x0;
  let d = x0;
  let fc = fx0;
  let mflag = true;

  for (let iter = 0; iter < maxiters; iter += 1) {
    if (Math.abs(b - a) <= 2 * (xatol + xrtol * Math.abs(b))) {
      return { x: b, fx: fb };
    }

    let s = inverseQuadraticStep(a, b, c, fa, fb, fc);
    if (!Number.isFinite(s)) {
      s = secantStep(a, b, fa, fb);
    }

    let u = (3 * a + b) / 4;
    let v = b;
    if (u > v) {
      [u, v] = [v, u];
    }

    const tol = Math.max(xatol, xrtol * Math.max(Math.abs(b), Math.abs(c), Math.abs(d)));
    if (
      !(u < s && s < v) ||
      (mflag && Math.abs(s - b) >= Math.abs(b - c) / 2) ||
      (!mflag && Math.abs(s - b) >= Math.abs(b - c) / 2) ||
      (mflag && Math.abs(b - c) <= tol) ||
      (!mflag && Math.abs(c - d) <= tol)
    ) {
      s = 0.5 * (a + b);
      mflag = true;
    } else {
      mflag = false;
    }

    const fs = f(s);
    if (fs === 0) {
      return { x: s, fx: fs };
    }
    if (!Number.isFinite(fs)) {
      return { x: b, fx: fb };
    }
    if (Math.abs(fs) <= ftol) {
      return { x: s, fx: fs };
    }

    d = c;
    c = b;
    fc = fb;
    if (Math.sign(fa) * Math.sign(fs) < 0) {
      b = s;
      fb = fs;
    } else {
      a = s;
      fa = fs;
    }
    if (Math.abs(fa) < Math.abs(fb)) {
      [a, b] = [b, a];
      [fa, fb] = [fb, fa];
    }
  }
  return { x: b, fx: fb };
}

export function brentMinimize(f, x1In, x2In, { xrtol = SQRT_EPS, xatol = SQRT_EPS, maxiters = 100 } = {}) {
  let x1 = x1In;
  let x2 = x2In;
  let x = x1 + BRENT_ALPHA * (x2 - x1);
  let y = f(x);

  let dxOld = 0;
  let dx = 0;
  let xOlder = x;
  let xOld = x;
  let yOlder = y;
  let yOld = y;

  let iter = 0;
  while (iter < maxiters) {
    let p = 0;
    let q = 0;
    const xm = 0.5 * (x2 + x1);
    const dxTol = xatol + xrtol * Math.abs(x);
    if (Math.abs(x - xm) + 0.5 * (x2 - x1) <= 2 * dxTol) {
      break;
    }
    iter += 1;

    if (Math.abs(dxOld) > dxTol) {
      const r = (x - xOld) * (y - yOlder);
      q = (x - xOlder) * (y - yOld);
      p = (x - xOlder) * q - (x - xOld) * r;
      q = 2 * (q - r);
      if (q > 0) {
        p = -p;
      } else {
        q = -q;
      }
    }

    if (Math.abs(p) < Math.abs(0.5 * q * dxOld) && p < q * (x2 - x) && p < q * (x - x1)) {
      dxOld = dx;
      dx = p / q;
      const xTmp = x + dx;
      if (xTmp - x1 < 2 * dxTol || x2 - xTmp < 2 * dxTol) {
        dx = x < xm ? dxTol : -dxTol;
      }
    } else {
      dxOld = x < xm ? x2 - x : x1 - x;
      dx = BRENT_ALPHA * dxOld;
    }

    const xNew = Math.abs(dx) >= dxTol ? x + dx : x + (dx > 0 ? dxTol : -dxTol);
    const yNew = f(xNew);

    if (yNew < y) {
      if (xNew < x) {
        x2 = x;
      } else {
        x1 = x;
      }
      xOlder = xOld;
      xOld = x;
      x = xNew;
      yOlder = yOld;
      yOld = y;
      y = yNew;
    } else {
      if (xNew < x) {
        x1 = xNew;
      } else {
        x2 = xNew;
      }
      if (yNew <= yOld || xOld === x) {
        xOlder = xOld;
        xOld = xNew;
        yOlder = yOld;
        yOld = yNew;
      } else if (yNew <= yOlder || xOlder === x || xOlder === xOld) {
        xOlder = xNew;
        yOlder = yNew;
      }
    }
  }

  return { x, y, lo: x1, hi: x2 };
}

// ============================================================================
// Helper: Solve with Gram fast path + Householder QR fallback
// ============================================================================

function solveGramOrQr(gram, A, m, n, b, mu) {
  const resSq = gram.solve(A, b, mu);
  if (Number.isFinite(resSq)) {
    return {
      resSq,
      seminormSq: gram.seminormSq(),
      invQuadForm: gram.invQuadForm(),
      sig: gram.activeSignature(),
      usedFallback: false,
    };
  }
  const qr = nnlsSolve(A, m, n, b, mu, {
    seedActive: gram.P,
    seedCount: gram.np,
  });
  gram.setActive(A, qr.activeIndices, qr.nPassive);
  return {
    resSq: qr.resNormSq,
    seminormSq: qr.seminormSq,
    invQuadForm: qr.invQuadForm,
    sig: activeSetSignature(qr.activeIndices, qr.nPassive),
    usedFallback: true,
  };
}

function chi2Ratio(resSq, resSqMin) {
  if (resSqMin === 0) {
    return resSq === 0 ? 1 : Number.POSITIVE_INFINITY;
  }
  return resSq / resSqMin;
}

// ============================================================================
// Chi-squared Regularized NNLS ported from DECAES.jl lsqnonneg_chi2!
// ============================================================================

/**
 * Compute Tikhonov-regularized NNLS matching target chi2 = ||Ax(mu)-b||^2 / ||Ax(0)-b||^2.
 * Uses the Gram fast path (with normal-equation dual when Gfull is supplied, plus QR fallback)
 * and final Householder QR polish. Documented deviations vs DECAES v0.7.1: treats
 * `resSqMin <= EPS * bNormSq` as exact fit (`mu = 0`), and returns unregularized (`mu = 0`,
 * `unbracketed = true`) when `resSqTarget >= ||b||^2`.
 */
export function lsqnonnegChi2(A, m, n, b, chi2Target, { gram = null, Gfull = null, seedUnreg = null } = {}) {
  if (!Number.isFinite(chi2Target) || chi2Target <= 1) {
    throw new RangeError(`chi2Target must be finite and > 1, got ${chi2Target}`);
  }

  const unreg = seedUnreg || nnlsSolve(A, m, n, b, 0);
  const resSqMin = unreg.resNormSq;
  let bNormSq = 0;
  for (let i = 0; i < m; i += 1) {
    bNormSq += b[i] * b[i];
  }

  // Exact-fit or zero-solution guard (prevents numerical noise-free roundoff mu > 0)
  if (resSqMin <= EPS * bNormSq || unreg.nPassive === 0) {
    return {
      x: unreg.x,
      mu: 0,
      chi2: 1,
      resNormSq: resSqMin,
      unbracketed: false,
      converged: unreg.converged !== false,
    };
  }

  const resSqTarget = chi2Target * resSqMin;
  // If target >= ||b||^2, no finite positive mu can reach target (x -> 0 gives ||b||^2)
  if (resSqTarget >= bNormSq) {
    return {
      x: unreg.x,
      mu: 0,
      chi2: 1,
      resNormSq: resSqMin,
      unbracketed: true,
      converged: unreg.converged !== false,
    };
  }

  const gp = gram || new NNLSGramWorkspace(m, n);
  gp.load(A, b, Gfull);
  gp.setActive(A, unreg.activeIndices, unreg.nPassive);

  const f = (logMu) => {
    const mu = Math.exp(logMu);
    if (!Number.isFinite(mu)) {
      return Number.NaN;
    }
    const { resSq } = solveGramOrQr(gp, A, m, n, b, mu);
    return (resSq - resSqTarget) / resSqTarget;
  };

  const { a, b: bEnd, fa, fb } = bracketRootMonotonic(f, -4.0, 1.0, {
    dilate: 1.5,
    mono: 1,
    maxiters: 6,
  });

  let logMuFinal;
  let relErrFinal;
  let unbracketed = false;

  if (fa * fb < 0) {
    const rooted = brentRoot(f, a, bEnd, fa, fb, {
      xatol: 0,
      xrtol: 0,
      ftol: 1e-3 * (chi2Target - 1),
      maxiters: 100,
    });
    logMuFinal = rooted.x;
    relErrFinal = rooted.fx;
  } else {
    unbracketed = true;
    if (!Number.isFinite(fa)) {
      logMuFinal = bEnd;
      relErrFinal = fb;
    } else if (!Number.isFinite(fb)) {
      logMuFinal = a;
      relErrFinal = fa;
    } else if (Math.abs(fa) < Math.abs(fb)) {
      logMuFinal = a;
      relErrFinal = fa;
    } else {
      logMuFinal = bEnd;
      relErrFinal = fb;
    }
  }

  if (Number.isFinite(relErrFinal)) {
    const muFinal = Math.exp(logMuFinal);
    const polished = nnlsSolve(A, m, n, b, muFinal, {
      seedActive: gp.P,
      seedCount: gp.np,
    });
    return {
      x: polished.x,
      mu: muFinal,
      chi2: chi2Ratio(polished.resNormSq, resSqMin),
      resNormSq: polished.resNormSq,
      unbracketed,
      converged: polished.converged,
    };
  }

  return {
    x: unreg.x,
    mu: 0,
    chi2: 1,
    resNormSq: resSqMin,
    unbracketed: true,
    converged: unreg.converged !== false,
  };
}

// ============================================================================
// L-Curve Regularized NNLS ported faithfully from DECAES.jl lsqnonneg_lcurve!
// ============================================================================

/**
 * Analytic signed curvature kappa and tangent angular velocity omega of the log-log L-curve
 * P(t) = (log ||Ax-b||^2, log ||x||^2) at t = log(mu). Exact port of DECAES.lcurve_geometry.
 */
export function lcurveGeometry(xiSq, etaSq, q, mu) {
  const rho = mu * mu;
  const rhoEtaSq = rho * etaSq;
  const H = Math.hypot(xiSq, rhoEtaSq);
  const c = xiSq / H;
  const d = rhoEtaSq / H;
  const z = 2 * ((rho * q) / etaSq);
  const u = c - z * (c + d);
  return {
    kappa: (c * d * u) / z,
    omega: 2 * d * u,
  };
}

function menger(Pj, Pk, Pl) {
  const dxjk = Pj[0] - Pk[0];
  const dyjk = Pj[1] - Pk[1];
  const dxkl = Pk[0] - Pl[0];
  const dykl = Pk[1] - Pl[1];
  const dxlj = Pl[0] - Pj[0];
  const dylj = Pl[1] - Pj[1];
  const djk2 = dxjk * dxjk + dyjk * dyjk;
  const dkl2 = dxkl * dxkl + dykl * dykl;
  const dlj2 = dxlj * dxlj + dylj * dylj;
  const cross = dxjk * dykl - dyjk * dxkl;
  return (2 * cross) / Math.sqrt(djk2 * dkl2 * dlj2);
}

function stateCurvature(pj, pk, pl) {
  const Pj = pj.P;
  const Pk = pk.P;
  const Pl = pl.P;
  if (
    !Number.isFinite(pj.kappa) ||
    !Number.isFinite(pk.kappa) ||
    !Number.isFinite(pl.kappa) ||
    !Number.isFinite(Pj[0]) ||
    !Number.isFinite(Pj[1]) ||
    !Number.isFinite(Pk[0]) ||
    !Number.isFinite(Pk[1]) ||
    !Number.isFinite(Pl[0]) ||
    !Number.isFinite(Pl[1])
  ) {
    return Number.NEGATIVE_INFINITY;
  }
  const dxjk = Pj[0] - Pk[0];
  const dyjk = Pj[1] - Pk[1];
  const dxkl = Pk[0] - Pl[0];
  const dykl = Pk[1] - Pl[1];
  const dxlj = Pl[0] - Pj[0];
  const dylj = Pl[1] - Pj[1];
  const njk = Math.hypot(dxjk, dyjk);
  const nkl = Math.hypot(dxkl, dykl);
  const nlj = Math.hypot(dxlj, dylj);
  const scale =
    1 + Math.max(Math.hypot(Pj[0], Pj[1]), Math.hypot(Pk[0], Pk[1]), Math.hypot(Pl[0], Pl[1]));
  const cross = Math.abs(dxjk * dykl - dyjk * dxkl);
  if (Math.min(njk, nkl, nlj) <= SQRT_EPS * scale || cross <= SQRT_EPS * njk * nkl) {
    return pj.sig === pk.sig && pk.sig === pl.sig ? pk.kappa : Number.NEGATIVE_INFINITY;
  }
  return menger(Pj, Pk, Pl);
}

function goldenState(ts, ps, kappaOut) {
  return {
    t: ts,
    p: ps,
    C: [stateCurvature(ps[0], ps[1], ps[2]), stateCurvature(ps[1], ps[2], ps[3])],
    kappaOut,
  };
}

function contractLeft(state) {
  return state.C[1] < 0 || state.C[0] > state.C[1];
}

function isEqualSignature(state) {
  const { p } = state;
  return p[0].sig === p[1].sig && p[1].sig === p[2].sig && p[2].sig === p[3].sig;
}

function isAdmissible(pt, t, maxLogSlope) {
  return pt.kappa > 0 && pt.P[0] - pt.P[1] - 2 * t <= maxLogSlope;
}

function isConverged(state, xtol, Ptol) {
  const dt = Math.abs(state.t[3] - state.t[0]);
  const dP = Math.hypot(state.p[0].P[0] - state.p[3].P[0], state.p[0].P[1] - state.p[3].P[1]);
  return dt < xtol || dP < Ptol;
}

function isSaturated(pt, P0, sig0) {
  if (!Number.isFinite(pt.P[1])) {
    return true;
  }
  return (
    pt.sig === sig0 &&
    Math.max(Math.abs(pt.P[0] - P0[0]), Math.abs(pt.P[1] - P0[1])) <= SQRT_EPS
  );
}

function finiteElse(a, b) {
  return Number.isFinite(a) ? a : b;
}

function stateRank(state) {
  const r0 = Math.max(0, finiteElse(state.p[1].omega, 0), finiteElse(state.p[2].omega, 0));
  const r1 = Math.max(
    finiteElse(state.C[0], -Number.MAX_VALUE),
    finiteElse(state.C[1], -Number.MAX_VALUE),
  );
  const r2 = state.t[0] - state.t[3];
  return [r0, r1, r2];
}

function rankGreater(a, b) {
  if (a[0] !== b[0]) return a[0] > b[0];
  if (a[1] !== b[1]) return a[1] > b[1];
  return a[2] > b[2];
}

function bestCorner(state, maxLogSlope) {
  const { t, p, kappaOut } = state;
  const ks = [kappaOut[0], p[0].kappa, p[1].kappa, p[2].kappa, p[3].kappa, kappaOut[1]];
  let bestT = Number.NaN;
  let bestK = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < 4; i += 1) {
    const ki = ks[i + 1];
    if (ki > bestK && ki > ks[i] && ki > ks[i + 2] && isAdmissible(p[i], t[i], maxLogSlope)) {
      bestT = t[i];
      bestK = ki;
    }
  }
  return bestT;
}

function tangentAngle(pt, t) {
  return -Math.atan(Math.exp(pt.P[0] - pt.P[1] - 2 * t));
}

function moveLeft(evalPoint, state) {
  const { t, p, kappaOut } = state;
  const tNew = (PHI * t[0] + t[2]) / (PHI + 1);
  return goldenState([t[0], tNew, t[1], t[2]], [p[0], evalPoint(tNew), p[1], p[2]], [
    kappaOut[0],
    p[3].kappa,
  ]);
}

function moveRight(evalPoint, state) {
  const { t, p, kappaOut } = state;
  const tNew = (PHI * t[3] + t[1]) / (PHI + 1);
  return goldenState([t[1], t[2], tNew, t[3]], [p[1], p[2], evalPoint(tNew), p[3]], [
    p[0].kappa,
    kappaOut[1],
  ]);
}

function expandLeft(evalPoint, state) {
  const { t, p, kappaOut } = state;
  const tNew = t[0] - (t[3] - t[0]) * INV_PHI;
  return goldenState([tNew, t[0], t[1], t[3]], [evalPoint(tNew), p[0], p[1], p[3]], [
    Number.POSITIVE_INFINITY,
    kappaOut[1],
  ]);
}

function expandRight(evalPoint, state) {
  const { t, p, kappaOut } = state;
  const tNew = t[3] + (t[3] - t[0]) * INV_PHI;
  return goldenState([t[0], t[2], t[3], tNew], [p[0], p[2], p[3], evalPoint(tNew)], [
    kappaOut[0],
    Number.POSITIVE_INFINITY,
  ]);
}

function expandToReversal(evalPoint, initState, left, P0, sig0, budget, L, U) {
  let state = initState;
  let best = state;
  let bestR = stateRank(best);
  let prev = contractLeft(state);

  for (let k = 1; k <= budget; k += 1) {
    const tNext = left
      ? state.t[0] - (state.t[3] - state.t[0]) * INV_PHI
      : state.t[3] + (state.t[3] - state.t[0]) * INV_PHI;
    if (!(L < tNext && tNext < U)) {
      return { found: false, candidate: state, nextState: state, chainBest: best, spent: k - 1 };
    }
    const expanded = left ? expandLeft(evalPoint, state) : expandRight(evalPoint, state);
    if (isSaturated(left ? expanded.p[0] : expanded.p[3], P0, sig0)) {
      return { found: false, candidate: state, nextState: state, chainBest: best, spent: k };
    }
    if (contractLeft(expanded) !== prev) {
      const kappaOut = left
        ? [expanded.p[0].kappa, state.kappaOut[1]]
        : [state.kappaOut[0], expanded.p[3].kappa];
      const candidate = { t: state.t, p: state.p, C: state.C, kappaOut };
      return { found: true, candidate, nextState: expanded, chainBest: best, spent: k };
    }
    const rExp = stateRank(expanded);
    if (rankGreater(rExp, bestR)) {
      best = expanded;
      bestR = rExp;
    }
    prev = contractLeft(expanded);
    state = expanded;
  }

  return { found: false, candidate: state, nextState: state, chainBest: best, spent: budget };
}

function lcurveLocalize(evalPoint, stateStack, initState, { xtol, Ptol, maxLogSlope }) {
  let state = initState;
  while (true) {
    const { t, p } = state;
    const ki = Math.max(p[1].kappa, p[2].kappa);
    if (isEqualSignature(state) && ki > Math.max(p[0].kappa, p[3].kappa)) {
      const res = brentMinimize((s) => -evalPoint(s).kappa, t[0], t[3], {
        xatol: xtol / 4,
        xrtol: 0,
        maxiters: 40,
      });
      if (
        res.hi - res.lo <= xtol &&
        res.lo < res.x &&
        res.x < res.hi &&
        evalPoint(res.x).kappa > Math.max(evalPoint(res.lo).kappa, evalPoint(res.hi).kappa) &&
        evalPoint(res.x).kappa >= ki &&
        isAdmissible(evalPoint(res.x), res.x, maxLogSlope)
      ) {
        return res.x;
      }
    }
    if (isConverged(state, xtol, Ptol)) {
      return bestCorner(state, maxLogSlope);
    }
    stateStack.push(state);
    state = contractLeft(state) ? moveLeft(evalPoint, state) : moveRight(evalPoint, state);
  }
}

function lcurveCertify(evalPoint, initState, { xtol, Ptol, maxLogSlope, maxBacktrack }) {
  const stack = [];
  let state = initState;
  for (let b = 0; b <= maxBacktrack; b += 1) {
    const t = lcurveLocalize(evalPoint, stack, state, { xtol, Ptol, maxLogSlope });
    if (!Number.isNaN(t)) {
      return t;
    }
    if (stack.length === 0) {
      break;
    }
    // Pop oldest (largest discarded sibling bracket), matching DECAES popfirst!
    const parent = stack.shift();
    state = contractLeft(parent) ? moveRight(evalPoint, parent) : moveLeft(evalPoint, parent);
  }
  return Number.NaN;
}

function certifySpan(evalPoint, a, c, delta, L, U, opts) {
  if (!(c - a > 0)) {
    return Number.NaN;
  }
  const ts = [a, a + (c - a) * INV_PHI2, a + (c - a) * INV_PHI, c];
  const kappaOut = [
    a - delta >= L ? evalPoint(a - delta).kappa : Number.POSITIVE_INFINITY,
    c + delta <= U ? evalPoint(c + delta).kappa : Number.POSITIVE_INFINITY,
  ];
  const state = goldenState(
    ts,
    [evalPoint(ts[0]), evalPoint(ts[1]), evalPoint(ts[2]), evalPoint(ts[3])],
    kappaOut,
  );
  return lcurveCertify(evalPoint, state, opts);
}

function pairLess(a, b) {
  if (a[0] !== b[0]) return a[0] < b[0];
  return a[1] < b[1];
}

function pairGreater(a, b) {
  if (a[0] !== b[0]) return a[0] > b[0];
  return a[1] > b[1];
}

function lcurveSweep(evalPoint, L, U, opts) {
  const { nsweep, maxCandidates, maxLogSlope } = opts;
  if (nsweep < 3) {
    return Number.NaN;
  }
  const delta = (U - L) / (nsweep - 1);

  // Pass 1: intervals of largest positive net tangent rotation
  let prev = [Number.POSITIVE_INFINITY, 0];
  for (let c = 0; c < maxCandidates; c += 1) {
    let best = [0, 0];
    for (let i = 1; i <= nsweep - 1; i += 1) {
      const xi = L + (i - 1) * delta;
      const rot = tangentAngle(evalPoint(xi + delta), xi + delta) - tangentAngle(evalPoint(xi), xi);
      const cand = [rot, -i];
      if (pairLess(cand, prev) && pairGreater(cand, best)) {
        best = cand;
      }
    }
    if (best[1] === 0) {
      break;
    }
    prev = best;
    const a = L + (-best[1] - 1) * delta;
    let y = certifySpan(evalPoint, a, a + delta, delta, L, U, opts);
    if (!Number.isNaN(y)) return y;
    y = certifySpan(evalPoint, Math.max(a - delta, L), Math.min(a + 2 * delta, U), delta, L, U, opts);
    if (!Number.isNaN(y)) return y;
  }

  // Pass 2: sampled discrete maxima of analytic curvature kappa
  prev = [Number.POSITIVE_INFINITY, 0];
  for (let c = 0; c < maxCandidates; c += 1) {
    let best = [Number.NEGATIVE_INFINITY, 0];
    for (let i = 2; i <= nsweep - 1; i += 1) {
      const xi = L + (i - 1) * delta;
      const p = evalPoint(xi);
      if (
        !(
          p.kappa >= evalPoint(xi - delta).kappa &&
          p.kappa > evalPoint(xi + delta).kappa &&
          isAdmissible(p, xi, maxLogSlope)
        )
      ) {
        continue;
      }
      const cand = [p.kappa, -i];
      if (pairLess(cand, prev) && pairGreater(cand, best)) {
        best = cand;
      }
    }
    if (best[1] === 0) {
      break;
    }
    prev = best;
    const tj = L + (-best[1] - 1) * delta;
    const y = certifySpan(evalPoint, tj - delta, tj + delta, delta, L, U, opts);
    if (!Number.isNaN(y)) return y;
  }

  return Number.NaN;
}

/**
 * Compute Tikhonov-regularized NNLS using DECAES v0.7.1 L-curve corner certification
 * (Cultrera & Callegaro 2020 + analytic curvature, slope guard tau = 10, backtracking,
 * and sweep fallback). Returns mu = 0 (unregularized) when no admissible corner exists.
 */
export function lsqnonnegLcurve(
  A,
  m,
  n,
  b,
  {
    maxSlope = LCURVE_SLOPE_MAX_DEFAULT,
    initWidth = 1.0,
    xtol = 1e-4,
    Ptol = 1e-4,
    maxExpand = 64,
    maxBacktrack = 4,
    nsweep = 32,
    maxCandidates = 8,
    gram = null,
    Gfull = null,
    seedUnreg = null,
  } = {},
) {
  const unreg = seedUnreg || nnlsSolve(A, m, n, b, 0);
  const xiSq0 = unreg.resNormSq;
  const etaSq0 = unreg.seminormSq;
  let bNormSq = 0;
  for (let i = 0; i < m; i += 1) {
    bNormSq += b[i] * b[i];
  }

  if (xiSq0 <= EPS * bNormSq || etaSq0 <= 0) {
    return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0, converged: unreg.converged !== false };
  }

  const gp = gram || new NNLSGramWorkspace(m, n);
  gp.load(A, b, Gfull);
  gp.setActive(A, unreg.activeIndices, unreg.nPassive);
  const sig0 = gp.activeSignature();

  const P0 = [Math.log(xiSq0), Math.log(etaSq0)];
  const t0 = 0.5 * (P0[0] - P0[1]);

  let lowerBound = Number.NEGATIVE_INFINITY;
  let upperBound = Number.POSITIVE_INFINITY;
  if (Number.isFinite(maxSlope)) {
    if ((maxSlope + 4) * xiSq0 > maxSlope * bNormSq) {
      return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0 };
    }
    let cPosSq = 0;
    for (let j = 0; j < n; j += 1) {
      const cj = gp.c[j] > 0 ? gp.c[j] : 0;
      cPosSq += cj * cj;
    }
    let logC;
    if (Number.isFinite(cPosSq) && cPosSq > 0) {
      logC = Math.log(cPosSq);
    } else if (gp.cScale > 0) {
      const invCmax = 1 / gp.cScale;
      let scaledSq = 0;
      for (let j = 0; j < n; j += 1) {
        const cj = gp.c[j] > 0 ? gp.c[j] * invCmax : 0;
        scaledSq += cj * cj;
      }
      logC = 2 * Math.log(gp.cScale) + Math.log(scaledSq);
    } else {
      return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0 };
    }
    lowerBound = t0 - 0.5 * Math.log(maxSlope);
    upperBound = 0.5 * (logC + Math.log(Math.min(maxSlope / xiSq0, (maxSlope + 2) / bNormSq)));
  }

  const L = Math.max(LOG_MIN_NORMAL_HALF, lowerBound);
  const U = Math.min(LOG_MAX_FINITE_HALF, upperBound);
  if (!(L < U)) {
    return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0 };
  }

  // Point cache matching DECAES GrowableCache with 10*eps approximate key lookup
  const cacheT = [];
  const cacheP = [];
  const evalPoint = (t) => {
    for (let i = 0; i < cacheT.length; i += 1) {
      const ti = cacheT[i];
      if (Math.abs(t - ti) <= 10 * EPS * Math.max(1, Math.abs(t), Math.abs(ti))) {
        return cacheP[i];
      }
    }
    const mu = Math.exp(t);
    const solved = solveGramOrQr(gp, A, m, n, b, mu);
    const { kappa, omega } = lcurveGeometry(solved.resSq, solved.seminormSq, solved.invQuadForm, mu);
    const pt = {
      P: [Math.log(solved.resSq), Math.log(solved.seminormSq)],
      kappa,
      omega,
      sig: solved.sig,
    };
    cacheT.push(t);
    cacheP.push(pt);
    return pt;
  };

  const maxLogSlope = Math.log(maxSlope);
  const searchOpts = { xtol, Ptol, maxLogSlope, maxBacktrack, nsweep, maxCandidates };

  // Initial golden bracket around seed t0
  const span = U - L;
  const delta = Math.min(initWidth, span * (1 - 2 * EPS));
  const ts = Math.min(Math.max(t0, L + delta * INV_PHI2), U - delta * INV_PHI);
  const tVec = [ts - delta * INV_PHI2, ts, ts + delta * INV_PHI3, ts + delta * INV_PHI];
  const init = goldenState(
    tVec,
    [evalPoint(tVec[0]), evalPoint(tVec[1]), evalPoint(tVec[2]), evalPoint(tVec[3])],
    [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  );

  let best = init;
  let bestR = stateRank(best);
  const firstDir = contractLeft(init);
  let logMuFinal = Number.NaN;

  for (const left of [firstDir, !firstDir]) {
    let state = init;
    let budget = maxExpand;
    while (budget > 0) {
      const exp = expandToReversal(evalPoint, state, left, P0, sig0, budget, L, U);
      budget -= exp.spent;
      const rChain = stateRank(exp.chainBest);
      if (rankGreater(rChain, bestR)) {
        best = exp.chainBest;
        bestR = rChain;
      }
      if (!exp.found) {
        break;
      }
      const certified = lcurveCertify(evalPoint, exp.candidate, searchOpts);
      if (!Number.isNaN(certified)) {
        logMuFinal = certified;
        break;
      }
      state = exp.nextState;
    }
    if (!Number.isNaN(logMuFinal)) {
      break;
    }
  }

  if (Number.isNaN(logMuFinal)) {
    logMuFinal = lcurveCertify(evalPoint, best, searchOpts);
  }
  if (Number.isNaN(logMuFinal)) {
    logMuFinal = lcurveSweep(evalPoint, L, U, searchOpts);
  }

  if (Number.isNaN(logMuFinal)) {
    return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0, converged: unreg.converged !== false };
  }

  const muFinal = Math.exp(logMuFinal);
  const polished = nnlsSolve(A, m, n, b, muFinal, {
    seedActive: gp.P,
    seedCount: gp.np,
  });
  return {
    x: polished.x,
    mu: muFinal,
    chi2: chi2Ratio(polished.resNormSq, xiSq0),
    resNormSq: polished.resNormSq,
    converged: polished.converged,
  };
}
