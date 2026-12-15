import { measurements } from '@neurodesk/datascience-core/table';
import { describe } from '@neurodesk/datascience-core/statistics';

export function analyze(table, { column, bins }) {
  if (!Number.isInteger(bins) || bins < 0 || bins > 100) throw new Error('Use 0 to 100 bins.');
  const values = measurements(table, [column]).data.map(row => row[0]);
  const { min, max, median, mean } = describe(values);
  const n = min === max ? 1 : bins || Math.ceil(1 + Math.log2(values.length));
  const edges = Array.from({ length: n + 1 }, (_, i) => i === n ? max : min + (max - min) * (i / n));
  if (n > 1 && new Set(edges).size !== edges.length) throw new Error('Reduce the bin count for this narrow range.');
  const counts = Array(n).fill(0);
  for (const value of values) {
    // Compare to the actual exported edges, including at floating-point boundaries.
    let index = 0;
    while (index + 1 < n && value >= edges[index + 1]) index++;
    counts[index]++;
  }
  return {
    headers: ['Lower', 'Upper', 'Count', 'Fraction'],
    rows: counts.map((count, i) => [edges[i], edges[i + 1], count, count / values.length]),
    stats: { Observations: values.length, Missing: table.rows.length - values.length, Mean: mean, Median: median },
    note: 'Each bin includes its lower edge. The last bin also includes its upper edge.',
    plot: { type: 'histogram', x: column, y: 'Count', counts, edges },
  };
}
