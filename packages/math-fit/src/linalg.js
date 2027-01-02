// Float64 dense linear algebra: Gaussian elimination with partial pivoting, matrix inversion,
// Householder QR with spectral condition estimation, Cholesky solver, and Gauss-Legendre quadrature.

/**
 * Solve an n x n linear system A x = b via Gaussian elimination with partial pivoting.
 * Accepts either flat row-major Float64Array/Array (`A.length === n * n`) with explicit `n`,
 * or a 2D array of rows `A[r][c]` (when `n` is omitted). Returns `Float64Array` or `null` if singular.
 */
export function solveLinearSystem(A, b, n = b.length, { pivotTol = 1e-30 } = {}) {
  const M = new Float64Array(n * n);
  const rhs = new Float64Array(n);
  if (Array.isArray(A) && (Array.isArray(A[0]) || ArrayBuffer.isView(A[0]))) {
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < n; j += 1) M[i * n + j] = A[i][j];
    }
  } else {
    for (let i = 0; i < n * n; i += 1) M[i] = A[i];
  }
  for (let i = 0; i < n; i += 1) rhs[i] = b[i];

  for (let k = 0; k < n; k += 1) {
    let pivotRow = k;
    let maxVal = Math.abs(M[k * n + k]);
    for (let i = k + 1; i < n; i += 1) {
      const v = Math.abs(M[i * n + k]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = i;
      }
    }
    if (!Number.isFinite(maxVal) || maxVal <= pivotTol) return null;
    if (pivotRow !== k) {
      for (let j = k; j < n; j += 1) {
        const tmp = M[k * n + j];
        M[k * n + j] = M[pivotRow * n + j];
        M[pivotRow * n + j] = tmp;
      }
      const tr = rhs[k];
      rhs[k] = rhs[pivotRow];
      rhs[pivotRow] = tr;
    }
    const diag = M[k * n + k];
    for (let i = k + 1; i < n; i += 1) {
      const factor = M[i * n + k] / diag;
      if (factor === 0) continue;
      for (let j = k + 1; j < n; j += 1) {
        M[i * n + j] -= factor * M[k * n + j];
      }
      rhs[i] -= factor * rhs[k];
    }
  }

  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i -= 1) {
    let s = rhs[i];
    for (let j = i + 1; j < n; j += 1) s -= M[i * n + j] * x[j];
    const v = s / M[i * n + i];
    if (!Number.isFinite(v)) return null;
    x[i] = v;
  }
  return x;
}

/** Invert a small dense n x n matrix via Gauss-Jordan elimination with partial pivoting; returns null if singular. */
export function invertMatrix(A, { pivotTol = 1e-15 } = {}) {
  const m = A.length;
  const M = Array.from({ length: m }, (_, i) => {
    const row = new Float64Array(2 * m);
    for (let j = 0; j < m; j += 1) row[j] = A[i][j];
    row[m + i] = 1;
    return row;
  });
  for (let col = 0; col < m; col += 1) {
    let piv = col;
    let pivAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < m; r += 1) {
      const a = Math.abs(M[r][col]);
      if (a > pivAbs) {
        pivAbs = a;
        piv = r;
      }
    }
    if (!(pivAbs > pivotTol) || !Number.isFinite(pivAbs)) return null;
    if (piv !== col) {
      const tmp = M[col];
      M[col] = M[piv];
      M[piv] = tmp;
    }
    const diag = M[col][col];
    for (let c = 0; c < 2 * m; c += 1) M[col][c] /= diag;
    for (let r = 0; r < m; r += 1) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let c = 0; c < 2 * m; c += 1) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row) => row.slice(m));
}

