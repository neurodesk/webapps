/**
 * Data scalers matching PCNtoolkit v1.4.1 (pcntoolkit/math_functions/scaler.py).
 */

export class StandardScaler {
  constructor() {
    this.type = 'standardize';
    this.mean = 0;
    this.std = 1;
    this.min = 0;
    this.max = 0;
    this.isFitted = false;
  }

  /** @param {Float64Array | number[]} x */
  fit(x) {
    const n = x.length;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = x[i];
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const mean = sum / n;
    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const d = x[i] - mean;
      varSum += d * d;
    }
    // Population std (ddof=0), matching np.std(X, axis=0)
    this.mean = mean;
    this.std = Math.sqrt(varSum / n);
    this.min = min;
    this.max = max;
    this.isFitted = true;
    return this;
  }

  /** @param {Float64Array | number[]} x */
  transform(x) {
    if (!this.isFitted) throw new Error('StandardScaler is not fitted.');
    const out = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      out[i] = (x[i] - this.mean) / this.std;
    }
    return out;
  }

  /** @param {Float64Array | number[]} x */
  inverseTransform(x) {
    if (!this.isFitted) throw new Error('StandardScaler is not fitted.');
    const out = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      out[i] = x[i] * this.std + this.mean;
    }
    return out;
  }

  toJSON() {
    return {
      scaler_type: 'standardize',
      mean: this.mean,
      std: this.std,
      min: this.min,
      max: this.max,
    };
  }
}

export class MinMaxScaler {
  constructor() {
    this.type = 'minmax';
    this.min = 0;
    this.max = 1;
    this.isFitted = false;
  }

  /** @param {Float64Array | number[]} x */
  fit(x) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const epsilon = 1e-10;
    this.min = min - epsilon;
    this.max = max + epsilon;
    this.isFitted = true;
    return this;
  }

  /** @param {Float64Array | number[]} x */
  transform(x) {
    if (!this.isFitted) throw new Error('MinMaxScaler is not fitted.');
    const range = this.max - this.min;
    const out = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      out[i] = (x[i] - this.min) / range;
    }
    return out;
  }

  /** @param {Float64Array | number[]} x */
  inverseTransform(x) {
    if (!this.isFitted) throw new Error('MinMaxScaler is not fitted.');
    const range = this.max - this.min;
    const out = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
      out[i] = x[i] * range + this.min;
    }
    return out;
  }

  toJSON() {
    return {
      scaler_type: 'minmax',
      min: this.min,
      max: this.max,
    };
  }
}

export class IdentityScaler {
  constructor() {
    this.type = 'id';
    this.min = 0;
    this.max = 0;
    this.isFitted = false;
  }

  /** @param {Float64Array | number[]} x */
  fit(x) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    this.min = min;
    this.max = max;
    this.isFitted = true;
    return this;
  }

  /** @param {Float64Array | number[]} x */
  transform(x) {
    return Float64Array.from(x);
  }

  /** @param {Float64Array | number[]} x */
  inverseTransform(x) {
    return Float64Array.from(x);
  }

  toJSON() {
    return {
      scaler_type: 'id',
      min: this.min,
      max: this.max,
    };
  }
}

/**
 * Create a scaler by PCNtoolkit name.
 * @param {'standardize' | 'minmax' | 'id' | 'none'} type
 */
export function createScaler(type = 'standardize') {
  if (type === 'standardize') return new StandardScaler();
  if (type === 'minmax') return new MinMaxScaler();
  if (type === 'id' || type === 'none') return new IdentityScaler();
  throw new Error(`Unknown scaler type: ${type}`);
}
