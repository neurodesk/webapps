import { missing } from '@neurodesk/datascience-core/table';
import { column, unique, checkSize } from '@neurodesk/datascience-core/transform';

const DECIMAL_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const INTEGER_TEXT = /^[+-]?\d+$/;
const LEADING_ZERO = /^[+-]?0\d+$/;

function isSafeNumericText(text) {
  if (!text || LEADING_ZERO.test(text) || !DECIMAL_TEXT.test(text)) return false;
  const num = Number(text);
  if (!Number.isFinite(num)) return false;
  if (INTEGER_TEXT.test(text) && !Number.isSafeInteger(num)) return false;
  return true;
}

export function analyze(table, p) {
  const i = column(table, p.column);
  const columnMeta = table.columns[i];
  const numeric = columnMeta.numeric;
  const ordered = ['Greater than', 'Less than'].includes(p.filter);
  const valueText = p.value.trim();
  const numericEquals = numeric && !columnMeta.identifier && isSafeNumericText(valueText);
  const numericValue = numericEquals ? Number(valueText) : NaN;
  if (ordered && (!numeric || !valueText || !Number.isFinite(Number(valueText)))) {
    throw new Error('Choose a numeric filter column and enter a numeric threshold.');
  }
  const headers = [...table.headers];
  if (p.rename.trim()) {
    headers[i] = unique(headers.filter((_, j) => j !== i), p.rename);
  }
  let rows = table.rows.filter(row => {
    if (p.filter === 'All') return true;
    if (p.filter === 'Equals') {
      if (numericEquals) {
        if (missing(row[i])) return false;
        const cell = row[i].trim();
        if (!isSafeNumericText(cell)) return cell === valueText;
        return Number(cell) === numericValue;
      }
      return row[i].trim() === valueText;
    }
    if (missing(row[i])) return false;
    if (p.filter === 'Present') return true;
    return p.filter === 'Greater than' ? Number(row[i]) > Number(valueText) : Number(row[i]) < Number(valueText);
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
