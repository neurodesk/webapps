/**
 * Exact Reinsch (1967) natural cubic smoothing spline (matching MATLAB/Python csaps).
 *
 * Minimizes:
 *   p * sum_i (y_i - f(x_i))^2 + (1 - p) * integral (f''(t))^2 dt
 * for p in (0, 1], with natural boundary conditions f''(x_0) = f''(x_{n-1}) = 0.
 * At p = 1, reduces identically to the natural cubic interpolating spline.
 */

const MIN_KNOTS = 4;

/**
 * Pre-factor the symmetric positive-definite pentadiagonal smoothing matrix
 * M = p * R + (1 - p) * Q^T Q once for a fixed strictly increasing knot vector.
 *
 * @param {Float64Array|number[]} knots Strictly increasing x coordinates (length >= 4)
 * @param {number} smoothingParam Smoothing parameter p in (0, 1]
 */
export function prepareSmoothingSpline(knots, smoothingParam = 0.95) {
  const n = knots.length;
  if (n < MIN_KNOTS) {
    throw new Error(`Smoothing spline requires at least ${MIN_KNOTS} unique offsets (got ${n}).`);
  }
  const p = Number(smoothingParam);
  if (!Number.isFinite(p) || p <= 0 || p > 1) {
    throw new Error(`Smoothing parameter p must be finite and in (0, 1] (got ${smoothingParam}).`);
  }

  const x = Float64Array.from(knots);
  const h = new Float64Array(n - 1);
  const invH = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = x[i + 1] - x[i];
    if (!Number.isFinite(dx) || dx <= 0) {
      throw new Error(`Spline offsets must be strictly increasing and finite (index ${i}).`);
    }
    h[i] = dx;
    invH[i] = 1 / dx;
  }

  const m = n - 2;
  const q0 = new Float64Array(m);
  const q1 = new Float64Array(m);
  const q2 = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    q0[i] = invH[i];
    q1[i] = -(invH[i] + invH[i + 1]);
    q2[i] = invH[i + 1];
  }

  // Symmetric pentadiagonal matrix M stored by diagonals: d0 (main), d1 (sub-1), d2 (sub-2).
  const c = 1 - p;
  const d0 = new Float64Array(m);
  const d1 = new Float64Array(Math.max(0, m - 1));
  const d2 = new Float64Array(Math.max(0, m - 2));

  for (let i = 0; i < m; i++) {
    d0[i] = (p * (h[i] + h[i + 1])) / 3 + c * (q0[i] * q0[i] + q1[i] * q1[i] + q2[i] * q2[i]);
    if (i < m - 1) {
      d1[i] = (p * h[i + 1]) / 6 + c * (q1[i] * q0[i + 1] + q2[i] * q1[i + 1]);
    }
    if (i < m - 2) {
      d2[i] = c * (q2[i] * q0[i + 2]);
    }
  }

  // Banded Cholesky factorization M = L * L^T (bandwidth 2):
  // l0[i] = L[i, i], l1[i] = L[i+1, i], l2[i] = L[i+2, i].
  const l0 = new Float64Array(m);
  const l1 = new Float64Array(Math.max(0, m - 1));
  const l2 = new Float64Array(Math.max(0, m - 2));

  for (let i = 0; i < m; i++) {
    let sum = d0[i];
    if (i >= 1) sum -= l1[i - 1] * l1[i - 1];
    if (i >= 2) sum -= l2[i - 2] * l2[i - 2];
    if (!(sum > 0)) {
      throw new Error("Smoothing spline linear system is numerically singular.");
    }
    const diag = Math.sqrt(sum);
    l0[i] = diag;
    if (i < m - 1) {
      let s1 = d1[i];
      if (i >= 1) s1 -= l2[i - 1] * l1[i - 1];
      l1[i] = s1 / diag;
    }
    if (i < m - 2) {
      l2[i] = d2[i] / diag;
    }
  }

  return { n, m, p, x, h, invH, q0, q1, q2, l0, l1, l2 };
}

/**
 * Allocate reusable scratch + coefficient buffers for voxelwise spline evaluation.
 */
export function createSplineWorkspace(prepared) {
  const { n, m } = prepared;
  return {
    rhs: new Float64Array(m),
    uInt: new Float64Array(m),
    u: new Float64Array(n),
    a: new Float64Array(n),
    b: new Float64Array(n - 1),
    c: new Float64Array(n - 1),
    d: new Float64Array(n - 1),
  };
}

/**
 * Fit the prepared smoothing spline to a 1D sample vector y in O(n) operations.
 *
 * @param {object} prepared Return value of prepareSmoothingSpline
 * @param {Float64Array|number[]} y Sample values at prepared.x
 * @param {object} [ws] Optional reusable workspace from createSplineWorkspace
 */
