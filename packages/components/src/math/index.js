/** Domain-agnostic numerical linear algebra primitives. */

/**
 * Cyclic Jacobi eigendecomposition of a real symmetric m×m matrix (flat Float64Array).
 * Returns eigenvalues (clamped non-negative for PSD Gram/covariance matrices) and
 * eigenvectors sorted descending by eigenvalue with a deterministic sign convention.
 */
export function symmetricEigen(matrixFlat, m, maxSweeps = 100) {
  const A = new Float64Array(matrixFlat);
  const V = new Float64Array(m * m);
  for (let i = 0; i < m; i += 1) V[i * m + i] = 1;

  // Scale convergence thresholds relative to matrix magnitude so tiny-scale inputs
  // (e.g. 1e-8) converge identically to unit-scale inputs.
  let scale = 0;
  for (let i = 0; i < A.length; i += 1) {
    const a = Math.abs(A[i]);
    if (a > scale) scale = a;
  }
  const stopTol = scale > 0 ? scale * 1e-12 : 0;
  const pivotTol = scale > 0 ? scale * 1e-15 : 0;

  for (let sweep = 0; sweep < maxSweeps; sweep += 1) {
    let maxOff = 0;
    for (let p = 0; p < m; p += 1) {
      for (let q = p + 1; q < m; q += 1) {
        const val = Math.abs(A[p * m + q]);
        if (val > maxOff) maxOff = val;
      }
    }
    if (maxOff <= stopTol) break;

    for (let p = 0; p < m; p += 1) {
      for (let q = p + 1; q < m; q += 1) {
        const apq = A[p * m + q];
        if (Math.abs(apq) <= pivotTol) continue;
        const app = A[p * m + p];
        const aqq = A[q * m + q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        A[p * m + p] = app - t * apq;
        A[q * m + q] = aqq + t * apq;
        A[p * m + q] = 0;
        A[q * m + p] = 0;

        for (let r = 0; r < m; r += 1) {
          if (r === p || r === q) continue;
          const arp = A[r * m + p];
          const arq = A[r * m + q];
          A[r * m + p] = c * arp - s * arq;
          A[p * m + r] = A[r * m + p];
          A[r * m + q] = s * arp + c * arq;
          A[q * m + r] = A[r * m + q];
        }
        for (let r = 0; r < m; r += 1) {
          const vrp = V[r * m + p];
          const vrq = V[r * m + q];
          V[r * m + p] = c * vrp - s * vrq;
          V[r * m + q] = s * vrp + c * vrq;
        }
      }
    }
  }

  const pairs = [];
  for (let i = 0; i < m; i += 1) {
    const vec = new Float64Array(m);
    for (let r = 0; r < m; r += 1) vec[r] = V[r * m + i];
    // Deterministic sign convention: largest-magnitude entry positive.
    let maxIdx = 0;
    for (let r = 1; r < m; r += 1) {
      if (Math.abs(vec[r]) > Math.abs(vec[maxIdx])) maxIdx = r;
    }
    if (vec[maxIdx] < 0) {
      for (let r = 0; r < m; r += 1) vec[r] = -vec[r];
    }
    pairs.push({ value: Math.max(0, A[i * m + i]), vector: vec });
  }
  pairs.sort((a, b) => b.value - a.value);
  return pairs;
}
