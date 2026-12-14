import { annotated, measurements } from '@neurodesk/datascience-core/table';
import { centred, dot } from '@neurodesk/datascience-core/statistics';

export function analyze(table, { x, y }) {
  const { data, positions } = measurements(table, [x, y], 2);
  if (data.length < 2) throw new Error('Provide at least two complete pairs.');
  const predictor = centred(data.map(row => row[0]));
  const response = centred(data.map(row => row[1]));
  if (!predictor.squares) throw new Error('Choose a predictor with at least two distinct values.');
  const slope = dot(predictor.deviations, response.deviations) / predictor.squares;
  const intercept = response.mean - slope * predictor.mean;
  const fitted = data.map(([, actual], i) => {
    const predicted = response.mean + slope * predictor.deviations[i];
    return [predicted, actual - predicted];
  });
  const residuals = fitted.map(row => row[1]);
  const error = dot(residuals, residuals);
  const r2 = response.squares === 0 ? null : 1 - error / response.squares;
  return {
    ...annotated(table, ['Fitted', 'Residual'], positions, fitted),
    stats: { Slope: slope, Intercept: intercept, 'R²': r2, 'Complete pairs': data.length },
    details: { rmse: Math.sqrt(error / data.length), excluded: table.rows.length - data.length },
    note: 'Residuals are observed minus fitted values. Incomplete pairs have blank results.',
    plot: { type: 'scatter', x, y, points: data, line: { slope, x: predictor.mean, y: response.mean } },
  };
}