export function fitSmoothingSpline(prepared, y, ws = createSplineWorkspace(prepared)) {
  const { n, m, p, h, invH, q0, q1, q2, l0, l1, l2 } = prepared;
  const { rhs, uInt, u, a, b, c, d } = ws;

  // rhs = p * Q^T y
  for (let i = 0; i < m; i++) {
    const slopeRight = (y[i + 2] - y[i + 1]) * invH[i + 1];
    const slopeLeft = (y[i + 1] - y[i]) * invH[i];
    rhs[i] = p * (slopeRight - slopeLeft);
  }

  // Forward substitution: L z = rhs
  for (let i = 0; i < m; i++) {
    let s = rhs[i];
    if (i >= 1) s -= l1[i - 1] * uInt[i - 1];
    if (i >= 2) s -= l2[i - 2] * uInt[i - 2];
    uInt[i] = s / l0[i];
  }

  // Backward substitution: L^T uInt = z
  for (let i = m - 1; i >= 0; i--) {
    let s = uInt[i];
    if (i + 1 < m) s -= l1[i] * uInt[i + 1];
    if (i + 2 < m) s -= l2[i] * uInt[i + 2];
    uInt[i] = s / l0[i];
  }

  u[0] = 0;
  u[n - 1] = 0;
  for (let i = 0; i < m; i++) {
    u[i + 1] = uInt[i];
  }

  // Smoothed knot values a = y - ((1 - p) / p) * Q uInt
  if (p < 1) {
    const scale = (1 - p) / p;
    for (let i = 0; i < n; i++) a[i] = y[i];
    for (let i = 0; i < m; i++) {
      const ui = uInt[i] * scale;
      a[i] -= q0[i] * ui;
      a[i + 1] -= q1[i] * ui;
      a[i + 2] -= q2[i] * ui;
    }
  } else {
    for (let i = 0; i < n; i++) a[i] = y[i];
  }

  // Piecewise cubic polynomial coefficients on [x_i, x_{i+1}]:
  // S_i(t) = a[i] + t * (b[i] + t * (c[i] + t * d[i])), t = xq - x[i].
  for (let i = 0; i < n - 1; i++) {
    const hi = h[i];
    c[i] = 0.5 * u[i];
    d[i] = (u[i + 1] - u[i]) / (6 * hi);
    b[i] = (a[i + 1] - a[i]) * invH[i] - (hi * (2 * u[i] + u[i + 1])) / 6;
  }

  return ws;
}

/**
 * Evaluate a fitted piecewise cubic spline at a single query point xq.
 */
export function evalSmoothingSpline(knots, ws, xq) {
  const n = knots.length;
  let lo = 0;
  let hi = n - 2;
  if (xq <= knots[0]) {
    lo = 0;
  } else if (xq >= knots[n - 2]) {
    lo = n - 2;
  } else {
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (knots[mid] <= xq) lo = mid;
      else hi = mid - 1;
    }
  }
  const t = xq - knots[lo];
  return ws.a[lo] + t * (ws.b[lo] + t * (ws.c[lo] + t * ws.d[lo]));
}

/**
 * Locate the minimum of a fitted smoothing spline on an integer-indexed grid
 * covering [-searchRangePpm, +searchRangePpm] clipped to [knots[0], knots[n-1]].
 * Ties are broken deterministically by smallest |w|.
 */
export function findSplineMinimum(knots, ws, searchRangePpm = 1.0, stepPpm = 0.005) {
  if (!Number.isFinite(stepPpm) || stepPpm <= 0) {
    throw new Error(`B0 search grid step must be finite and positive (got ${stepPpm}).`);
  }
  const minW = Math.max(-searchRangePpm, knots[0]);
  const maxW = Math.min(searchRangePpm, knots[knots.length - 1]);
  if (!(maxW >= minW)) {
    return { shiftPpm: NaN, minValue: NaN, atEdge: false };
  }
  const nSteps = Math.max(0, Math.round((maxW - minW) / stepPpm));
  let bestW = minW;
  let bestVal = Infinity;
  let bestIdx = 0;

  for (let k = 0; k <= nSteps; k++) {
    const w = k === nSteps ? maxW : minW + k * stepPpm;
    const val = evalSmoothingSpline(knots, ws, w);
    if (
      val < bestVal - 1e-15 ||
      (Math.abs(val - bestVal) <= 1e-15 && Math.abs(w) < Math.abs(bestW))
    ) {
      bestVal = val;
      bestW = w;
      bestIdx = k;
    }
  }

  const atEdge =
    nSteps > 0 &&
    (bestIdx === 0 || bestIdx === nSteps) &&
    Math.abs(Math.abs(bestW) - searchRangePpm) <= stepPpm * 0.5 + 1e-12;
  return { shiftPpm: bestW, minValue: bestVal, atEdge };
}
