// Pure Float64 one-sided Jacobi Singular Value Decomposition (thin m x n and square n x n)
// plus rank/condition-checked SVD linear solver.

export const MAX_CONDITION_NUMBER = 1e6;

/**
 * Compute thin SVD A = U * diag(S) * V^T for an m x n (m >= n) real matrix A
 * stored in row-major Float64Array, using one-sided Jacobi rotations.
 * Returns column-major U (m x n), S (n), V (n x n) sorted in descending order of S.
 */
export function jacobiSvd(aRowMajor, m, n, options = {}) {
  const maxSweeps = options.maxSweeps ?? 60;
  const tol = options.tol ?? 1e-14;
  if (m < n || n < 1) {
    throw new Error(`jacobiSvd requires m >= n >= 1 (got ${m} x ${n}).`);
  }

  const W = new Float64Array(m * n);
  for (let i = 0; i < m; i += 1) {
    const rowOff = i * n;
    for (let j = 0; j < n; j += 1) {
      W[j * m + i] = aRowMajor[rowOff + j];
    }
  }

  const V = new Float64Array(n * n);
  for (let j = 0; j < n; j += 1) V[j * n + j] = 1.0;

  let converged = false;
  let sweeps = 0;

  for (let sweep = 0; sweep < maxSweeps; sweep += 1) {
    sweeps = sweep + 1;
    let maxCos = 0.0;

    for (let p = 0; p < n - 1; p += 1) {
      const pW = p * m;
      const pV = p * n;
      for (let q = p + 1; q < n; q += 1) {
        const qW = q * m;
        const qV = q * n;

        let alpha = 0.0;
        let beta = 0.0;
        let gamma = 0.0;
        for (let i = 0; i < m; i += 1) {
          const wp = W[pW + i];
          const wq = W[qW + i];
          alpha += wp * wp;
          beta += wq * wq;
          gamma += wp * wq;
        }

        const denom = Math.sqrt(alpha * beta);
        if (denom === 0.0) continue;
        const cosAngle = Math.abs(gamma) / denom;
        if (cosAngle > maxCos) maxCos = cosAngle;
        if (cosAngle <= tol) continue;

        const zeta = (beta - alpha) / (2.0 * gamma);
        const t = (zeta >= 0.0 ? 1.0 : -1.0) / (Math.abs(zeta) + Math.sqrt(1.0 + zeta * zeta));
        const c = 1.0 / Math.sqrt(1.0 + t * t);
        const s = c * t;

        for (let i = 0; i < m; i += 1) {
          const wp = W[pW + i];
          const wq = W[qW + i];
          W[pW + i] = c * wp - s * wq;
          W[qW + i] = s * wp + c * wq;
        }
        for (let i = 0; i < n; i += 1) {
          const vp = V[pV + i];
          const vq = V[qV + i];
          V[pV + i] = c * vp - s * vq;
          V[qV + i] = s * vp + c * vq;
        }
      }
    }

    if (maxCos <= tol) {
      converged = true;
      break;
    }
  }

  const norms = new Float64Array(n);
  const order = new Int32Array(n);
  for (let j = 0; j < n; j += 1) {
    let sum = 0.0;
    const jW = j * m;
    for (let i = 0; i < m; i += 1) {
      const v = W[jW + i];
      sum += v * v;
    }
    norms[j] = Math.sqrt(sum);
    order[j] = j;
  }

  order.sort((a, b) => {
    const diff = norms[b] - norms[a];
    return diff !== 0 ? diff : a - b;
  });

  const S = new Float64Array(n);
  const U = new Float64Array(m * n);
  const Vsorted = new Float64Array(n * n);

  for (let k = 0; k < n; k += 1) {
    const src = order[k];
    const sigma = norms[src];
    S[k] = sigma;
    const srcW = src * m;
    const dstU = k * m;
    if (sigma > 0.0) {
      const inv = 1.0 / sigma;
      for (let i = 0; i < m; i += 1) U[dstU + i] = W[srcW + i] * inv;
    }
    const srcV = src * n;
    const dstV = k * n;
    for (let i = 0; i < n; i += 1) Vsorted[dstV + i] = V[srcV + i];
  }

  return { U, S, V: Vsorted, m, n, sweeps, converged };
}

