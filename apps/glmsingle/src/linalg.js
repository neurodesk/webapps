// Linear algebra primitives for GLMsingle (Float64 precision):
// symmetric eigendecomposition (Householder + implicit QL), thin SVD, OLS, projection matrices,
// Gram-Schmidt polynomial basis, and vectorized multi-fraction fractional ridge regression.

const BIG_BIAS = 10e3;
const SMALL_BIAS = 10e-3;
const BIAS_STEP = 0.2;

/**
 * Symmetric eigendecomposition of an n x n symmetric matrix A (row-major Float64Array).
 * Returns eigenvalues sorted in DESCENDING order and corresponding orthonormal eigenvectors
 * as V (n x n row-major, column j is eigenvector j: V[i * n + j]).
 */
export function symmetricEigen(A, n) {
  const z = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      z[i * n + j] = 0.5 * (A[i * n + j] + A[j * n + i]);
    }
  }
  const d = new Float64Array(n);
  const e = new Float64Array(n);

  // Householder reduction to tridiagonal form (TRED2, EISPACK / Numerical Recipes).
  for (let i = n - 1; i > 0; i--) {
    const l = i - 1;
    let h = 0;
    let scale = 0;
    if (l > 0) {
      for (let k = 0; k <= l; k++) {
        scale += Math.abs(z[i * n + k]);
      }
      if (scale === 0) {
        e[i] = z[i * n + l];
      } else {
        for (let k = 0; k <= l; k++) {
          z[i * n + k] /= scale;
          h += z[i * n + k] * z[i * n + k];
        }
        const f = z[i * n + l];
        const g = f >= 0 ? -Math.sqrt(h) : Math.sqrt(h);
        e[i] = scale * g;
        h -= f * g;
        z[i * n + l] = f - g;
        let ff = 0;
        for (let j = 0; j <= l; j++) {
          z[j * n + i] = z[i * n + j] / h;
          let gg = 0;
          for (let k = 0; k <= j; k++) gg += z[j * n + k] * z[i * n + k];
          for (let k = j + 1; k <= l; k++) gg += z[k * n + j] * z[i * n + k];
          e[j] = gg / h;
          ff += e[j] * z[i * n + j];
        }
        const hh = ff / (h + h);
        for (let j = 0; j <= l; j++) {
          const fj = z[i * n + j];
          const gj = e[j] - hh * fj;
          e[j] = gj;
          for (let k = 0; k <= j; k++) {
            z[j * n + k] -= fj * e[k] + gj * z[i * n + k];
          }
        }
      }
    } else {
      e[i] = z[i * n + l];
    }
    d[i] = h;
  }
  d[0] = 0;
  e[0] = 0;

  // Accumulate transformation matrix.
  for (let i = 0; i < n; i++) {
    const l = i;
    if (d[i] !== 0) {
      for (let j = 0; j < l; j++) {
        let g = 0;
        for (let k = 0; k < l; k++) g += z[i * n + k] * z[k * n + j];
        for (let k = 0; k < l; k++) z[k * n + j] -= g * z[k * n + i];
      }
    }
    d[i] = z[i * n + i];
    z[i * n + i] = 1;
    for (let j = 0; j < l; j++) {
      z[i * n + j] = 0;
      z[j * n + i] = 0;
    }
  }

  // Implicit QL algorithm with shifts (TQL2).
  for (let i = 1; i < n; i++) e[i - 1] = e[i];
  e[n - 1] = 0;

  for (let l = 0; l < n; l++) {
    let iter = 0;
    let m;
    do {
      for (m = l; m < n - 1; m++) {
        const dd = Math.abs(d[m]) + Math.abs(d[m + 1]);
        if (Math.abs(e[m]) <= 1e-15 * dd) break;
      }
      if (m !== l) {
        if (++iter > 60) break;
        let g = (d[l + 1] - d[l]) / (2 * e[l]);
        let r = Math.hypot(g, 1);
        g = d[m] - d[l] + e[l] / (g + (g >= 0 ? Math.abs(r) : -Math.abs(r)));
        let s = 1;
        let c = 1;
        let p = 0;
        let i;
        for (i = m - 1; i >= l; i--) {
          const f = s * e[i];
          const b = c * e[i];
          r = Math.hypot(f, g);
          e[i + 1] = r;
          if (r === 0) {
            d[i + 1] -= p;
            e[m] = 0;
            break;
          }
          s = f / r;
          c = g / r;
          g = d[i + 1] - p;
          r = (d[i] - g) * s + 2 * c * b;
          p = s * r;
          d[i + 1] = g + p;
          g = c * r - b;
          for (let k = 0; k < n; k++) {
            const zki1 = z[k * n + (i + 1)];
            const zki = z[k * n + i];
            z[k * n + (i + 1)] = s * zki + c * zki1;
            z[k * n + i] = c * zki - s * zki1;
          }
        }
        if (r === 0 && i >= l) continue;
        d[l] -= p;
        e[l] = g;
        e[m] = 0;
      }
    } while (m !== l);
  }

  // Sort eigenvalues descending and reorder eigenvector columns.
  const order = Array.from({ length: n }, (_, idx) => idx).sort((a, b) => d[b] - d[a]);
  const values = new Float64Array(n);
  const vectors = new Float64Array(n * n);
  for (let j = 0; j < n; j++) {
    const src = order[j];
    values[j] = d[src];
    for (let i = 0; i < n; i++) {
      vectors[i * n + j] = z[i * n + src];
    }
  }
  return { values, vectors };
}

