import { missing } from '@neurodesk/datascience-core/table';
import { checkSize, column, unique } from '@neurodesk/datascience-core/transform';

export function analyze(left, { leftKey, rightKey, join, literalKeys }, [right]) {
  const a = column(left, leftKey);
  const b = column(right, rightKey);
  const headers = [...left.headers];
  const fields = [];
  right.headers.forEach((name, j) => {
    if (j === b) return;
    fields.push(j);
    headers.push(unique(headers, name));
  });
  const lookup = new Map();
  for (const row of right.rows) {
    if (literalKeys ? !row[b].trim() : missing(row[b])) continue;
    if (!lookup.has(row[b])) lookup.set(row[b], []);
    lookup.get(row[b]).push(row);
  }
  const rows = [];
  const matched = new Set();
  let unpaired = 0;
  let bytes = 0;
  function append(first, second) {
    checkSize(rows.length + 1, headers.length);
    const row = [...first, ...fields.map(j => second?.[j] ?? '')];
    // A single long field can be repeated thousands of times by a many-to-many join.
    for (const value of row) bytes += value.length + 1;
    if (bytes > 16 * 1024 ** 2) throw new Error('Joined data exceed 16 million characters. Check repeated keys.');
    rows.push(row);
  }
  for (const row of left.rows) {
    const matches = lookup.get(row[a]);
    if (!matches) {
      unpaired++;
      if (join !== 'Inner') append(row);
      continue;
    }
    for (const other of matches) {
      matched.add(other);
      append(row, other);
    }
  }
  if (join === 'Full') {
    for (const other of right.rows) {
      if (!matched.has(other)) append(left.headers.map((_, j) => j === a ? other[b] : ''), other);
    }
  }
  return {
    headers, rows,
    stats: { 'Output rows': rows.length, 'Unmatched left': unpaired, 'Unmatched right': right.rows.length - matched.size },
    note: join + ' join on ' + leftKey + ' and ' + rightKey + '. Repeated keys produce every matching pair.',
  };
}
