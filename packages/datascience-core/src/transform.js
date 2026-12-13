import { missing } from './table.js';

export function unique(headers, proposed) {
  if (!proposed.trim() || proposed.length > 128 || /[\t\r\n]/.test(proposed)) throw new Error('Choose a valid column name.');
  let name = proposed.trim();
  let suffix = 2;
  while (headers.includes(name)) {
    const end = '_' + suffix++;
    name = proposed.trim().slice(0, 128 - end.length) + end;
  }
  return name;
}

export function checkSize(rows, columns) {
  if (rows > 100_000 || columns > 256 || rows * columns > 1_000_000) {
    throw new Error('Result exceeds 100,000 rows, 256 columns or 1 million cells. Reduce the input.');
  }
}

export function column(table, name, numeric = false) {
  const index = table.headers.indexOf(name);
  if (index < 0 || (numeric && !table.columns[index].numeric)) {
    throw new Error('Choose ' + (numeric ? 'a numeric' : 'an available') + ' column for ' + name + '.');
  }
  return index;
}

export function byGroup(table, group, measurement) {
  const i = column(table, group);
  const j = column(table, measurement, true);
  if (i === j) throw new Error('Choose a different group and measurement.');
  const groups = new Map();
  for (const row of table.rows) {
    if (missing(row[i]) || missing(row[j])) continue;
    if (!groups.has(row[i])) groups.set(row[i], []);
    groups.get(row[i]).push(Number(row[j]));
  }
  if (!groups.size) throw new Error('No complete observations.');
  return groups;
}
