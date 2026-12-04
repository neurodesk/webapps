// Dense Float64 one-sided Jacobi SVD solver for small square GTM and fuzzy-overlap matrices (R <= 256).
// Upstream PETPVC uses vnl_matrix_inverse<float> (SVD pseudoinverse without a condition-number guard);
// we factor once, enforce an explicit rank/condition-number limit, and refuse singular/ill-conditioned matrices.

export const MAX_CONDITION_NUMBER = 1e6;

/**
 * One-sided Jacobi SVD of a row-major `n x n` matrix `A`:
 * returns `A = U * diag(S) * V^T` with `U` (`n x n` row-major), `S` (`n`), `V` (`n x n` row-major).
 */
export function svdSquare(matrix, n, maxSweeps = 80) {
  if (matrix.length !== n * n) {
    throw new Error(`Expected ${n}x${n} matrix (${n * n} entries), got ${matrix.length}.`);
  }
  const B = new Float64Array(matrix);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[i * n + i] = 1.0;

  const eps = Number.EPSILON * 16;

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let maxOffDiag = 0.0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        let app = 0.0;
        let aqq = 0.0;
        let apq = 0.0;
        for (let i = 0; i < n; i++) {
          const bp = B[i * n + p];
          const bq = B[i * n + q];
          app += bp * bp;
          aqq += bq * bq;
          apq += bp * bq;
        }
        const scale = Math.sqrt(app * aqq);
        if (scale === 0.0) continue;
        const off = Math.abs(apq) / scale;
        if (off > maxOffDiag) maxOffDiag = off;
        if (off <= eps) continue;

        const tau = (aqq - app) / (2.0 * apq);
        const t = tau >= 0.0
          ? 1.0 / (tau + Math.sqrt(1.0 + tau * tau))
          : -1.0 / (-tau + Math.sqrt(1.0 + tau * tau));
        const c = 1.0 / Math.sqrt(1.0 + t * t);
        const s = t * c;

        for (let i = 0; i < n; i++) {
          const idxP = i * n + p;
          const idxQ = i * n + q;
          const bp = B[idxP];
          const bq = B[idxQ];
          B[idxP] = c * bp - s * bq;
          B[idxQ] = s * bp + c * bq;

          const vp = V[idxP];
          const vq = V[idxQ];
          V[idxP] = c * vp - s * vq;
          V[idxQ] = s * vp + c * vq;
        }
      }
    }
    if (maxOffDiag <= eps) break;
  }

  const S = new Float64Array(n);
  const U = new Float64Array(n * n);
  for (let j = 0; j < n; j++) {
    let normSq = 0.0;
    for (let i = 0; i < n; i++) {
      const v = B[i * n + j];
      normSq += v * v;
    }
    const sigma = Math.sqrt(normSq);
    S[j] = sigma;
    if (sigma > 0.0) {
      const inv = 1.0 / sigma;
      for (let i = 0; i < n; i++) {
        U[i * n + j] = B[i * n + j] * inv;
      }
    }
  }

  return { U, S, V, n };
}

/**
 * Factor a square matrix once via Jacobi SVD, verifying rank and condition number.
 * Rank deficiency is checked against a machine-precision cutoff independent of `maxConditionNumber`,
 * then the condition number is enforced against `maxConditionNumber`.
 */
export function factorSvd(matrix, n, { maxConditionNumber = MAX_CONDITION_NUMBER, label = 'Matrix' } = {}) {
  const { U, S, V } = svdSquare(matrix, n);
  let sMax = 0.0;
  let sMin = Infinity;
  for (let j = 0; j < n; j++) {
    if (S[j] > sMax) sMax = S[j];
    if (S[j] < sMin) sMin = S[j];
  }
  if (!Number.isFinite(sMax) || sMax <= 0.0) {
    throw new Error(`${label} is singular (all singular values are zero). Check for empty or duplicate regions.`);
  }

  const rankTol = Math.max(sMax * n * Number.EPSILON * 16, 1e-12);
  let rank = 0;
  for (let j = 0; j < n; j++) {
    if (S[j] > rankTol) rank++;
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
  for (let j = 0; j < n; j++) {
    let acc = 0.0;
    for (let i = 0; i < n; i++) acc += U[i * n + j] * rhs[i];
    utb[j] = acc / S[j];
  }
  const solution = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0.0;
    const rowOff = i * n;
    for (let j = 0; j < n; j++) acc += V[rowOff + j] * utb[j];
    solution[i] = acc;
  }
  return { solution, conditionNumber, rank, singularValues: S };
}

/**
 * Solve `A x = b` via SVD pseudoinverse, refusing rank-deficient or ill-conditioned matrices.
 */
export function solveSvd(matrix, rhs, n, options = {}) {
  const factor = factorSvd(matrix, n, options);
  return solveFromFactor(factor, rhs);
}