/**
 * One-sided Jacobi SVD of a row-major `n x n` square matrix `A`:
 * returns row-major `U` (`n x n`), `S` (`n`), and row-major `V` (`n x n`).
 */
export function svdSquare(matrix, n, maxSweeps = 80) {
  if (matrix.length !== n * n) {
    throw new Error(`Expected ${n}x${n} matrix (${n * n} entries), got ${matrix.length}.`);
  }
  const { U: uCol, S, V: vCol } = jacobiSvd(matrix, n, n, { maxSweeps, tol: Number.EPSILON * 16 });
  const U = new Float64Array(n * n);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      U[i * n + j] = uCol[j * n + i];
      V[i * n + j] = vCol[j * n + i];
    }
  }
  return { U, S, V, n };
}

/** Factor a square matrix via Jacobi SVD, checking rank and condition number. */
export function factorSvd(matrix, n, { maxConditionNumber = MAX_CONDITION_NUMBER, label = 'Matrix' } = {}) {
  const { U, S, V } = svdSquare(matrix, n);
  let sMax = 0.0;
  let sMin = Infinity;
  for (let j = 0; j < n; j += 1) {
    if (S[j] > sMax) sMax = S[j];
    if (S[j] < sMin) sMin = S[j];
  }
  if (!Number.isFinite(sMax) || sMax <= 0.0) {
    throw new Error(`${label} is singular (all singular values are zero). Check for empty or duplicate regions.`);
  }
  const rankTol = Math.max(sMax * n * Number.EPSILON * 16, 1e-12);
  let rank = 0;
  for (let j = 0; j < n; j += 1) {
    if (S[j] > rankTol) rank += 1;
  }
  const conditionNumber = sMin > 0.0 ? sMax / sMin : Infinity;
  if (rank < n) {
    throw new Error(
      `${label} is rank-deficient (rank ${rank}/${n}, condition number ${conditionNumber.toExponential(2)}). Check for tiny, duplicate, or linearly dependent regions.`,
    );
  }
  if (!Number.isFinite(conditionNumber) || conditionNumber > maxConditionNumber) {
    throw new Error(
      `${label} is ill-conditioned (condition number ${conditionNumber.toExponential(2)} exceeds ${maxConditionNumber.toExponential(0)}). Check for tiny, duplicate, or heavily overlapping regions.`,
    );
  }
  return { U, S, V, n, conditionNumber, rank };
}

/** Solve `A x = b` from a precomputed `factorSvd` result in O(n^2) time. */
export function solveFromFactor(factor, rhs) {
  const { U, S, V, n, conditionNumber, rank } = factor;
  if (rhs.length !== n) {
    throw new Error(`Expected RHS of length ${n}, got ${rhs.length}.`);
  }
  const utb = new Float64Array(n);
  for (let j = 0; j < n; j += 1) {
    let acc = 0.0;
    for (let i = 0; i < n; i += 1) acc += U[i * n + j] * rhs[i];
    utb[j] = acc / S[j];
  }
  const solution = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let acc = 0.0;
    const rowOff = i * n;
    for (let j = 0; j < n; j += 1) acc += V[rowOff + j] * utb[j];
    solution[i] = acc;
  }
  return { solution, conditionNumber, rank, singularValues: S };
}

/** Solve `A x = b` via SVD pseudoinverse, refusing rank-deficient or ill-conditioned matrices. */
export function solveSvd(matrix, rhs, n, options = {}) {
  const factor = factorSvd(matrix, n, options);
  return solveFromFactor(factor, rhs);
}
