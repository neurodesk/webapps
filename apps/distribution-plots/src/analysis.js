import { byGroup } from '@neurodesk/datascience-core/transform';
import { describe } from '@neurodesk/datascience-core/statistics';
import { sample } from '@neurodesk/datascience-core/plot-data';

export function analyze(table, { group, column, style }) {
  const groups = byGroup(table, group, column);
  if (groups.size > 20) throw new Error('Choose a grouping variable with up to 20 levels.');
  const rows = [];
  const series = [];
  for (const [name, values] of groups) {
    const stats = describe(values);
    const { min, q1, median, q3, max, sd } = stats;
    rows.push([name, values.length, min, q1, median, q3, max]);
    const density = [];
    if (sd && (style === 'Raincloud' || style === 'Violin')) {
      const bandwidth = 1.06 * sd * values.length ** -0.2;
      for (let i = 0; i <= 64; i++) {
        const y = min + (max - min) * i / 64;
        const weight = values.reduce((sum, v) => sum + Math.exp(-0.5 * ((v - y) / bandwidth) ** 2), 0);
        density.push([y, weight]);
      }
    }
    series.push({ name, count: values.length, ...stats, density, points: sample(values, 200).sort((a, b) => a - b) });
  }
  return { headers: [group, 'n', 'minimum', 'q1', 'median', 'q3', 'maximum'], rows,
    stats: { Groups: groups.size, Observations: rows.reduce((n, row) => n + row[1], 0) },
    plot: { type: 'distribution', style, series, x: group, y: column },
    note: 'Whiskers span the data range. Densities use a Gaussian kernel and normal-reference bandwidth. Up to 200 points per group are drawn.' };
}
