// Float64 linear algebra: Householder QR least squares with spectral condition estimation,
// Cholesky solver, exact 3x3 symmetric Jacobi eigensolver, and Gauss-Legendre quadrature.

/**
 * Estimate the spectral condition number ||R||_2 * ||R^-1||_2 of an n x n upper triangular matrix R
 * stored in the leading n rows of a row-major m x n array, via triangular back-substitution for R^-1
 * and 8 steps of power iteration on R^T R and R^-T R^-1 (no R^T R matrix formation / no squaring loss).
 */
function estimateUpperTriangularCond2(R, n) {
  // Compute R^-1 (n x n upper triangular, row-major)
  const invR = new Float64Array(n * n);
  for (let col = 0; col < n; col++) {
    const diagCol = R[col * n + col];
    if (!(Math.abs(diagCol) > 0) || !Number.isFinite(diagCol)) return Infinity;
    invR[col * n + col] = 1 / diagCol;
    for (let i = col - 1; i >= 0; i--) {
      let sum = 0;
      const rowOff = i * n;
      for (let k = i + 1; k <= col; k++) {
        sum += R[rowOff + k] * invR[k * n + col];
      }
      const diagI = R[rowOff + i];
      if (!(Math.abs(diagI) > 0) || !Number.isFinite(diagI)) return Infinity;
      const val = -sum / diagI;
      if (!Number.isFinite(val)) return Infinity;
      invR[rowOff + col] = val;
    }
  }

  // Power iteration for ||M||_2 on an upper triangular n x n matrix M (stride = n)
  const spectralNormUpper = (M) => {
    const x = new Float64Array(n);
    const y = new Float64Array(n);
    // Seed with column of M having largest Euclidean norm
    let bestCol = 0;
    let bestNorm = -1;
    for (let c = 0; c < n; c++) {
      let s = 0;
      for (let r = 0; r <= c; r++) {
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
    for (let r = 0; r <= bestCol; r++) x[r] = M[r * n + bestCol] * invSeed;

    let sigma = Math.sqrt(bestNorm);
    for (let iter = 0; iter < 8; iter++) {
      // y = M * x
      let yNormSq = 0;
      for (let r = 0; r < n; r++) {
        let s = 0;
        const off = r * n;
        for (let c = r; c < n; c++) s += M[off + c] * x[c];
        y[r] = s;
        yNormSq += s * s;
      }
      const yNorm = Math.sqrt(yNormSq);
      if (!(yNorm > 0) || !Number.isFinite(yNorm)) return Infinity;
      sigma = yNorm;
      const invY = 1 / yNorm;
      for (let r = 0; r < n; r++) y[r] *= invY;

      // x = M^T * y
      let xNormSq = 0;
      for (let c = 0; c < n; c++) {
        let s = 0;
        for (let r = 0; r <= c; r++) s += M[r * n + c] * y[r];
        x[c] = s;
        xNormSq += s * s;
      }
      const xNorm = Math.sqrt(xNormSq);
      if (!(xNorm > 0) || !Number.isFinite(xNorm)) return Infinity;
      sigma = xNorm;
      const invX = 1 / xNorm;
      for (let c = 0; c < n; c++) x[c] *= invX;
    }
    return sigma;
  };

  const normR = spectralNormUpper(R);
  const normInvR = spectralNormUpper(invR);
  const cond = normR * normInvR;
  return Number.isFinite(cond) ? cond : Infinity;
}

/**
 * Compute in-place Householder QR decomposition of an m x n matrix A (row-major Float64Array, m >= n).
 * Returns `{ R, vs, betas, m, n, ok, minDiag, maxDiag, condRatio }`.
 * No silent Tikhonov damping: rejects if any |R[j,j]| <= 1e-12 * maxDiag or spectral cond2(R) > maxCond.
 */
export function factorizeQr(A, m, n, maxCond = 1e8) {
  if (m < n) {
    return { ok: false, m, n, minDiag: 0, maxDiag: 0, condRatio: Infinity };
  }
  const R = new Float64Array(A);
  const vs = new Array(n);
  const betas = new Float64Array(n);

  for (let j = 0; j < n; j++) {
    let normSq = 0;
    for (let i = j; i < m; i++) {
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
    const vLen = m - j;
    const v = new Float64Array(vLen);
    v[0] = v0;
    let vNormSq = v0 * v0;
    for (let i = j + 1; i < m; i++) {
      const vi = R[i * n + j];
      v[i - j] = vi;
      vNormSq += vi * vi;
    }
    const beta = vNormSq > 0 ? 2 / vNormSq : 0;
    vs[j] = v;
    betas[j] = beta;

    R[j * n + j] = alpha;
    for (let i = j + 1; i < m; i++) R[i * n + j] = 0;

    for (let k = j + 1; k < n; k++) {
      let dot = 0;
      for (let i = j; i < m; i++) dot += v[i - j] * R[i * n + k];
      const scale = beta * dot;
      for (let i = j; i < m; i++) R[i * n + k] -= scale * v[i - j];
    }
  }

  let minDiag = Infinity;
  let maxDiag = 0;
  for (let j = 0; j < n; j++) {
    const d = Math.abs(R[j * n + j]);
    if (d < minDiag) minDiag = d;
    if (d > maxDiag) maxDiag = d;
  }
  const diagOk = maxDiag > 0 && minDiag > 1e-12 * maxDiag;
  const condRatio = diagOk ? estimateUpperTriangularCond2(R, n) : Infinity;
  const ok = diagOk && Number.isFinite(condRatio) && condRatio <= maxCond;
  return { R, vs, betas, m, n, ok, minDiag, maxDiag, condRatio };
}

/**
 * Solve min ||A x - b||_2 using a precomputed Householder QR factorization.
 */
export function solveWithQr(qr, b) {
  const { R, vs, betas, m, n } = qr;
  const qty = Float64Array.from(b);
  for (let j = 0; j < n; j++) {
    const v = vs[j];
    const beta = betas[j];
    let dot = 0;
    for (let i = j; i < m; i++) dot += v[i - j] * qty[i];
    const scale = beta * dot;
    for (let i = j; i < m; i++) qty[i] -= scale * v[i - j];
  }
  const x = new Float64Array(n);
  for (let j = n - 1; j >= 0; j--) {
    let sum = qty[j];
    const row = j * n;
    for (let k = j + 1; k < n; k++) sum -= R[row + k] * x[k];
    const diag = R[row + j];
    if (Math.abs(diag) <= 1e-15) return null;
    const val = sum / diag;
    if (!Number.isFinite(val)) return null;
    x[j] = val;
  }
  return x;
}

/**
 * Factorize and solve min ||A x - b||_2 via Householder QR with conditioning guard.
 */
export function solveQrLeastSquares(A, b, m, n, maxCond = 1e8) {
  const qr = factorizeQr(A, m, n, maxCond);
  if (!qr.ok) return { ok: false, x: null, condRatio: qr.condRatio };
  const x = solveWithQr(qr, b);
  if (!x) return { ok: false, x: null, condRatio: qr.condRatio };
  return { ok: true, x, condRatio: qr.condRatio };
}

/**
 * Solve a small k x k symmetric positive-definite linear system H x = g via Cholesky
 * (returns null if not positive-definite).
 */
export function solveCholesky(H, g, k) {
  const L = new Float64Array(k * k);
  for (let i = 0; i < k; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = H[i * k + j];
      for (let p = 0; p < j; p++) sum -= L[i * k + p] * L[j * k + p];
      if (i === j) {
        if (!(sum > 1e-30) || !Number.isFinite(sum)) return null;
        L[i * k + j] = Math.sqrt(sum);
      } else {
        L[i * k + j] = sum / L[j * k + j];
      }
    }
  }
  const y = new Float64Array(k);
  for (let i = 0; i < k; i++) {
    let sum = g[i];
    for (let j = 0; j < i; j++) sum -= L[i * k + j] * y[j];
    y[i] = sum / L[i * k + i];
  }
  const x = new Float64Array(k);
  for (let i = k - 1; i >= 0; i--) {
    let sum = y[i];
    for (let j = i + 1; j < k; j++) sum -= L[j * k + i] * x[j];
    const val = sum / L[i * k + i];
    if (!Number.isFinite(val)) return null;
    x[i] = val;
  }
  return x;
}

/**
 * Exact 3x3 symmetric Jacobi eigensolver.
 * Returns eigenvalues sorted descending [l1, l2, l3] and right-handed orthonormal column eigenvectors [e1, e2, e3].
 */
export function eigenSym3x3(dxx, dyy, dzz, dxy, dxz, dyz) {
  const A = [
    [dxx, dxy, dxz],
    [dxy, dyy, dyz],
    [dxz, dyz, dzz],
  ];
  const V = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  const pairs = [
    [0, 1],
    [0, 2],
    [1, 2],
  ];
  for (let sweep = 0; sweep < 30; sweep++) {
    let maxOff = 0;
    for (const [p, q] of pairs) {
      const apq = Math.abs(A[p][q]);
      if (apq > maxOff) maxOff = apq;
    }
    if (maxOff <= 1e-15 * (Math.abs(A[0][0]) + Math.abs(A[1][1]) + Math.abs(A[2][2]) + 1e-30)) break;

    for (const [p, q] of pairs) {
      const apq = A[p][q];
      if (Math.abs(apq) <= 1e-30) continue;
      const tau = (A[q][q] - A[p][p]) / (2 * apq);
      const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
      const c = 1 / Math.hypot(1, t);
      const s = t * c;

      const app = A[p][p];
      const aqq = A[q][q];
      A[p][p] = app - t * apq;
      A[q][q] = aqq + t * apq;
      A[p][q] = 0;
      A[q][p] = 0;

      const r = 3 - p - q;
      const apr = A[p][r];
      const aqr = A[q][r];
      A[p][r] = c * apr - s * aqr;
      A[r][p] = A[p][r];
      A[q][r] = s * apr + c * aqr;
      A[r][q] = A[q][r];

      for (let i = 0; i < 3; i++) {
        const vip = V[i][p];
        const viq = V[i][q];
        V[i][p] = c * vip - s * viq;
        V[i][q] = s * vip + c * viq;
      }
    }
  }

  const order = [0, 1, 2].sort((a, b) => A[b][b] - A[a][a]);
  const values = [A[order[0]][order[0]], A[order[1]][order[1]], A[order[2]][order[2]]];
  const vectors = order.map((col) => [V[0][col], V[1][col], V[2][col]]);

  // Ensure right-handed orthonormal basis (det = +1)
  const [e1, e2, e3] = vectors;
  const det =
    e1[0] * (e2[1] * e3[2] - e2[2] * e3[1]) -
    e1[1] * (e2[0] * e3[2] - e2[2] * e3[0]) +
    e1[2] * (e2[0] * e3[1] - e2[1] * e3[0]);
  if (det < 0) {
    vectors[2] = [-e3[0], -e3[1], -e3[2]];
  }
  return { values, vectors };
}

/**
 * Compute n-point Gauss-Legendre quadrature nodes and weights on [-1, 1] via Newton-Raphson
 * on the Legendre polynomial P_n(x) (exact to Float64 machine precision).
 */
export function gaussLegendre(n) {
  const nodes = new Float64Array(n);
  const weights = new Float64Array(n);
  const m = Math.floor((n + 1) / 2);
  for (let i = 0; i < m; i++) {
    let z = Math.cos((Math.PI * (i + 0.75)) / (n + 0.5));
    let pp = 1;
    for (let iter = 0; iter < 30; iter++) {
      let p1 = 1;
      let p2 = 0;
      for (let j = 1; j <= n; j++) {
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
