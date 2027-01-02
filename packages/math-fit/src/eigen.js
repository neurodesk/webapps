// Exact symmetric 3x3 and small n x n Jacobi eigensolvers.

/**
 * Exact 3x3 symmetric Jacobi eigensolver.
 * Accepts either 6 scalars `(dxx, dyy, dzz, dxy, dxz, dyz)` or a symmetric 3x3 matrix `[[a00, a01, a02], ...]`.
 * Returns eigenvalues sorted descending `[l1, l2, l3]` and right-handed orthonormal column
 * eigenvectors `[e1, e2, e3]` (each `[x, y, z]`), plus `matrixV` (3x3 whose columns are `e1, e2, e3`).
 */
export function eigenSym3x3(a, dyy, dzz, dxy, dxz, dyz) {
  let A;
  if (Array.isArray(a)) {
    A = [
      [a[0][0], a[0][1], a[0][2]],
      [a[0][1], a[1][1], a[1][2]],
      [a[0][2], a[1][2], a[2][2]],
    ];
  } else {
    A = [
      [a, dxy, dxz],
      [dxy, dyy, dyz],
      [dxz, dyz, dzz],
    ];
  }
  const V = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  const pairs = [[0, 1], [0, 2], [1, 2]];
  for (let sweep = 0; sweep < 30; sweep += 1) {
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

      for (let i = 0; i < 3; i += 1) {
        const vip = V[i][p];
        const viq = V[i][q];
        V[i][p] = c * vip - s * viq;
        V[i][q] = s * vip + c * viq;
      }
    }
  }

  const order = [0, 1, 2].sort((i, j) => A[j][j] - A[i][i]);
  const values = [A[order[0]][order[0]], A[order[1]][order[1]], A[order[2]][order[2]]];
  const vectors = order.map((col) => [V[0][col], V[1][col], V[2][col]]);

  const [e1, e2, e3] = vectors;
  const det =
    e1[0] * (e2[1] * e3[2] - e2[2] * e3[1])
    - e1[1] * (e2[0] * e3[2] - e2[2] * e3[0])
    + e1[2] * (e2[0] * e3[1] - e2[1] * e3[0]);
  if (det < 0) {
    vectors[2] = [-e3[0], -e3[1], -e3[2]];
  }

  const matrixV = [
    [vectors[0][0], vectors[1][0], vectors[2][0]],
    [vectors[0][1], vectors[1][1], vectors[2][1]],
    [vectors[0][2], vectors[1][2], vectors[2][2]],
  ];
  return { values, vectors, matrixV };
}

/** Small dense symmetric n x n Jacobi eigensolver returning eigenvalues sorted descending and column eigenvectors. */
export function eigenSymNxN(symMatrix, { maxSweeps = 50, tol = 1e-15 } = {}) {
  const n = symMatrix.length;
  const A = symMatrix.map((row) => Array.from(row));
  const V = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));

  for (let sweep = 0; sweep < maxSweeps; sweep += 1) {
    let maxOff = 0;
    let p = 0;
    let q = 1;
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        const absVal = Math.abs(A[i][j]);
        if (absVal > maxOff) {
          maxOff = absVal;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff <= tol) break;
    const apq = A[p][q];
    const tau = (A[q][q] - A[p][p]) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
    const c = 1 / Math.hypot(1, t);
    const s = t * c;
    A[p][p] -= t * apq;
    A[q][q] += t * apq;
    A[p][q] = 0;
    A[q][p] = 0;
    for (let k = 0; k < n; k += 1) {
      if (k !== p && k !== q) {
        const akp = A[k][p];
        const akq = A[k][q];
        A[k][p] = c * akp - s * akq;
        A[p][k] = A[k][p];
        A[k][q] = s * akp + c * akq;
        A[q][k] = A[k][q];
      }
      const vkp = V[k][p];
      const vkq = V[k][q];
      V[k][p] = c * vkp - s * vkq;
      V[k][q] = s * vkp + c * vkq;
    }
  }

  const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => A[j][j] - A[i][i]);
  return {
    values: order.map((i) => A[i][i]),
    vectors: order.map((col) => Array.from({ length: n }, (_, r) => V[r][col])),
  };
}
