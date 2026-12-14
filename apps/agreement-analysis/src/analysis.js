import { measurements } from '@neurodesk/datascience-core/table';
import { centred } from '@neurodesk/datascience-core/statistics';
import { plotPoints } from '@neurodesk/datascience-core/plot-data';

export function analyze(table, { x, y }) {
  const { data, positions } = measurements(table, [x, y], 2);
  if (data.length < 2) throw new Error('Use at least two complete pairs.');
  const { mean, sd } = centred(data.map(([a, b]) => a - b));
  const limits = [mean - 1.96 * sd, mean, mean + 1.96 * sd];
  const rows = data.map(([a, b], i) => [positions[i] + 1, a / 2 + b / 2, a - b, ...limits]);
  const plot = plotPoints(rows.map(r => r.slice(1, 3)), 'Pair mean', x + ' − ' + y);
  return {
    headers: ['record', 'mean', 'difference', 'lower_limit', 'bias', 'upper_limit'], rows, plot: { ...plot, limits },
    stats: { Pairs: data.length, Bias: mean, Lower: limits[0], Upper: limits[2] },
    note: 'Limits assume approximately normal, independent differences with stable variance. They are not confidence intervals.',
  };
}