/**
 * Solve A x = B where A is n x n symmetric/general (copied internally) and B is n x nrhs.
 * Uses Gaussian elimination with partial pivoting. Returns null if singular.
 */
export function solveLinearSystem(A, B, n, nrhs) {
  const M = new Float64Array(A);
  const X = new Float64Array(B);

  for (let col = 0; col < n; col++) {
    let pivot = col;
    let best = Math.abs(M[col * n + col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r * n + col]);
      if (v > best) {
        best = v;
        pivot = r;
      }
    }
    if (!(best > 1e-15)) return null;
    if (pivot !== col) {
      for (let j = col; j < n; j++) {
        const tmp = M[col * n + j];
        M[col * n + j] = M[pivot * n + j];
        M[pivot * n + j] = tmp;
      }
      for (let j = 0; j < nrhs; j++) {
        const tmp = X[col * nrhs + j];
        X[col * nrhs + j] = X[pivot * nrhs + j];
        X[pivot * nrhs + j] = tmp;
      }
    }
    const diag = M[col * n + col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r * n + col] / diag;
      if (factor === 0) continue;
      M[r * n + col] = 0;
      for (let j = col + 1; j < n; j++) {
        M[r * n + j] -= factor * M[col * n + j];
      }
      for (let j = 0; j < nrhs; j++) {
        X[r * nrhs + j] -= factor * X[col * nrhs + j];
      }
    }
  }

  // Back-substitution
  for (let r = n - 1; r >= 0; r--) {
    const diag = M[r * n + r];
    for (let j = 0; j < nrhs; j++) {
      let sum = X[r * nrhs + j];
      for (let c = r + 1; c < n; c++) {
        sum -= M[r * n + c] * X[c * nrhs + j];
      }
      X[r * nrhs + j] = sum / diag;
    }
  }
  return X;
}

/**
 * Pseudoinverse via symmetric eigendecomposition of symmetric matrix G (k x k).
 */
function symmetricPinv(G, k, rcond = 1e-15) {
  const { values, vectors } = symmetricEigen(G, k);
  const maxVal = values.length > 0 ? Math.max(0, values[0]) : 0;
  const cutoff = maxVal * rcond;
  const out = new Float64Array(k * k);
  for (let c = 0; c < k; c++) {
    const lam = values[c];
    if (!(lam > cutoff)) continue;
    const inv = 1 / lam;
    for (let i = 0; i < k; i++) {
      const vi = vectors[i * k + c] * inv;
      for (let j = 0; j < k; j++) {
        out[i * k + j] += vi * vectors[j * k + c];
      }
    }
  }
  return out;
}

/**
 * OLS matrix matching glmsingle/ols/olsmatrix.py (mode=0):
 * unit-normalizes non-zero columns, computes pinv(Xn^T Xn) Xn^T, rescales by 1/norm.
 * X is m x n (row-major). Returns F of shape n x m (row-major).
 */
