/**
 * Basis functions and design matrix construction matching PCNtoolkit v1.4.1
 * (pcntoolkit/math_functions/basis_function.py and regression_model/blr.py).
 */

/**
 * Linear-interpolated percentile matching numpy.percentile(data, q).
 * @param {Float64Array} sorted - ascending sorted values
 * @param {number} q - percentile in [0, 100]
 * @returns {number}
 */
function percentileSorted(sorted, q) {
  const n = sorted.length;
  if (n === 1) return sorted[0];
  const pos = (q / 100) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Evaluate B-spline design matrix matching scipy.interpolate.BSpline.design_matrix(x, t, k, extrapolate=True).
 * Uses the Cox-de Boor recurrence on the clamped interval mu in [k, n - 1] (where n = t.length - k - 1),
 * which evaluates the boundary polynomial outside [t[k], t[n]] identically to SciPy extrapolate=True.
 * @param {Float64Array} x - length N
 * @param {Float64Array} t - knot vector of length n + k + 1
 * @param {number} k - spline degree
 * @returns {{ data: Float64Array, cols: number }} row-major N x n matrix
 */
export function bsplineDesignMatrix(x, t, k) {
  const N = x.length;
  const n = t.length - k - 1;
  const out = new Float64Array(N * n);
  const work = new Float64Array(k + 1);

  for (let row = 0; row < N; row++) {
    const xv = x[row];
    // Find interval index mu such that t[mu] <= xv < t[mu + 1], clamped to [k, n - 1]
    let mu;
    if (xv < t[k]) {
      mu = k;
    } else if (xv >= t[n]) {
      mu = n - 1;
    } else {
      let lo = k;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (t[mid] <= xv) lo = mid;
        else hi = mid - 1;
      }
      mu = lo;
    }

    // Cox-de Boor recurrence for the k+1 non-zero basis functions B_{mu-k,k} .. B_{mu,k}
    work.fill(0);
    work[0] = 1;
    for (let j = 1; j <= k; j++) {
      let saved = 0;
      for (let r = 0; r < j; r++) {
        const left = t[mu - j + 1 + r];
        const right = t[mu + 1 + r];
        const denom = right - left;
        const term = denom !== 0 ? work[r] / denom : 0;
        work[r] = saved + (right - xv) * term;
        saved = (xv - left) * term;
      }
      work[j] = saved;
    }

    const rOff = row * n;
    for (let r = 0; r <= k; r++) {
      const col = mu - k + r;
      if (col >= 0 && col < n) {
        out[rOff + col] = work[r];
      }
    }
  }
  return { data: out, cols: n };
}

export class BsplineBasisFunction {
  /**
   * @param {{
   *   basisColumn?: number,
   *   degree?: number,
   *   nknots?: number,
   *   leftExpand?: number,
   *   rightExpand?: number,
   *   knotMethod?: 'uniform' | 'quantile',
   *   includeLinear?: boolean,
   * }} [options]
   */
  constructor(options = {}) {
    this.basisName = 'bspline';
    this.basisColumn = options.basisColumn ?? 0;
    this.degree = options.degree ?? 3;
    this.nknots = options.nknots ?? 5;
    this.leftExpand = options.leftExpand ?? 0.05;
    this.rightExpand = options.rightExpand ?? 0.05;
    this.knotMethod = options.knotMethod ?? 'uniform';
    this.includeLinear = options.includeLinear ?? false;
    this.min = null;
    this.max = null;
    this.augMin = null;
    this.augMax = null;
    this.knots = null;
    this.isFitted = false;
  }

  get dimension() {
    return this.degree + this.nknots - 1 + (this.includeLinear ? 1 : 0);
  }

