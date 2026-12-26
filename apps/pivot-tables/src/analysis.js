import { missing } from '@neurodesk/datascience-core/table';
import { describe } from '@neurodesk/datascience-core/statistics';
import { checkSize, column, unique } from '@neurodesk/datascience-core/transform';

export function analyze(table, { group, across, column: value, summary, literalCategories = false }) {
  const i = column(table, group);
  const j = column(table, across);
  const k = column(table, value, summary !== 'Count');
  if (i === j) throw new Error('Choose different row and column categories.');
  const groups = new Map();
  const levels = new Set();
  let excluded = 0;
  let literalExcluded = 0;
  for (const row of table.rows) {
    const groupMissing = literalCategories ? !row[i].trim() : missing(row[i]);
    const acrossMissing = literalCategories ? !row[j].trim() : missing(row[j]);
    const valueMissing = summary === 'Count' && literalCategories && (!table.columns[k].numeric || k === i || k === j)
      ? !row[k].trim()
      : missing(row[k]);
    if (groupMissing || acrossMissing || valueMissing) {
      excluded++;
      if (!literalCategories && ((groupMissing && row[i].trim()) || (acrossMissing && row[j].trim()))) {
        literalExcluded++;
      }
      continue;
    }
    if (!groups.has(row[i])) groups.set(row[i], new Map());
    const cells = groups.get(row[i]);
    levels.add(row[j]);
    checkSize(groups.size, levels.size + 1);
    if (!cells.has(row[j])) cells.set(row[j], []);
    cells.get(row[j]).push(Number(row[k]));
  }
  if (!groups.size) {
    if (literalExcluded > 0) {
      throw new Error(
        'No complete observations. ' + literalExcluded.toLocaleString('en-US') +
        ' rows had NA, N/A, NaN, null or ? in ' + group + ' or ' + across + '; enable literal categories to keep them.',
      );
    }
    throw new Error('No complete observations.');
  }
  const headers = [group];
  for (const level of levels) headers.push(unique(headers, level));
  function aggregate(values) {
    if (!values) return null;
    if (summary === 'Count') return values.length;
    if (summary === 'Sum') return values.reduce((a, b) => a + b, 0);
    const stats = describe(values);
    return { Mean: stats.mean, Median: stats.median, Maximum: stats.max, Minimum: stats.min }[summary];
  }
  const rows = Array.from(groups, ([name, cells]) => [name, ...Array.from(levels, level => aggregate(cells.get(level)))]);
  let note = summary + ' of ' + value + ' by ' + group + ' and ' + across + '. Empty combinations remain blank.';
  if (literalExcluded > 0) {
    note += ' Excluded ' + excluded.toLocaleString('en-US') + ' incomplete rows (' +
      literalExcluded.toLocaleString('en-US') + ' had NA, N/A, NaN, null or ? in ' + group + ' or ' + across +
      '; enable literal categories to keep them).';
  } else if (excluded > 0) {
    note += ' Excluded ' + excluded.toLocaleString('en-US') + ' incomplete ' + (excluded === 1 ? 'row.' : 'rows.');
  }
  return {
    headers,
    rows,
    stats: { Groups: groups.size, Levels: levels.size, Summary: summary, Excluded: excluded },
    note,
  };
}
