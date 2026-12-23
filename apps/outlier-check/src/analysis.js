import { annotated, measurements } from '@neurodesk/datascience-core/table';
import { describe } from '@neurodesk/datascience-core/statistics';

export function analyze(table, { column, factor }) {
  if (!(Number.isFinite(factor) && factor >= 0 && factor <= 20)) throw new Error('Use a multiplier from 0 to 20.');
  const { positions, data } = measurements(table, [column]);
  const values = data.map(row => row[0]);
  if (values.length < 4) throw new Error('Choose a column with at least four values.');
  const { q1, median, q3 } = describe(values);
  const distance = factor * (q3 - q1);
  const low = q1 - distance;
  const high = q3 + distance;
  const flags = values.map(value => value < low ? 'Low' : value > high ? 'High' : 'Within');
  return {
    ...annotated(table, ['Flag'], positions, flags.map(flag => [flag])),
    stats: { Flagged: flags.filter(flag => flag !== 'Within').length, 'Low fence': low, 'High fence': high, Missing: table.rows.length - data.length },
    details: { q1, median, q3, iqr: q3 - q1 },
    note: 'Blank flags indicate missing values. Points outside the fences are highlighted.',
    plot: {
      type: 'scatter', x: 'Input row', y: column, limits: [low, high],
      labels: ['Within', 'Flagged'], integerX: true, xRange: [1, table.rows.length],
      points: values.map((value, i) => [positions[i] + 1, value, flags[i] === 'Within' ? 0 : 1, positions[i] + 1]),
    },
  };
}
