import { parse } from 'csv-parse/browser/esm/sync';
import { isDecimal } from '@neurodesk/genomics-core/tables';

const MAX_ROWS = 100_000;
const MAX_COLUMNS = 256;
const MAX_CELLS = 1_000_000;

const ROW_NUMBER_NAME = /^(?:index|row[\s._-]?(?:names?|num(?:ber)?|no|index|id)|unnamed:\s*\d+)$/i;
const IDENTIFIER_NAME = /^(?:index|row[\s._-]?(?:names?|num(?:ber)?|no|index)|unnamed:\s*\d+|(?:patient|subject|sample|record|user|row)id)$/i;
const INTEGER_TEXT = /^[+-]?\d+$/;
const SCIENTIFIC_INTEGER = /^[+-]?\d+e[+-]?\d+$/i;
const COMMA_DECIMAL = /^[+-]?(?:\d+,\d*|,\d+)(?:e[+-]?\d+)?$/i;
const EU_THOUSANDS_WITH_DECIMAL = /^[+-]?\d{1,3}(?:\.\d{3})+,\d+$/;
const EU_MULTI_THOUSANDS = /^[+-]?\d{1,3}(?:\.\d{3}){2,}$/;
const EU_SINGLE_THOUSANDS = /^[+-]?[1-9]\d{0,2}\.\d{3}$/;
const DOT_DECIMAL = /^[+-]?(?:\d+\.\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function isIdentifierName(name) {
  return /(?:^|[\s._-])id$/i.test(name)
    || /[a-z](?:ID|Id)$/.test(name)
    || IDENTIFIER_NAME.test(name);
}

export function missing(cell) {
  return /^(?:na|n\/a|null|nan|\?)?$/i.test(cell.trim());
}

function isRowSequence(rows, index) {
  if (rows.length < 2) return false;
  const firstText = rows[0][index].trim();
  if (!INTEGER_TEXT.test(firstText)) return false;
  const start = Number(firstText);
  if (start !== 0 && start !== 1) return false;
  for (let i = 1; i < rows.length; i++) {
    const text = rows[i][index].trim();
    if (!INTEGER_TEXT.test(text) || Number(text) !== start + i) return false;
  }
  return true;
}

function describe(headers, rows, blankIndices = new Set(), forcedText = new Set()) {
  return headers.map((name, index) => {
    const values = new Set();
    let numeric = !forcedText.has(index);
    let numericCount = 0;
    let nonNumericCount = 0;
    let absent = 0;
    let nonBlank = 0;
    for (const row of rows) {
      const value = row[index];
      if (value.trim() !== '') nonBlank++;
      if (missing(value)) {
        absent++;
        continue;
      }
      values.add(value);
      if (!forcedText.has(index) && isDecimal(value) && Number.isFinite(Number(value))) {
        numericCount++;
      } else {
        numeric = false;
        nonNumericCount++;
      }
    }
    const present = rows.length - absent;
    const isNumeric = numeric && values.size > 0;
    const generatedHeader = blankIndices.has(index);
    const blankRowSequence = generatedHeader && isNumeric && absent === 0 && isRowSequence(rows, index);
    const rowNumber = ROW_NUMBER_NAME.test(name) || blankRowSequence;
    const uniqueRank = /^rank$/i.test(name) && isNumeric && absent === 0 && values.size === rows.length && rows.length >= 2;
    const identifier = isIdentifierName(name) ||
      uniqueRank ||
      (isNumeric && [...values].some(value => /^0\d+$/.test(value.trim()))) ||
      blankRowSequence;
    const mostlyNumeric = !forcedText.has(index) && !isNumeric && numericCount > 0 && nonNumericCount > 0 && numericCount >= nonNumericCount * 4;
    return {
      name,
      numeric: isNumeric,
      identifier,
      rowNumber,
      generatedHeader,
      distinct: values.size,
      missing: absent,
      present,
      nonBlank,
      nonNumeric: nonNumericCount,
      mostlyNumeric,
    };
  });
}

function sampleRecords(text, limit = 6) {
  const records = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length && records.length < limit; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else quoted = false;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === '\r' || ch === '\n') {
      const line = text.slice(start, i);
      if (line.trim()) records.push(line);
      if (ch === '\r' && text[i + 1] === '\n') i++;
      start = i + 1;
    }
  }
  if (records.length < limit && start < text.length) {
    const tail = text.slice(start);
    if (tail.trim()) records.push(tail);
  }
  return records;
}

