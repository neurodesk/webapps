import { measurements } from '@neurodesk/datascience-core/table';
import { centred, dot } from '@neurodesk/datascience-core/statistics';

function ranks(values) {
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
  const result = new Array(values.length);
  for (let i = 0; i < order.length;) {
    let end = i + 1;
    while (end < order.length && values[order[end]] === values[order[i]]) end++;
    const rank = (i + 1 + end) / 2;
    while (i < end) result[order[i++]] = rank;
  }
  return result;
}

export function analyze(table, { features, method }) {
  const { data } = measurements(table, features, 2);
  if (data.length < 2) throw new Error('At least two complete observations are needed.');
  const normalized = features.map((_, j) => {
    const values = data.map(row => row[j]);
    const { deviations, squares } = centred(method === 'Spearman' ? ranks(values) : values);
    return squares ? deviations.map(value => value / Math.sqrt(squares)) : null;
  });
  const matrix = normalized.map((x, i) => normalized.map((y, j) => {
    if (!x || !y) return null;
    if (i === j) return 1;
    return Math.min(1, Math.max(-1, dot(x, y)));
  }));
  let label = 'Feature';
  while (features.includes(label)) label = '_' + label;
  return {
    headers: [label, ...features],
    rows: matrix.map((row, i) => [features[i], ...row]),
    stats: { Method: method, 'Complete rows': data.length, Excluded: table.rows.length - data.length, Constants: normalized.filter(x => !x).length },
    note: 'Constant columns have undefined correlations. Every pair uses the same complete rows.',
    plot: { type: 'matrix', features, matrix },
  };
}
