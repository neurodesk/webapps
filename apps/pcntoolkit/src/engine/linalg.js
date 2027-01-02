/**
 * Dense linear algebra routines for Bayesian Linear Regression (BLR).
 * Uses row-major Float64Array storage and Cholesky solves (no explicit matrix inversion).
 */

/**
 * Compute lower-triangular Cholesky factor L of symmetric positive-definite A (n x n).
 * Returns null if A is not positive definite or contains non-finite entries.
 * @param {Float64Array} A - n x n row-major symmetric matrix
 * @param {number} n
 * @returns {Float64Array | null}
 */
export function cholesky(A, n) {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const iOff = i * n;
    for (let j = 0; j <= i; j++) {
      const jOff = j * n;
      let sum = A[iOff + j];
      if (!Number.isFinite(sum)) return null;
      for (let k = 0; k < j; k++) {
        sum -= L[iOff + k] * L[jOff + k];
      }
      if (i === j) {
        if (sum <= 0 || !Number.isFinite(sum)) return null;
        L[iOff + j] = Math.sqrt(sum);
      } else {
        L[iOff + j] = sum / L[jOff + j];
      }
    }
  }
  return L;
}

/**
 * Compute log(det(A)) = 2 * sum(log(diag(L))) from Cholesky factor L.
 * @param {Float64Array} L
 * @param {number} n
 * @returns {number}
 */
export function choleskyLogDet(L, n) {
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += Math.log(L[i * n + i]);
  }
  return 2 * sum;
}

/**
 * Forward substitution: solve L * y = b for y.
 * @param {Float64Array} L
 * @param {Float64Array} b
 * @param {number} n
 * @returns {Float64Array}
 */
export function solveLower(L, b, n) {
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const iOff = i * n;
    let sum = b[i];
    for (let j = 0; j < i; j++) {
      sum -= L[iOff + j] * y[j];
    }
    y[i] = sum / L[iOff + i];
  }
  return y;
}

/**
 * Back substitution: solve L^T * x = y for x.
 * @param {Float64Array} L
 * @param {Float64Array} y
 * @param {number} n
 * @returns {Float64Array}
 */
export function solveUpperTranspose(L, y, n) {
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let sum = y[i];
    for (let j = i + 1; j < n; j++) {
      sum -= L[j * n + i] * x[j];
    }
    x[i] = sum / L[i * n + i];
  }
  return x;
}

/**
 * Solve A * x = b using Cholesky factor L (A = L * L^T).
 * @param {Float64Array} L
 * @param {Float64Array} b
 * @param {number} n
 * @returns {Float64Array}
 */
export function choleskySolve(L, b, n) {
  return solveUpperTranspose(L, solveLower(L, b, n), n);
}

/**
 * Compute Phi^T * Phi (D x D symmetric matrix) for Phi (N x D row-major).
 * @param {Float64Array} Phi
 * @param {number} N
 * @param {number} D
 * @returns {Float64Array}
 */
export function matMulAtA(Phi, N, D) {
  const out = new Float64Array(D * D);
  for (let row = 0; row < N; row++) {
    const rOff = row * D;
    for (let i = 0; i < D; i++) {
      const pi = Phi[rOff + i];
      if (pi === 0) continue;
      const outOff = i * D;
      for (let j = i; j < D; j++) {
        out[outOff + j] += pi * Phi[rOff + j];
      }
    }
  }
  for (let i = 0; i < D; i++) {
    for (let j = 0; j < i; j++) {
      out[i * D + j] = out[j * D + i];
    }
  }
  return out;
}

/**
 * Compute Phi^T * y (length D) for Phi (N x D row-major) and y (length N).
 * @param {Float64Array} Phi
 * @param {Float64Array} y
 * @param {number} N
 * @param {number} D
 * @returns {Float64Array}
 */
export function matVecAt(Phi, y, N, D) {
  const out = new Float64Array(D);
  for (let row = 0; row < N; row++) {
    const yr = y[row];
    const rOff = row * D;
    for (let j = 0; j < D; j++) {
      out[j] += Phi[rOff + j] * yr;
    }
  }
  return out;
}

/**
 * Compute Phi * m (length N) for Phi (N x D row-major) and m (length D).
 * @param {Float64Array} Phi
 * @param {Float64Array} m
 * @param {number} N
 * @param {number} D
 * @returns {Float64Array}
 */
export function matVec(Phi, m, N, D) {
  const out = new Float64Array(N);
  for (let row = 0; row < N; row++) {
    const rOff = row * D;
    let sum = 0;
    for (let j = 0; j < D; j++) {
      sum += Phi[rOff + j] * m[j];
    }
    out[row] = sum;
  }
  return out;
}

/**
 * Compute diag(Phi * A^{-1} * Phi^T) for each row of Phi using Cholesky factor L of A.
 * For each row phi_i, solves L * v = phi_i and computes ||v||_2^2.
 * @param {Float64Array} Phi - N x D row-major
 * @param {Float64Array} L - D x D lower Cholesky factor of A
 * @param {number} N
 * @param {number} D
 * @returns {Float64Array} length N
 */
export function predictiveEpistemicVar(Phi, L, N, D) {
  const out = new Float64Array(N);
  const v = new Float64Array(D);
  for (let row = 0; row < N; row++) {
    const rOff = row * D;
    let normSq = 0;
    for (let i = 0; i < D; i++) {
      const iOff = i * D;
      let sum = Phi[rOff + i];
      for (let j = 0; j < i; j++) {
        sum -= L[iOff + j] * v[j];
      }
      const vi = sum / L[iOff + i];
      v[i] = vi;
      normSq += vi * vi;
    }
    out[row] = normSq;
  }
  return out;
}