export function olsMatrix(X, m, n) {
  const goodCols = [];
  const norms = [];
  for (let j = 0; j < n; j++) {
    let s2 = 0;
    for (let i = 0; i < m; i++) {
      const v = X[i * n + j];
      s2 += v * v;
    }
    if (s2 > 0) {
      goodCols.push(j);
      norms.push(Math.sqrt(s2));
    }
  }
  const F = new Float64Array(n * m);
  const g = goodCols.length;
  if (g === 0) return F;

  const Xn = new Float64Array(m * g);
  for (let c = 0; c < g; c++) {
    const col = goodCols[c];
    const invLen = 1 / norms[c];
    for (let i = 0; i < m; i++) {
      Xn[i * g + c] = X[i * n + col] * invLen;
    }
  }

  const G = new Float64Array(g * g);
  for (let a = 0; a < g; a++) {
    for (let b = a; b < g; b++) {
      let s = 0;
      for (let i = 0; i < m; i++) s += Xn[i * g + a] * Xn[i * g + b];
      G[a * g + b] = s;
      G[b * g + a] = s;
    }
  }

  const Gpinv = symmetricPinv(G, g, 1e-12);
  for (let a = 0; a < g; a++) {
    const col = goodCols[a];
    const invLen = 1 / norms[a];
    for (let i = 0; i < m; i++) {
      let s = 0;
      for (let b = 0; b < g; b++) {
        s += Gpinv[a * g + b] * Xn[i * g + b];
      }
      F[col * m + i] = s * invLen;
    }
  }
  return F;
}

/**
 * OLS matrix matching glmsingle/ols/olsmatrix2.py:
 * skips all-zero columns, solves (X^T X + lambda I) F = X^T (falling back to pinv if singular).
 * X is m x n (row-major). Returns F of shape n x m (row-major).
 */
export function olsMatrix2(X, m, n, lambda = 0) {
  const goodCols = [];
  for (let j = 0; j < n; j++) {
    let anyNonZero = false;
    for (let i = 0; i < m; i++) {
      if (X[i * n + j] !== 0) {
        anyNonZero = true;
        break;
      }
    }
    if (anyNonZero) goodCols.push(j);
  }
  const F = new Float64Array(n * m);
  const g = goodCols.length;
  if (g === 0) return F;

  const G = new Float64Array(g * g);
  const Xt = new Float64Array(g * m);
  for (let a = 0; a < g; a++) {
    const ca = goodCols[a];
    for (let i = 0; i < m; i++) Xt[a * m + i] = X[i * n + ca];
    for (let b = a; b < g; b++) {
      const cb = goodCols[b];
      let s = 0;
      for (let i = 0; i < m; i++) s += X[i * n + ca] * X[i * n + cb];
      G[a * g + b] = s;
      G[b * g + a] = s;
    }
    G[a * g + a] += lambda;
  }

  let solved = solveLinearSystem(G, Xt, g, m);
  if (!solved) {
    // Singular fallback via pseudoinverse
    const Gpinv = symmetricPinv(G, g, 1e-12);
    solved = new Float64Array(g * m);
    for (let a = 0; a < g; a++) {
      for (let i = 0; i < m; i++) {
        let s = 0;
        for (let b = 0; b < g; b++) s += Gpinv[a * g + b] * Xt[b * m + i];
        solved[a * m + i] = s;
      }
    }
  }

  for (let a = 0; a < g; a++) {
    const col = goodCols[a];
    F.set(solved.subarray(a * m, (a + 1) * m), col * m);
  }
  return F;
}

/**
 * Projection matrix I - X @ olsMatrix(X) matching glmsingle/ols/make_poly_matrix.py.
 * X is m x n (row-major). Returns P of shape m x m (row-major).
 */
export function makeProjectionMatrix(X, m, n) {
  const F = olsMatrix(X, m, n); // n x m
  const P = new Float64Array(m * m);
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < m; j++) {
      let s = 0;
      for (let k = 0; k < n; k++) s += X[i * n + k] * F[k * m + j];
      P[i * m + j] = (i === j ? 1 : 0) - s;
    }
  }
  return P;
}

/**
 * Orthonormal polynomial nuisance basis matching glmsingle/ols/make_poly_matrix.py.
 * Returns flat row-major Float64Array of shape n x (maxdeg + 1).
 */
export function makePolynomialMatrix(n, maxdeg) {
  const deg = Math.max(0, Math.floor(maxdeg));
  const ncols = deg + 1;
  const polys = new Float64Array(n * ncols);
  const tp = new Float64Array(n);
  if (n === 1) {
    tp[0] = -1;
  } else {
    for (let i = 0; i < n; i++) tp[i] = -1 + (2 * i) / (n - 1);
  }

  for (let d = 0; d <= deg; d++) {
    const vec = new Float64Array(n);
    for (let i = 0; i < n; i++) vec[i] = Math.pow(tp[i], d);

    if (d > 0) {
      // Project out already-orthonormalized polynomials[:, :d]
      const prev = new Float64Array(n * d);
      for (let i = 0; i < n; i++) {
        for (let k = 0; k < d; k++) prev[i * d + k] = polys[i * ncols + k];
      }
      const proj = makeProjectionMatrix(prev, n, d);
      const next = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let j = 0; j < n; j++) s += proj[i * n + j] * vec[j];
        next[i] = s;
      }
      vec.set(next);
    }

    let norm2 = 0;
    for (let i = 0; i < n; i++) norm2 += vec[i] * vec[i];
    const invNorm = norm2 > 0 ? 1 / Math.sqrt(norm2) : 0;
    for (let i = 0; i < n; i++) polys[i * ncols + d] = vec[i] * invNorm;
  }
  return { data: polys, rows: n, cols: ncols };
}

