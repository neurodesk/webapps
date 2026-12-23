import { missing, numericIndices } from '@neurodesk/datascience-core/table';
import { describe } from '@neurodesk/datascience-core/statistics';

export function analyze(table, { features, method }) {
  const indices = numericIndices(table, features);
  const rows = table.rows.map(row => [...row]);
  let filled = 0;
  for (const i of indices) {
    const values = rows.filter(row => !missing(row[i])).map(row => Number(row[i]));
    const stats = describe(values);
    let replacement = { Mean: stats.mean, Median: stats.median }[method];
    for (const row of rows) {
      if (missing(row[i])) {
        if (replacement != null) {
          row[i] = replacement;
          filled++;
        }
      } else if (method === 'Forward fill') replacement = row[i];
    }
  }
  const gaps = table.columns.map(c => c.missing);
  const total = gaps.reduce((a, b) => a + b, 0);
  return {
    headers: table.headers, rows, stats: { Missing: total, Filled: filled, Remaining: total - filled },
    plot: { type: 'bar', y: 'Missing cells before filling', x: 'Column', labels: table.headers, values: gaps, integer: true },
    details: { table: { headers: ['Column', 'Missing', 'Fraction'], rows: table.headers.map((c, i) => [c, gaps[i], gaps[i] / rows.length]) } },
    note: 'Only selected numeric columns can change. Forward fill leaves leading gaps. Single imputation can understate uncertainty.',
  };
}
