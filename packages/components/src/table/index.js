/** Shared RFC 4180 delimited text (CSV/TSV) parsing, detection, and spreadsheet-safe serialization. */

export const DEFAULT_MAX_TABLE_ROWS = 1_000_000;
export const DEFAULT_MAX_TABLE_COLUMNS = 512;

// Recognize the same signed decimal forms on import and on spreadsheet-safe
// export. In particular, +2 and -.5 are measurements, whereas +2+3 is a formula.
export function isDecimal(text) {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(String(text).trim());
}

/** Count unquoted occurrences of `target` in a single delimited record. */
export function countUnquoted(line, target) {
  let count = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') i += 1;
        else quoted = false;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === target) {
      count += 1;
    }
  }
  return count;
}

/** Parse a single RFC 4180 CSV/TSV or whitespace-delimited line respecting quoted fields and escaped quotes. */
export function splitDelimitedLine(
  line,
  delimiter,
  {
    strict = false,
    maxColumns = DEFAULT_MAX_TABLE_COLUMNS,
    createFormatError,
    createLimitError,
  } = {},
) {
  const formatErr = (msg) => (createFormatError ? createFormatError(msg) : new SyntaxError(msg));
  const limitErr = (msg) => (createLimitError ? createLimitError(msg) : new RangeError(msg));

  if (delimiter === 'whitespace') {
    const fields = [];
    let i = 0;
    const len = line.length;
    while (i < len) {
      while (i < len && /\s/.test(line[i])) i += 1;
      if (i >= len) break;
      let cur = '';
      if (line[i] === '"') {
        i += 1;
        let closed = false;
        while (i < len) {
          if (line[i] === '"') {
            if (line[i + 1] === '"') {
              cur += '"';
              i += 2;
            } else {
              i += 1;
              closed = true;
              break;
            }
          } else {
            cur += line[i];
            i += 1;
          }
        }
        if (strict && !closed) {
          throw formatErr('Unterminated quoted field in delimited row');
        }
      } else {
        while (i < len && !/\s/.test(line[i])) {
          cur += line[i];
          i += 1;
        }
      }
      fields.push(cur);
      if (fields.length > maxColumns) {
        throw limitErr(`Delimited row exceeds ${maxColumns} column cap`);
      }
    }
    return fields;
  }

  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(cur);
      cur = '';
      if (fields.length >= maxColumns) {
        throw limitErr(`Delimited row exceeds ${maxColumns} column cap`);
      }
    } else {
      cur += ch;
    }
  }
  if (strict && inQuotes) {
    throw formatErr('Unterminated quoted field in delimited row');
  }
  fields.push(cur);
  return fields;
}

/**
 * Formula-injection-safe CSV/TSV cell escaping (prefixes leading =, +, -, @ with ',
 * including after leading whitespace or NBSP, while preserving ordinary numeric literals).
 */
export function escapeTabularCell(
  value,
  delimiter = ',',
  { spreadsheetSafe = true, preserveBareStrand = true, nullOnNonFinite = false } = {},
) {
  if (value === null || value === undefined) return '';
  if (nullOnNonFinite && typeof value === 'number' && !Number.isFinite(value)) return '';
  let str = String(value);
  const isBareStrand = preserveBareStrand && (str === '+' || str === '-');
  if (spreadsheetSafe && !isDecimal(str) && !isBareStrand && (/^[\s\u00a0]*[=+\-@]/.test(str) || /^[\t\r\n]/.test(str))) {
    str = `'${str}`;
  }
  if (str.includes(delimiter) || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

export function serializeDelimited(
  headers,
  rows,
  delimiter = ',',
  {
    spreadsheetSafe = true,
    preserveBareStrand = true,
    nullOnNonFinite = false,
    maxRows = DEFAULT_MAX_TABLE_ROWS,
    createLimitError,
  } = {},
) {
  if (rows.length > maxRows) {
    const message = `Export exceeds ${maxRows} row limit`;
    throw createLimitError ? createLimitError(message) : new RangeError(message);
  }
  const cellOpts = { spreadsheetSafe, preserveBareStrand, nullOnNonFinite };
  const nCols = headers.length;
  const lines = [headers.map((h) => escapeTabularCell(h, delimiter, cellOpts)).join(delimiter)];
  for (const row of rows) {
    const cells = Array.isArray(row) ? row : headers.map((h) => row[h]);
    const out = new Array(Math.max(nCols, cells.length));
    for (let c = 0; c < out.length; c += 1) {
      out[c] = escapeTabularCell(cells[c] ?? '', delimiter, cellOpts);
    }
    lines.push(out.join(delimiter));
  }
  return `${lines.join('\n')}\n`;
}