/**
 * Vectorized fractional ridge regression matching nrdg/fracridge (fracridge.py).
 * Computes SVD of X (m x p) ONCE and evaluates ALL fractions in `fracs` (sorted ascending or
 * arbitrary order; output follows `fracs` order) for ALL `nVoxels` targets in Y (m x nVoxels,
 * row-major Float32Array or Float64Array).
 *
 * Returns `betasByFrac`: array of length `fracs.length`, each a Float32Array of shape
 * `nVoxels x p` (voxel-major: betasByFrac[f][v * p + j] = beta for voxel v, trial j).
 */
export function fracridgeMulti(X, m, p, Y, nVoxels, fracs, tol = 1e-10) {
  const nFracs = fracs.length;
  const betasByFrac = Array.from({ length: nFracs }, () => new Float32Array(nVoxels * p));
  if (nVoxels === 0 || p === 0 || m === 0) return betasByFrac;

  let selt; // singular values length k = min(m, p)
  let V; // p x k row-major (column j is right singular vector j)
  let olsCoef; // k x nVoxels row-major Float64Array
  let k;

  if (m >= p) {
    k = p;
    const XtX = new Float64Array(p * p);
    for (let a = 0; a < p; a++) {
      for (let b = a; b < p; b++) {
        let s = 0;
        for (let i = 0; i < m; i++) s += X[i * p + a] * X[i * p + b];
        XtX[a * p + b] = s;
        XtX[b * p + a] = s;
      }
    }
    const eig = symmetricEigen(XtX, p);
    selt = new Float64Array(p);
    for (let j = 0; j < p; j++) selt[j] = eig.values[j] > 0 ? Math.sqrt(eig.values[j]) : 0;
    V = eig.vectors; // p x p, columns are v_j

    // Compute W = diag(1/selt^2) @ V^T @ X^T (shape p x m) so ols_coef = W @ Y for valid singular values.
    const W = new Float64Array(p * m);
    for (let j = 0; j < p; j++) {
      if (selt[j] < tol) continue;
      const invS2 = 1 / (selt[j] * selt[j]);
      for (let i = 0; i < m; i++) {
        let s = 0;
        for (let c = 0; c < p; c++) s += V[c * p + j] * X[i * p + c];
        W[j * m + i] = s * invS2;
      }
    }
    olsCoef = new Float64Array(p * nVoxels);
    for (let j = 0; j < p; j++) {
      if (selt[j] < tol) continue;
      const wOff = j * m;
      const oOff = j * nVoxels;
      for (let i = 0; i < m; i++) {
        const wij = W[wOff + i];
        if (wij === 0) continue;
        const yOff = i * nVoxels;
        for (let v = 0; v < nVoxels; v++) {
          olsCoef[oOff + v] += wij * Y[yOff + v];
        }
      }
    }
  } else {
    // Underdetermined case: m < p, compute eigendecomposition of X @ X^T (m x m)
    k = m;
    const XXt = new Float64Array(m * m);
    for (let a = 0; a < m; a++) {
      for (let b = a; b < m; b++) {
        let s = 0;
        for (let c = 0; c < p; c++) s += X[a * p + c] * X[b * p + c];
        XXt[a * m + b] = s;
        XXt[b * m + a] = s;
      }
    }
    const eig = symmetricEigen(XXt, m);
    selt = new Float64Array(m);
    for (let j = 0; j < m; j++) selt[j] = eig.values[j] > 0 ? Math.sqrt(eig.values[j]) : 0;
    const U = eig.vectors; // m x m
    V = new Float64Array(p * m); // p x m
    for (let j = 0; j < m; j++) {
      if (selt[j] < tol) continue;
      const invS = 1 / selt[j];
      for (let c = 0; c < p; c++) {
        let s = 0;
        for (let i = 0; i < m; i++) s += X[i * p + c] * U[i * m + j];
        V[c * m + j] = s * invS;
      }
    }
    olsCoef = new Float64Array(m * nVoxels);
    for (let j = 0; j < m; j++) {
      if (selt[j] < tol) continue;
      const invS = 1 / selt[j];
      const oOff = j * nVoxels;
      for (let i = 0; i < m; i++) {
        const uij = U[i * m + j] * invS;
        const yOff = i * nVoxels;
        for (let v = 0; v < nVoxels; v++) {
          olsCoef[oOff + v] += uij * Y[yOff + v];
        }
      }
    }
  }

  // Construct alpha grid exactly as in fracridge.py
  const sMax = selt[0];
  let sMinPos = selt[k - 1];
  if (!(sMinPos > 0)) {
    for (let j = k - 1; j >= 0; j--) {
      if (selt[j] > 0) {
        sMinPos = selt[j];
        break;
      }
    }
  }
  if (!(sMax > tol) || !(sMinPos > 0)) {
    return betasByFrac;
  }

  const val1 = BIG_BIAS * sMax * sMax;
  const val2 = SMALL_BIAS * sMinPos * sMinPos;
  const logStart = Math.floor(Math.log10(val2));
  const logStop = Math.ceil(Math.log10(val1));
  const alphaList = [0];
  for (let e = logStart; e < logStop - 1e-12; e += BIAS_STEP) {
    alphaList.push(Math.pow(10, e));
  }
  const nAlpha = alphaList.length;
  const alphaGrid = new Float64Array(alphaList);
  const logAlphaRev = new Float64Array(nAlpha);
  for (let a = 0; a < nAlpha; a++) {
    logAlphaRev[a] = Math.log(1 + alphaGrid[nAlpha - 1 - a]);
  }

  const seltsq = new Float64Array(k);
  for (let j = 0; j < k; j++) seltsq[j] = selt[j] * selt[j];

  // sclgSq[a * k + j] = (selt[j]^2 / (selt[j]^2 + alphaGrid[a]))^2
  const sclgSq = new Float64Array(nAlpha * k);
  for (let a = 0; a < nAlpha; a++) {
    const al = alphaGrid[a];
    const row = a * k;
    for (let j = 0; j < k; j++) {
      const s2 = seltsq[j];
      const sc = s2 > 0 ? s2 / (s2 + al) : 0;
      sclgSq[row + j] = sc * sc;
    }
  }

  const coefSq = new Float64Array(k);
  const newlenRev = new Float64Array(nAlpha);
  const rotCoef = new Float64Array(k);

  for (let v = 0; v < nVoxels; v++) {
    let baseLenSq = 0;
    for (let j = 0; j < k; j++) {
      const c = olsCoef[j * nVoxels + v];
      const c2 = c * c;
      coefSq[j] = c2;
      baseLenSq += c2;
    }
    if (!(baseLenSq > 0)) continue;
    const invBaseLen = 1 / Math.sqrt(baseLenSq);

    // Compute normalized lengths in ascending order (reversed alphaGrid: largest alpha -> smallest)
    for (let a = 0; a < nAlpha; a++) {
      const row = (nAlpha - 1 - a) * k;
      let sum = 0;
      for (let j = 0; j < k; j++) sum += sclgSq[row + j] * coefSq[j];
      newlenRev[a] = Math.sqrt(sum) * invBaseLen;
    }

    for (let f = 0; f < nFracs; f++) {
      const targetFrac = fracs[f];
      let targetAlpha;
      if (targetFrac >= 1) {
        targetAlpha = 0;
      } else {
        const logInterp = linearInterp(targetFrac, newlenRev, logAlphaRev);
        targetAlpha = Math.max(0, Math.exp(logInterp) - 1);
      }
      for (let j = 0; j < k; j++) {
        const s2 = seltsq[j];
        const sc = s2 > 0 ? s2 / (s2 + targetAlpha) : 0;
        rotCoef[j] = sc * olsCoef[j * nVoxels + v];
      }
      const out = betasByFrac[f];
      const outOff = v * p;
      for (let c = 0; c < p; c++) {
        const vOff = c * k;
        let s = 0;
        for (let j = 0; j < k; j++) s += V[vOff + j] * rotCoef[j];
        out[outOff + c] = s;
      }
    }
  }

  return betasByFrac;
}

/**
 * 1D piecewise linear interpolation matching numpy.interp(x, xp, fp) for non-decreasing xp.
 */
function linearInterp(x, xp, fp) {
  const n = xp.length;
  if (x <= xp[0]) return fp[0];
  if (x >= xp[n - 1]) return fp[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xp[mid] <= x) lo = mid;
    else hi = mid;
  }
  const denom = xp[hi] - xp[lo];
  if (denom <= 0) return fp[lo];
  const t = (x - xp[lo]) / denom;
  return fp[lo] + t * (fp[hi] - fp[lo]);
}
