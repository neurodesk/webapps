import { symmetricEigen } from '@neurodesk/genomics-core/expression';

export function mean(values) {
  let sum = 0;
  const origin = values[0];
  for (const value of values) sum += value - origin;
  return origin + sum / values.length;
}

export function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

export function centred(values) {
  const centre = mean(values);
  const deviations = values.map(value => value - centre);
  const squares = dot(deviations, deviations);
  if (!Number.isFinite(squares) || (squares === 0 && deviations.some(value => value !== 0))) {
    throw new Error('Values are outside the supported numeric range. Rescale the measurements.');
  }
  const sd = values.length > 1 ? Math.sqrt(squares / (values.length - 1)) : null;
  return { mean: centre, deviations, squares, sd };
}

export function describe(values) {
  if (!values.length) return { mean: null, sd: null, min: null, q1: null, median: null, q3: null, max: null };
  const { mean, sd } = centred(values);
  const sorted = [...values].sort((a, b) => a - b);
  // Hyndman and Fan type 7, using zero-based positions.
  function quantile(p) {
    const position = (sorted.length - 1) * p;
    const lo = Math.floor(position);
    return sorted[lo] + (position - lo) * (sorted[Math.ceil(position)] - sorted[lo]);
  }
  return { mean, sd, min: sorted[0], q1: quantile(0.25), median: quantile(0.5), q3: quantile(0.75), max: sorted.at(-1) };
}

export function scaledColumns(data, features, standardize) {
  if (data.length < 2) throw new Error('At least two complete rows are needed.');
  return features.map((name, j) => {
    const { mean, deviations, sd } = centred(data.map(row => row[j]));
    const scale = standardize && sd ? sd : 1;
    return { name, mean, scale, values: deviations.map(value => value / scale) };
  });
}

export function principalAxes(columns) {
  const n = columns.length;
  const matrix = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const x = columns[i].values;
    for (let j = 0; j <= i; j++) {
      const covariance = dot(x, columns[j].values) / (x.length - 1);
      matrix[i * n + j] = matrix[j * n + i] = covariance;
    }
  }
  return symmetricEigen(matrix, n);
}
