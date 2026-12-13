import { measurements, annotated } from '@neurodesk/datascience-core/table';
import { scaledColumns, principalAxes } from '@neurodesk/datascience-core/statistics';

export function analyze(table, { features, standardize }) {
  const { data, positions } = measurements(table, features, 2);
  if (data.length < 3) throw new Error('At least three complete rows are needed for two components.');
  const columns = scaledColumns(data, features, standardize);
  const axes = principalAxes(columns);
  const total = axes.reduce((sum, axis) => sum + axis.value, 0);
  if (!total || !Number.isFinite(total)) throw new Error('Choose measurements with finite, nonzero variance.');
  const shares = axes.map(axis => axis.value / total);
  const points = data.map((_, i) => axes.slice(0, 2).map(axis =>
    columns.reduce((score, column, j) => score + axis.vector[j] * column.values[i], 0)));
  const weights = columns.map(({ name, mean, scale }, j) => [name, mean, scale, axes[0].vector[j], axes[1].vector[j]]);
  return {
    ...annotated(table, ['PC1', 'PC2'], positions, points),
    stats: {
      'PC1 variance': (100 * shares[0]).toFixed(2) + '%',
      'PC2 variance': (100 * shares[1]).toFixed(2) + '%',
      'Complete rows': points.length,
      Excluded: table.rows.length - points.length,
    },
    details: {
      varianceFractions: shares,
      table: { headers: ['Feature', 'Mean', 'Divisor', 'PC1 weight', 'PC2 weight'], rows: weights },
    },
    note: 'The axis weights apply to centred measurements after division by the listed scale.',
    plot: { type: 'scatter', x: 'PC1', y: 'PC2', points },
  };
}