function countUnquoted(line, target) {
  let count = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') i++;
        else quoted = false;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === target) {
      count++;
    }
  }
  return count;
}

export function detectDelimiter(text, fallback = ',') {
  if (fallback !== ',') return fallback;
  const clean = text.startsWith('\ufeff') ? text.slice(1) : text;
  const [header, ...data] = sampleRecords(clean, 6);
  if (!header) return ',';
  const hc = countUnquoted(header, ',');
  const hs = countUnquoted(header, ';');
  const ht = countUnquoted(header, '\t');
  if (hs > 0 && hc === 0) {
    if (!data.length || data.some(line => countUnquoted(line, ';') > 0)) return ';';
  }
  if (hs > 0 && hc > 0 && data.length > 0) {
    if (data.every(line => countUnquoted(line, ';') === hs) && !data.every(line => countUnquoted(line, ',') === hc)) {
      return ';';
    }
  }
  if (ht > 0 && hc === 0 && hs === 0 && data.length > 0 && data.every(line => countUnquoted(line, '\t') === ht)) {
    return '\t';
  }
  return ',';
}

function normalizeEuropeanNumbers(headers, rows) {
  const columnCount = headers.length;
  const kinds = new Array(columnCount).fill('other');
  let fileUsesCommaDecimals = false;
  let fileUsesDotDecimals = false;

  for (let j = 0; j < columnCount; j++) {
    if (isIdentifierName(headers[j])) continue;
    let hasCommaDec = false;
    let hasEuThousandsDec = false;
    let hasMultiThousands = false;
    let hasSingleThousands = false;
    let hasNonThousandsDot = false;
    let allCommaCompatible = true;
    let allDotCompatible = true;
    let present = 0;

    for (const row of rows) {
      const cell = row[j];
      if (missing(cell)) continue;
      present++;
      const t = cell.trim();
      if (INTEGER_TEXT.test(t) || (SCIENTIFIC_INTEGER.test(t) && Number.isFinite(Number(t)))) continue;
      if (EU_THOUSANDS_WITH_DECIMAL.test(t)) {
        hasEuThousandsDec = true;
        allDotCompatible = false;
        continue;
      }
      if (COMMA_DECIMAL.test(t) && Number.isFinite(Number(t.replace(',', '.')))) {
        hasCommaDec = true;
        allDotCompatible = false;
        continue;
      }
      if (EU_MULTI_THOUSANDS.test(t)) {
        hasMultiThousands = true;
        allDotCompatible = false;
        continue;
      }
      if (EU_SINGLE_THOUSANDS.test(t)) {
        hasSingleThousands = true;
        continue;
      }
      if (DOT_DECIMAL.test(t) && Number.isFinite(Number(t))) {
        hasNonThousandsDot = true;
        allCommaCompatible = false;
        continue;
      }
      allCommaCompatible = false;
      allDotCompatible = false;
      break;
    }

    if (!present) continue;
    if (allCommaCompatible && (hasCommaDec || hasEuThousandsDec)) {
      kinds[j] = hasEuThousandsDec || hasMultiThousands || hasSingleThousands ? 'eu-both' : 'eu-comma';
      fileUsesCommaDecimals = true;
    } else if (allCommaCompatible && hasMultiThousands) {
      kinds[j] = 'eu-multi-thousands';
    } else if (allCommaCompatible && hasSingleThousands && !hasNonThousandsDot) {
      kinds[j] = 'eu-single-thousands';
    } else if (allDotCompatible && hasNonThousandsDot) {
      fileUsesDotDecimals = true;
    }
  }

  const decimalCommaCols = [];
  const thousandsCols = [];
  const ambiguousCols = [];
  const forcedText = new Set();

  for (let j = 0; j < columnCount; j++) {
    const kind = kinds[j];
    if (kind === 'eu-comma' || kind === 'eu-both') {
      decimalCommaCols.push(headers[j]);
      if (kind === 'eu-both') thousandsCols.push(headers[j]);
      for (const row of rows) {
        if (missing(row[j])) continue;
        let value = row[j].trim();
        if (kind === 'eu-both' && value.includes('.')) value = value.replaceAll('.', '');
        if (value.includes(',')) value = value.replace(',', '.');
        row[j] = value;
      }
    } else if (kind === 'eu-multi-thousands' || (kind === 'eu-single-thousands' && fileUsesCommaDecimals && !fileUsesDotDecimals)) {
      thousandsCols.push(headers[j]);
      for (const row of rows) {
        if (missing(row[j])) continue;
        const value = row[j].trim();
        if (value.includes('.')) row[j] = value.replaceAll('.', '');
      }
    } else if (kind === 'eu-single-thousands' && (!fileUsesDotDecimals || fileUsesCommaDecimals)) {
      forcedText.add(j);
      ambiguousCols.push(headers[j]);
    }
  }

  return { decimalCommaCols, thousandsCols, ambiguousCols, forcedText };
}

