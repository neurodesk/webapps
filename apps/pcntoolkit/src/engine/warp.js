/**
 * Likelihood warping functions matching PCNtoolkit v1.4.1 (pcntoolkit/math_functions/warp.py).
 */

export class WarpSinhArcsinh {
  constructor() {
    this.name = 'WarpSinhArcsinh';
    this.nParams = 2;
  }

  /**
   * Extract (a, b) from param = [epsilon, log(b)], where a = -epsilon * b.
   * @param {ArrayLike<number>} param
   */
  _getParams(param) {
    const epsilon = param[0];
    const b = Math.exp(param[1]);
    const a = -epsilon * b;
    return { a, b };
  }

  /**
   * Forward warp: y = sinh(b * asinh(x) - a).
   * @param {Float64Array} x
   * @param {ArrayLike<number>} param
   * @returns {Float64Array}
   */
  f(x, param) {
    const { a, b } = this._getParams(param);
    const out = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      out[i] = Math.sinh(b * Math.asinh(x[i]) - a);
    }
    return out;
  }

  /**
   * Inverse warp: x = sinh((asinh(y) + a) / b).
   * @param {Float64Array} y
   * @param {ArrayLike<number>} param
   * @returns {Float64Array}
   */
  invf(y, param) {
    const { a, b } = this._getParams(param);
    const invB = 1 / b;
    const out = new Float64Array(y.length);
    for (let i = 0; i < y.length; i++) {
      out[i] = Math.sinh((Math.asinh(y[i]) + a) * invB);
    }
    return out;
  }

  /**
   * Derivative dw/dx = b * cosh(b * asinh(x) - a) / sqrt(1 + x^2).
   * @param {Float64Array} x
   * @param {ArrayLike<number>} param
   * @returns {Float64Array}
   */
  df(x, param) {
    const { a, b } = this._getParams(param);
    const out = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      out[i] = (b * Math.cosh(b * Math.asinh(xi) - a)) / Math.sqrt(1 + xi * xi);
    }
    return out;
  }
}

/**
 * Create a warp instance by PCNtoolkit name.
 * @param {string | null | undefined} warpName
 * @returns {WarpSinhArcsinh | null}
 */
export function createWarp(warpName) {
  if (!warpName || warpName === 'none') return null;
  if (warpName.toLowerCase() === 'warpsinharcsinh') return new WarpSinhArcsinh();
  throw new Error(`Unsupported warp function: ${warpName}`);
}