  /**
   * Fit knots on X (N x P row-major).
   * @param {Float64Array} X
   * @param {number} N
   * @param {number} P
   */
  fit(X, N, P) {
    const col = new Float64Array(N);
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < N; i++) {
      const v = X[i * P + this.basisColumn];
      col[i] = v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    this.min = min;
    this.max = max;
    const delta = max - min;
    const augMin = min - delta * this.leftExpand;
    const augMax = max + delta * this.rightExpand;
    this.augMin = augMin;
    this.augMax = augMax;

    const interior = new Float64Array(this.nknots);
    if (this.knotMethod === 'uniform') {
      for (let i = 0; i < this.nknots; i++) {
        interior[i] = this.nknots === 1
          ? augMin
          : augMin + ((augMax - augMin) * i) / (this.nknots - 1);
      }
    } else if (this.knotMethod === 'quantile') {
      const sorted = Float64Array.from(col).sort();
      for (let i = 0; i < this.nknots; i++) {
        const q = this.nknots === 1 ? 0 : (100 * i) / (this.nknots - 1);
        interior[i] = percentileSorted(sorted, q);
      }
    } else {
      throw new Error(`Unknown knotMethod: ${this.knotMethod}`);
    }

    const knots = new Float64Array(this.nknots + 2 * this.degree);
    for (let i = 0; i < this.degree; i++) knots[i] = augMin;
    for (let i = 0; i < this.nknots; i++) knots[this.degree + i] = interior[i];
    for (let i = 0; i < this.degree; i++) knots[this.degree + this.nknots + i] = augMax;
    this.knots = knots;
    this.isFitted = true;
    return this;
  }

  /**
   * Transform X (N x P row-major) into basis-expanded covariate matrix.
   * @param {Float64Array} X
   * @param {number} N
   * @param {number} P
   * @returns {{ data: Float64Array, cols: number }}
   */
  transform(X, N, P) {
    if (!this.isFitted || !this.knots) throw new Error('Basis function is not fitted.');
    const col = new Float64Array(N);
    for (let i = 0; i < N; i++) col[i] = X[i * P + this.basisColumn];
    const spline = bsplineDesignMatrix(col, this.knots, this.degree);
    const totalCols = (P - 1) + spline.cols + (this.includeLinear ? 1 : 0);
    const out = new Float64Array(N * totalCols);

    for (let row = 0; row < N; row++) {
      let cOut = row * totalCols;
      for (let p = 0; p < P; p++) {
        if (p === this.basisColumn) {
          if (this.includeLinear) out[cOut++] = col[row];
          const sOff = row * spline.cols;
          for (let j = 0; j < spline.cols; j++) out[cOut++] = spline.data[sOff + j];
        } else {
          out[cOut++] = X[row * P + p];
        }
      }
    }
    return { data: out, cols: totalCols };
  }

  toJSON() {
    return {
      basis_function: 'BsplineBasisFunction',
      basis_column: this.basisColumn,
      degree: this.degree,
      nknots: this.nknots,
      left_expand: this.leftExpand,
      right_expand: this.rightExpand,
      knot_method: this.knotMethod,
      include_linear: this.includeLinear,
      min: this.min,
      max: this.max,
      knots: this.knots ? Array.from(this.knots) : null,
    };
  }
}

export class PolynomialBasisFunction {
  constructor(options = {}) {
    this.basisName = 'poly';
    this.basisColumn = options.basisColumn ?? 0;
    this.degree = options.degree ?? 3;
    this.min = null;
    this.max = null;
    this.isFitted = false;
  }

  get dimension() {
    return this.degree;
  }

  fit(X, N, P) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < N; i++) {
      const v = X[i * P + this.basisColumn];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    this.min = min;
    this.max = max;
    this.isFitted = true;
    return this;
  }

  transform(X, N, P) {
    if (!this.isFitted) throw new Error('Basis function is not fitted.');
    const totalCols = (P - 1) + this.degree;
    const out = new Float64Array(N * totalCols);
    for (let row = 0; row < N; row++) {
      let cOut = row * totalCols;
      for (let p = 0; p < P; p++) {
        if (p === this.basisColumn) {
          const v = X[row * P + p];
          let pow = v;
          for (let d = 1; d <= this.degree; d++) {
            out[cOut++] = pow;
            pow *= v;
          }
        } else {
          out[cOut++] = X[row * P + p];
        }
      }
    }
    return { data: out, cols: totalCols };
  }

  toJSON() {
    return {
      basis_function: 'PolynomialBasisFunction',
      basis_column: this.basisColumn,
      degree: this.degree,
      min: this.min,
      max: this.max,
    };
  }
}

