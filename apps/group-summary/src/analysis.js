import { missing, numericIndices } from '@neurodesk/datascience-core/table';
import { describe } from '@neurodesk/datascience-core/statistics';

export function analyze(table, { group, column }) {
  const i = table.headers.indexOf(group);
  if (i < 0) throw new Error('Choose a grouping column.');
  const [j] = numericIndices(table, [column]);
  if (i === j) throw new Error('Use different columns for the group and the measurement.');
  const groups = new Map();
  let skipped = 0;
  for (const row of table.rows) {
    const key = row[i];
    if (missing(key)) {
      skipped++;
      continue;
    }
    if (!groups.has(key)) groups.set(key, { values: [], absent: 0 });
    const bucket = groups.get(key);
    if (missing(row[j])) bucket.absent++;
    else bucket.values.push(Number(row[j]));
  }
  if (!groups.size) throw new Error('The grouping column contains only missing values.');
  const rows = Array.from(groups, ([label, { values, absent }]) => {
    const { mean, sd, min, q1, median, q3, max } = describe(values);
    return [label, values.length, absent, mean, sd, min, q1, median, q3, max];
  });
  return {
    headers: ['Group', 'Valid', 'Missing', 'Mean', 'Sample SD', 'Min', 'Q1', 'Median', 'Q3', 'Max'],
    rows,
    stats: { Groups: groups.size, 'Rows grouped': table.rows.length - skipped, 'No group': skipped },
    note: 'Summary of ' + column + ' by ' + group + '. Sample SD needs at least two values.',
  };
}
