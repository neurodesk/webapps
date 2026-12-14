import { parse } from 'csv-parse/browser/esm/sync';
import { isDecimal } from '@neurodesk/genomics-core/tables';

const MAX_ROWS = 100_000;
const MAX_COLUMNS = 256;
const MAX_CELLS = 1_000_000;

export function missing(cell) {
  return /^(?:na|n\/a|null|nan)?$/i.test(cell.trim());
}

function describe(headers, rows) {
  return headers.map((name, index) => {
    const values = new Set();
    let numeric = true;
    let absent = 0;
    for (const row of rows) {
      const value = row[index];
      if (missing(value)) {
        absent++;
        continue;
      }
      values.add(value);
      if (!isDecimal(value) || !Number.isFinite(Number(value))) numeric = false;
    }
    const identifier = /(?:^|[\s._-])id$/i.test(name) || /[a-z](?:ID|Id)$/.test(name) ||
      /^(?:index|(?:patient|subject|sample|record|user|row)id)$/i.test(name) ||
      (numeric && [...values].some(value => /^0\d+$/.test(value.trim())));
    return { name, numeric: numeric && values.size > 0, identifier, distinct: values.size, missing: absent };
  });
}

export async function readTable(file) {
  if (file.size > 16 * 1024 * 1024) throw new Error('Choose a CSV or TSV file up to 16 MiB.');
  if (!/\.(csv|tsv)$/i.test(file.name)) throw new Error('Choose a file ending in .csv or .tsv.');
  const bytes = await file.arrayBuffer();
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Cannot decode this table. Save it as UTF-8 CSV or TSV and try again.');
  }
  try {
    return parseTable(text, /\.tsv$/i.test(file.name) ? '\t' : ',');
  } catch (error) {
    if (error.code?.includes('QUOTE')) {
      throw new Error('Check quotes near line ' + error.lines + '. Double any quotes inside a quoted field.');
    }
    throw error;
  }
}

export function parseTable(text, delimiter = ',') {
  if (text.includes('\0')) throw new Error('Use UTF-8 text without binary characters.');
  let records = 0;
  let width;
  const [first, ...rows] = parse(text, {
    bom: true,
    delimiter,
    record_delimiter: ['\r\n', '\n', '\r'],
    relax_quotes: delimiter === '\t',
    raw: true,
    relax_column_count: true,
    max_record_size: 128 * 1024,
    on_record({ record: row, raw }, context) {
      // A blank line in a single-variable series is a missing observation.
      if (width !== 1 && row.length === 1 && !raw.trim()) return null;
      width ??= row.length;
      if (row.length !== width) throw new Error('Expected ' + width + ' fields on line ' + context.lines + '.');
      if (row.length > MAX_COLUMNS) throw new Error('Choose at most 256 columns.');
      if (records > MAX_ROWS || records * row.length > MAX_CELLS) {
        throw new Error('Use at most 100,000 rows and 1 million cells.');
      }
      records++;
      return row;
    },
  });
  if (!rows.length) throw new Error('Include a header and at least one data row.');
  const headers = first.map(name => name.trim());
  if (headers.some(name => !name || name.length > 128 || /[\r\n\t]/.test(name))) {
    throw new Error('Use single-line column names of 1–128 characters.');
  }
  if (new Set(headers).size !== headers.length) throw new Error('Column names must be unique.');
  return { headers, rows, columns: describe(headers, rows) };
}

export function preview({ headers, rows }) {
  // Keep wide tables and long free text from dominating the browser DOM.
  const limit = Math.min(100, Math.floor(4000 / headers.length));
  return {
    headers,
    count: rows.length,
    rows: rows.slice(0, limit).map(row => row.map(cell =>
      typeof cell === 'string' && cell.length > 180 ? cell.slice(0, 180) + '…' : cell)),
  };
}

// Resolve the same defaults for the browser controls and automation. Keep strings
// until a method selects a column, so IDs and leading zeros survive the round trip.
export function defaultsFor(columns, schema, requested = {}) {
  const numbers = columns.filter(column => column.numeric && !column.identifier).map(column => column.name);
  const params = {};
  for (const [key, field] of Object.entries(schema)) {
    if (requested[key] !== undefined) params[key] = requested[key];
    else if (field.default !== undefined) params[key] = field.default;
    else if (key === 'features') params[key] = numbers.slice(0, field.maximum ?? 32);
    else if (key === 'group') {
      const candidates = columns.filter(column => column.distinct && column.name !== requested.column);
      // Prefer a categorical variable and leave a numeric measurement available.
      function score(column) {
        if (column.identifier) return 2;
        if (!column.numeric) return 0;
        return numbers.length === 1 ? 3 : 1;
      }
      params.group = candidates.sort((a, b) => score(a) - score(b) || a.distinct - b.distinct)[0]?.name;
    } else {
      params[key] = numbers.find(name => name !== params.group && name !== params.x && name !== requested.y);
    }
  }
  return params;
}

export function numericIndices(table, names, minimum = 1) {
  if (!Array.isArray(names) || names.length < minimum || names.some(name => !name)) {
    throw new Error(minimum === 1 ? 'Choose a numeric column.' : 'Choose at least two numeric columns.');
  }
  if (names.length > 32) throw new Error('Select at most 32 numeric columns.');
  if (new Set(names).size !== names.length) throw new Error('Choose different columns.');
  return names.map(name => {
    const index = table.headers.indexOf(name);
    if (!table.columns[index]?.numeric) throw new Error('Expected a numeric column named “' + name + '”.');
    return index;
  });
}

export function measurements(table, names, minimum = 1) {
  const indices = numericIndices(table, names, minimum);
  const positions = [];
  const data = [];
  table.rows.forEach((row, i) => {
    if (indices.some(j => missing(row[j]))) return;
    positions.push(i);
    data.push(indices.map(j => Number(row[j])));
  });
  if (!data.length) throw new Error('No complete observations for these columns.');
  return { positions, data };
}

// Keep original row order, including incomplete records, even after listwise deletion.
export function annotated(table, labels, positions, values) {
  const headers = [...table.headers];
  const names = labels.map(label => {
    let name = label;
    while (headers.includes(name)) name = '_' + name;
    headers.push(name);
    return name;
  });
  const blank = labels.map(() => null);
  let current = 0;
  const rows = table.rows.map((row, i) => [
    ...(positions[current] === i ? values[current++] : blank), ...row,
  ]);
  return { headers: [...names, ...table.headers], rows };
}