export class LinearBasisFunction {
  constructor(options = {}) {
    this.basisName = 'linear';
    this.basisColumn = options.basisColumn ?? 0;
    this.min = null;
    this.max = null;
    this.isFitted = false;
  }

  get dimension() {
    return 1;
  }

  fit(X, N, P) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < N; i++) {
      const v = X[i * P + this.basisColumn];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    this.min = min;
    this.max = max;
    this.isFitted = true;
    return this;
  }

  transform(X, N, P) {
    return { data: Float64Array.from(X), cols: P };
  }

  toJSON() {
    return {
      basis_function: 'LinearBasisFunction',
      basis_column: this.basisColumn,
      min: this.min,
      max: this.max,
    };
  }
}

/**
 * Create a basis function by name.
 * @param {'bspline' | 'polynomial' | 'linear'} type
 * @param {object} [options]
 */
export function createBasisFunction(type = 'bspline', options = {}) {
  if (type === 'bspline') return new BsplineBasisFunction(options);
  if (type === 'polynomial') return new PolynomialBasisFunction(options);
  if (type === 'linear') return new LinearBasisFunction(options);
  throw new Error(`Unknown basis function type: ${type}`);
}

/**
 * Create design matrix Phi matching PCNtoolkit create_design_matrix().
 * Column order: [basisX (if linear), intercept (ones), full one-hot batch effects (if fixedEffect),
 *                batch effect slopes on rawX (if fixedEffectSlope)].
 * @param {Float64Array} basisX - N x B row-major
 * @param {number} N
 * @param {number} B
 * @param {Int32Array | null} be - N x nBatchDims row-major encoded batch indices
 * @param {number[]} batchLevelCounts - number of levels for each batch dimension
 * @param {{
 *   linear?: boolean,
 *   intercept?: boolean,
 *   fixedEffect?: boolean,
 *   fixedEffectSlope?: boolean,
 *   fixedEffectSlopeIndices?: number[],
 *   rawX?: Float64Array | null,
 *   rawP?: number,
 * }} [options]
 * @returns {{ data: Float64Array, cols: number }}
 */
export function createDesignMatrix(basisX, N, B, be, batchLevelCounts, options = {}) {
  const linear = options.linear ?? true;
  const intercept = options.intercept ?? true;
  const fixedEffect = options.fixedEffect ?? false;
  const fixedEffectSlope = options.fixedEffectSlope ?? false;
  const slopeIndices = options.fixedEffectSlopeIndices ?? [0];
  const rawX = options.rawX ?? null;
  const rawP = options.rawP ?? 1;
  const nBatchDims = batchLevelCounts.length;
  const totalOneHot = batchLevelCounts.reduce((a, b) => a + b, 0);

  let cols = 0;
  if (linear) cols += B;
  if (intercept) cols += 1;
  if (fixedEffect) cols += totalOneHot;
  if (fixedEffectSlope) cols += slopeIndices.length * totalOneHot;
  if (cols === 0) throw new Error('No components selected for design matrix.');

  const out = new Float64Array(N * cols);
  for (let row = 0; row < N; row++) {
    let c = row * cols;
    if (linear) {
      const bOff = row * B;
      for (let j = 0; j < B; j++) out[c++] = basisX[bOff + j];
    }
    if (intercept) {
      out[c++] = 1;
    }
    if (fixedEffect && nBatchDims > 0 && be) {
      for (let d = 0; d < nBatchDims; d++) {
        const k = batchLevelCounts[d];
        const code = be[row * nBatchDims + d];
        if (code >= 0 && code < k) out[c + code] = 1;
        c += k;
      }
    }
    if (fixedEffectSlope && nBatchDims > 0 && be && rawX) {
      for (let si = 0; si < slopeIndices.length; si++) {
        const xv = rawX[row * rawP + slopeIndices[si]];
        for (let d = 0; d < nBatchDims; d++) {
          const k = batchLevelCounts[d];
          const code = be[row * nBatchDims + d];
          if (code >= 0 && code < k) out[c + code] = xv;
          c += k;
        }
      }
    }
  }
  return { data: out, cols };
}