function estimateUpperTriangularCond2(R, n) {
  const invR = new Float64Array(n * n);
  for (let col = 0; col < n; col += 1) {
    const diagCol = R[col * n + col];
    if (!(Math.abs(diagCol) > 0) || !Number.isFinite(diagCol)) return Infinity;
    invR[col * n + col] = 1 / diagCol;
    for (let i = col - 1; i >= 0; i -= 1) {
      let sum = 0;
      const rowOff = i * n;
      for (let k = i + 1; k <= col; k += 1) {
        sum += R[rowOff + k] * invR[k * n + col];
      }
      const diagI = R[rowOff + i];
      if (!(Math.abs(diagI) > 0) || !Number.isFinite(diagI)) return Infinity;
      const val = -sum / diagI;
      if (!Number.isFinite(val)) return Infinity;
      invR[rowOff + col] = val;
    }
  }

  const spectralNormUpper = (M) => {
    const x = new Float64Array(n);
    const y = new Float64Array(n);
    let bestCol = 0;
    let bestNorm = -1;
    for (let c = 0; c < n; c += 1) {
      let s = 0;
      for (let r = 0; r <= c; r += 1) {
        const v = M[r * n + c];
        s += v * v;
      }
      if (s > bestNorm) {
        bestNorm = s;
        bestCol = c;
      }
    }
    if (!(bestNorm > 0) || !Number.isFinite(bestNorm)) return 0;
    const invSeed = 1 / Math.sqrt(bestNorm);
    for (let r = 0; r <= bestCol; r += 1) x[r] = M[r * n + bestCol] * invSeed;

    let sigma = Math.sqrt(bestNorm);
    for (let iter = 0; iter < 8; iter += 1) {
      let yNormSq = 0;
      for (let r = 0; r < n; r += 1) {
        let s = 0;
        const off = r * n;
        for (let c = r; c < n; c += 1) s += M[off + c] * x[c];
        y[r] = s;
        yNormSq += s * s;
      }
      const yNorm = Math.sqrt(yNormSq);
      if (!(yNorm > 0) || !Number.isFinite(yNorm)) return Infinity;
      sigma = yNorm;
      const invY = 1 / yNorm;
      for (let r = 0; r < n; r += 1) y[r] *= invY;

      let xNormSq = 0;
      for (let c = 0; c < n; c += 1) {
        let s = 0;
        for (let r = 0; r <= c; r += 1) s += M[r * n + c] * y[r];
        x[c] = s;
        xNormSq += s * s;
      }
      const xNorm = Math.sqrt(xNormSq);
      if (!(xNorm > 0) || !Number.isFinite(xNorm)) return Infinity;
      sigma = xNorm;
      const invX = 1 / xNorm;
      for (let c = 0; c < n; c += 1) x[c] *= invX;
    }
    return sigma;
  };

  const normR = spectralNormUpper(R);
  const normInvR = spectralNormUpper(invR);
  const cond = normR * normInvR;
  return Number.isFinite(cond) ? cond : Infinity;
}

/**
 * Compute Householder QR decomposition of an m x n row-major matrix A (m >= n)
 * with spectral condition-number verification (no silent Tikhonov damping).
 */
export function factorizeQr(A, m, n, maxCond = 1e8) {
  if (m < n) {
    return { ok: false, m, n, minDiag: 0, maxDiag: 0, condRatio: Infinity };
  }
  const R = new Float64Array(A);
  const vs = new Array(n);
  const betas = new Float64Array(n);

  for (let j = 0; j < n; j += 1) {
    let normSq = 0;
    for (let i = j; i < m; i += 1) {
      const val = R[i * n + j];
      normSq += val * val;
    }
    const norm = Math.sqrt(normSq);
    if (!(norm > 0) || !Number.isFinite(norm)) {
      return { ok: false, m, n, minDiag: 0, maxDiag: 0, condRatio: Infinity };
    }
    const x0 = R[j * n + j];
    const alpha = x0 >= 0 ? -norm : norm;
    const v0 = x0 - alpha;
    const v = new Float64Array(m - j);
    v[0] = v0;
    let vNormSq = v0 * v0;
    for (let i = j + 1; i < m; i += 1) {
      const vi = R[i * n + j];
      v[i - j] = vi;
      vNormSq += vi * vi;
    }
    const beta = vNormSq > 0 ? 2 / vNormSq : 0;
    vs[j] = v;
    betas[j] = beta;

    R[j * n + j] = alpha;
    for (let i = j + 1; i < m; i += 1) R[i * n + j] = 0;

    for (let k = j + 1; k < n; k += 1) {
      let dot = 0;
      for (let i = j; i < m; i += 1) dot += v[i - j] * R[i * n + k];
      const scale = beta * dot;
      for (let i = j; i < m; i += 1) R[i * n + k] -= scale * v[i - j];
    }
  }

  let minDiag = Infinity;
  let maxDiag = 0;
  for (let j = 0; j < n; j += 1) {
    const d = Math.abs(R[j * n + j]);
    if (d < minDiag) minDiag = d;
    if (d > maxDiag) maxDiag = d;
  }
  const diagOk = maxDiag > 0 && minDiag > 1e-12 * maxDiag;
  const condRatio = diagOk ? estimateUpperTriangularCond2(R, n) : Infinity;
  const ok = diagOk && Number.isFinite(condRatio) && condRatio <= maxCond;
  return { R, vs, betas, m, n, ok, minDiag, maxDiag, condRatio };
}

