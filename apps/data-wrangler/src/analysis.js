import { missing } from '@neurodesk/datascience-core/table';
import { column, unique, checkSize } from '@neurodesk/datascience-core/transform';

export function analyze(table, p) {
  const i = column(table, p.column);
  const numeric = table.columns[i].numeric;
  const ordered = ['Greater than', 'Less than'].includes(p.filter);
  if (ordered && (!numeric || !p.value.trim() || !Number.isFinite(Number(p.value)))) {
    throw new Error('Choose a numeric filter column and enter a numeric threshold.');
  }
  const headers = [...table.headers];
  if (p.rename.trim()) {
    headers[i] = unique(headers.filter((_, j) => j !== i), p.rename);
  }
  let rows = table.rows.filter(row => {
    if (p.filter === 'All') return true;
    if (p.filter === 'Equals') return row[i] === p.value;
    if (missing(row[i])) return false;
    if (p.filter === 'Present') return true;
    return p.filter === 'Greater than' ? Number(row[i]) > Number(p.value) : Number(row[i]) < Number(p.value);
  });
  if (p.sort !== 'Original') {
    const sign = p.sort === 'Ascending' ? 1 : -1;
    rows.sort((a, b) => {
      if (missing(a[i]) || missing(b[i])) return Number(missing(a[i])) - Number(missing(b[i]));
      return sign * (numeric ? Number(a[i]) - Number(b[i]) : a[i].localeCompare(b[i], 'en'));
    });
  }
  let skipped = 0;
  if (p.calculate !== 'None') {
    column(table, p.column, true);
    const j = column(table, p.operand, true);
    headers.push(unique(headers, p.newName));
    checkSize(rows.length, headers.length);
    rows = rows.map(row => {
      const a = Number(row[i]);
      const b = Number(row[j]);
      if (missing(row[i]) || missing(row[j]) || (p.calculate === 'Divide' && !b)) {
        skipped++;
        return [...row, null];
      }
      const value = { Add: a + b, Subtract: a - b, Multiply: a * b, Divide: a / b }[p.calculate];
      return [...row, value];
    });
  }
  return { headers, rows, stats: { Kept: rows.length, Filtered: table.rows.length - rows.length, 'Blank results': skipped },
    note: 'Missing operands and division by zero produce blank cells. Missing sort keys come last.' };
}