function nameHeaders(first) {
  const trimmed = first.map(name => name.trim());
  if (trimmed.every(name => !name)) {
    throw new Error('Use single-line column names of 1–128 characters.');
  }
  const taken = new Set(trimmed.filter(Boolean));
  const named = [];
  const blankIndices = new Set();
  const headers = trimmed.map((name, index) => {
    if (name) return name;
    blankIndices.add(index);
    const base = 'column_' + (index + 1);
    let candidate = base;
    let suffix = 2;
    while (taken.has(candidate)) {
      candidate = base + '_' + suffix++;
    }
    taken.add(candidate);
    named.push(candidate);
    return candidate;
  });
  if (headers.some(name => !name || name.length > 128 || /[\r\n\t]/.test(name))) {
    throw new Error('Use single-line column names of 1–128 characters.');
  }
  if (new Set(headers).size !== headers.length) throw new Error('Column names must be unique.');
  return { headers, named, blankIndices };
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
  let input = text.startsWith('\ufeff') ? text.slice(1) : text;
  let excelSep = null;
  const sepMatch = /^sep=(,|;|\t)[ \t]*(?:\r\n|\n|\r)/i.exec(input);
  if (sepMatch) {
    excelSep = sepMatch[1];
    input = input.slice(sepMatch[0].length);
  }
  const resolved = excelSep ?? detectDelimiter(input, delimiter);
  let records = 0;
  let width;
  const [first, ...rows] = parse(input, {
    bom: true,
    delimiter: resolved,
    record_delimiter: ['\r\n', '\n', '\r'],
    relax_quotes: resolved === '\t',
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
  const { headers, named, blankIndices } = nameHeaders(first);
  const notices = [];
  const visibleNotices = [];
  if (excelSep) {
    notices.push('Skipped Excel delimiter line (sep=' + (excelSep === '\t' ? 'tab' : excelSep) + ').');
  } else if (resolved !== delimiter) {
    notices.push('Detected ' + (resolved === ';' ? 'semicolon' : 'tab') + '-separated columns.');
  }
  let forcedText = new Set();
  if (resolved === ';') {
    const eu = normalizeEuropeanNumbers(headers, rows);
    forcedText = eu.forcedText;
    if (eu.decimalCommaCols.length) {
      const msg = 'Converted decimal commas to dots in: ' + eu.decimalCommaCols.join(', ') + '.';
      notices.push(msg);
      visibleNotices.push(msg);
    }
    if (eu.thousandsCols.length) {
      const msg = 'Removed thousands dots in: ' + eu.thousandsCols.join(', ') + '.';
      notices.push(msg);
      visibleNotices.push(msg);
    }
    if (eu.ambiguousCols.length) {
      const msg = 'Kept as text (dots could be decimals or thousands): ' + eu.ambiguousCols.join(', ') + '.';
      notices.push(msg);
      visibleNotices.push(msg);
    }
  }
  if (named.length) {
    const msg = 'Named blank ' + (named.length === 1 ? 'header: ' : 'headers: ') + named.join(', ') + '.';
    notices.push(msg);
    visibleNotices.push(msg);
  }
  return {
    headers,
    rows,
    columns: describe(headers, rows, blankIndices, forcedText),
    delimiter: resolved,
    notices,
    visibleNotices,
  };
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

export function isMostlyMissing(column) {
  return typeof column.present === 'number' && column.missing > column.present;
}

export function selectDefaultFeatures(candidates, minimum = 0, maximum = 32) {
  const dense = candidates.filter(column => !isMostlyMissing(column));
  const required = minimum ?? 0;
  if (dense.length >= Math.max(1, required)) {
    return dense.slice(0, maximum).map(column => column.name);
  }
  const ordered = [...candidates].sort((a, b) => a.missing - b.missing);
  return ordered.slice(0, maximum).map(column => column.name);
}

// Resolve the same defaults for the browser controls and automation. Keep strings
// until a method selects a column, so IDs and leading zeros survive the round trip.
export function defaultsFor(columns, schema, requested = {}) {
  const numericCandidates = columns.filter(column => column.numeric && !column.identifier);
  const numbers = numericCandidates.map(column => column.name);
  const allNumbers = columns.filter(column => column.numeric).map(column => column.name);
  const params = {};
  for (const [key, field] of Object.entries(schema)) {
    if (requested[key] !== undefined) params[key] = requested[key];
    else if (field.default !== undefined) params[key] = field.default;
    else if (key === 'features') {
      params[key] = selectDefaultFeatures(numericCandidates, field.minimum ?? 0, field.maximum ?? 32);
    } else if (key === 'group') {
      const candidates = columns.filter(column => column.present !== 0 && column.distinct && column.name !== requested.column);
      // Prefer a categorical variable and leave a numeric measurement available.
      function score(column) {
        if (column.identifier) return 2;
        if (!column.numeric) return 0;
        return numbers.length === 1 ? 3 : 1;
      }
      params.group = candidates.sort((a, b) => score(a) - score(b) || a.distinct - b.distinct)[0]?.name;
    } else {
      params[key] = numbers.find(name => name !== params.group && name !== params.x && name !== requested.y)
        ?? allNumbers.find(name => name !== params.group && name !== params.x && name !== requested.y);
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

export function describeMissingImpact(table, names) {
  const indices = names.map(name => table.headers.indexOf(name)).filter(index => index >= 0);
  if (!indices.length || !table.rows.length) return null;
  const counts = indices.map(index => ({ name: table.headers[index], missing: 0 }));
  let complete = 0;
  for (const row of table.rows) {
    let ok = true;
    for (let k = 0; k < indices.length; k++) {
      if (missing(row[indices[k]])) {
        counts[k].missing++;
        ok = false;
      }
    }
    if (ok) complete++;
  }
  counts.sort((a, b) => b.missing - a.missing);
  const worst = counts[0];
  return { total: table.rows.length, complete, worst: worst?.missing > 0 ? worst : null };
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
  if (!data.length) {
    const impact = describeMissingImpact(table, names);
    if (impact?.worst) {
      throw new Error(
        'No complete observations for these columns (0 of ' + impact.total.toLocaleString('en-US') +
        ' rows). Most missing: ' + impact.worst.name + ' (' + impact.worst.missing.toLocaleString('en-US') + ' missing).',
      );
    }
    throw new Error('No complete observations for these columns.');
  }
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
