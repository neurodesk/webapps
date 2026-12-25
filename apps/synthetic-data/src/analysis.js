import { randomStream, normal } from '@neurodesk/datascience-core/random';
import { plotPoints } from '@neurodesk/datascience-core/plot-data';
import { describe } from '@neurodesk/datascience-core/statistics';
import { missing } from '@neurodesk/datascience-core/table';

function summaryRow(source, name, values) {
  let stats;
  try {
    stats = describe(values);
  } catch {
    stats = { mean: null, sd: null, min: null, median: null, max: null };
  }
  return [source, name, values.length, stats.mean, stats.sd, stats.min, stats.median, stats.max];
}

function buildComparisonTable(table, generatedRows) {
  if (!table.rows.length) return null;
  const rows = [
    summaryRow('Generated', 'x', generatedRows.map(row => row[2])),
    summaryRow('Generated', 'y', generatedRows.map(row => row[3])),
  ];
  const columns = table.columns ?? [];
  for (let j = 0; j < columns.length; j++) {
    if (!columns[j].numeric) continue;
    const values = [];
    for (const row of table.rows) {
      if (!missing(row[j])) values.push(Number(row[j]));
    }
    rows.push(summaryRow('Reference', columns[j].name, values));
  }
  return {
    headers: ['Source', 'Column', 'Complete', 'Mean', 'SD', 'Min', 'Median', 'Max'],
    rows,
  };
}

export function analyze(table, { rows: count, rho, shift, seed }) {
  const random = randomStream(seed);
  const rows = Array.from({ length: count }, (_, i) => {
    const group = i % 2;
    const x = normal(random);
    const y = rho * x + Math.sqrt(1 - rho ** 2) * normal(random);
    return [i + 1, group ? 'B' : 'A', x + group * shift, y + group * shift];
  });
  const comparison = buildComparisonTable(table, rows);
  const details = comparison ? { table: comparison } : undefined;
  const note = comparison
    ? 'Simulated measurements for teaching and testing only. The reference table does not influence generation; the CSV exports only the generated rows, and the summary table compares numeric distributions.'
    : 'Simulated measurements for teaching and testing only. The reference table does not influence generation.';
  return {
    headers: ['id', 'group', 'x', 'y'],
    rows,
    stats: { Rows: count, Seed: seed, 'Within-group ρ': rho, 'Reference rows': table.rows.length },
    details,
    plot: { ...plotPoints(rows.map(([, group, x, y]) => [x, y, Number(group === 'B')]), 'x', 'y'), labels: ['A', 'B'] },
    note,
  };
}