/** Solve min ||A x - b||_2 using a precomputed Householder QR factorization. */
export function solveWithQr(qr, b) {
  const { R, vs, betas, m, n } = qr;
  const qty = Float64Array.from(b);
  for (let j = 0; j < n; j += 1) {
    const v = vs[j];
    const beta = betas[j];
    let dot = 0;
    for (let i = j; i < m; i += 1) dot += v[i - j] * qty[i];
    const scale = beta * dot;
    for (let i = j; i < m; i += 1) qty[i] -= scale * v[i - j];
  }
  const x = new Float64Array(n);
  for (let j = n - 1; j >= 0; j -= 1) {
    let sum = qty[j];
    const row = j * n;
    for (let k = j + 1; k < n; k += 1) sum -= R[row + k] * x[k];
    const diag = R[row + j];
    if (Math.abs(diag) <= 1e-15) return null;
    const val = sum / diag;
    if (!Number.isFinite(val)) return null;
    x[j] = val;
  }
  return x;
}

/** Factorize and solve min ||A x - b||_2 via Householder QR with conditioning guard. */
export function solveQrLeastSquares(A, b, m, n, maxCond = 1e8) {
  const qr = factorizeQr(A, m, n, maxCond);
  if (!qr.ok) return { ok: false, x: null, condRatio: qr.condRatio };
  const x = solveWithQr(qr, b);
  if (!x) return { ok: false, x: null, condRatio: qr.condRatio };
  return { ok: true, x, condRatio: qr.condRatio };
}

/** Solve a k x k symmetric positive-definite linear system H x = g via Cholesky; returns null if not SPD. */
export function solveCholesky(H, g, k) {
  const L = new Float64Array(k * k);
  for (let i = 0; i < k; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let sum = H[i * k + j];
      for (let p = 0; p < j; p += 1) sum -= L[i * k + p] * L[j * k + p];
      if (i === j) {
        if (!(sum > 1e-30) || !Number.isFinite(sum)) return null;
        L[i * k + j] = Math.sqrt(sum);
      } else {
        L[i * k + j] = sum / L[j * k + j];
      }
    }
  }
  const y = new Float64Array(k);
  for (let i = 0; i < k; i += 1) {
    let sum = g[i];
    for (let j = 0; j < i; j += 1) sum -= L[i * k + j] * y[j];
    y[i] = sum / L[i * k + i];
  }
  const x = new Float64Array(k);
  for (let i = k - 1; i >= 0; i -= 1) {
    let sum = y[i];
    for (let j = i + 1; j < k; j += 1) sum -= L[j * k + i] * x[j];
    const val = sum / L[i * k + i];
    if (!Number.isFinite(val)) return null;
    x[i] = val;
  }
  return x;
}

/** Compute n-point Gauss-Legendre quadrature nodes and weights on [-1, 1]. */
export function gaussLegendre(n) {
  const nodes = new Float64Array(n);
  const weights = new Float64Array(n);
  const m = Math.floor((n + 1) / 2);
  for (let i = 0; i < m; i += 1) {
    let z = Math.cos((Math.PI * (i + 0.75)) / (n + 0.5));
    let pp = 1;
    for (let iter = 0; iter < 30; iter += 1) {
      let p1 = 1;
      let p2 = 0;
      for (let j = 1; j <= n; j += 1) {
        const p3 = p2;
        p2 = p1;
        p1 = ((2 * j - 1) * z * p2 - (j - 1) * p3) / j;
      }
      pp = (n * (z * p1 - p2)) / (z * z - 1);
      const dz = p1 / pp;
      z -= dz;
      if (Math.abs(dz) < 1e-15) break;
    }
    const w = 2 / ((1 - z * z) * pp * pp);
    nodes[i] = -z;
    nodes[n - 1 - i] = z;
    weights[i] = w;
    weights[n - 1 - i] = w;
  }
  return { nodes, weights };
}
