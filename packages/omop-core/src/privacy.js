/**
 * Privacy, small-cell suppression, ID normalization, and spreadsheet-safe CSV helpers.
 */

const FORMULA_PREFIX = /^[=+\-@\t\r]/;
const FINITE_NUMBER_LITERAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function csvSafe(value, { spreadsheetSafe = true } = {}) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Protect formula-like strings without corrupting genuine negative or signed numbers.
  if (spreadsheetSafe && FORMULA_PREFIX.test(text) && !FINITE_NUMBER_LITERAL.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function toCsv(headers, rows, { spreadsheetSafe = true } = {}) {
  const lines = [headers.map(h => csvSafe(h, { spreadsheetSafe })).join(',')];
  for (const row of rows) {
    lines.push(row.map(cell => csvSafe(cell, { spreadsheetSafe })).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Normalize integer-like OMOP IDs across CSV/pandas/Parquet exports (e.g. "1.0" -> "1").
 */
export function normalizeId(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^-?\d+\.0+$/.test(text)) {
    return text.slice(0, text.indexOf('.'));
  }
  return text;
}

export function isSuppressedCount(count, minCellCount = 0) {
  const n = Number(count);
  return minCellCount > 0 && Number.isFinite(n) && n > 0 && n < minCellCount;
}

/**
 * OHDSI small-cell suppression: masks non-zero counts strictly below minCellCount.
 */
export function suppressSmallCell(count, minCellCount = 0) {
  const n = Number(count);
  if (!Number.isFinite(n)) return '—';
  if (isSuppressedCount(n, minCellCount)) {
    return `<${minCellCount}`;
  }
  return String(n);
}

/**
 * Compute percentage while suppressing exact rates whenever numerator or denominator
 * would allow recovering a masked small count.
 */
export function formatSuppressedPercent(numerator, denominator, minCellCount = 0, digits = 1) {
  if (!denominator) return '—';
  if (isSuppressedCount(numerator, minCellCount) || isSuppressedCount(denominator, minCellCount)) {
    return '—';
  }
  if (minCellCount > 0 && numerator < denominator && isSuppressedCount(denominator - numerator, minCellCount)) {
    return '—';
  }
  return `${((numerator / denominator) * 100).toFixed(digits)}%`;
}

/**
 * Redact known identifiers or file paths from external error messages before logging.
 */
export function redactText(text, tokens = []) {
  let result = String(text ?? '');
  for (const token of tokens) {
    if (typeof token !== 'string' || token.length < 2) continue;
    result = result.replaceAll(token, '[redacted]');
  }
  return result;
}

export function formatNumber(value, digits = 2, { fixed = false, group = true } = {}) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return value;
  if (!Number.isFinite(value)) return value > 0 ? '∞' : (value < 0 ? '-∞' : '—');
  if (!fixed && Number.isInteger(value)) {
    return group ? value.toLocaleString('en-US') : String(value);
  }
  return group
    ? value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
    : value.toFixed(digits);
}

export function formatPValue(p) {
  if (p === null || p === undefined || p === '' || !Number.isFinite(Number(p))) return '—';
  const n = Number(p);
  return n < 0.0001 ? '<0.0001' : n.toFixed(4);
}

export function formatPercent(numerator, denominator, digits = 1) {
  if (!denominator) return '0.0%';
  return `${((numerator / denominator) * 100).toFixed(digits)}%`;
}

export function toValidUtcDateMs(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = Date.UTC(year, month - 1, day);
  const d = new Date(utc);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return utc;
}

export function parseIsoDate(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) match = text.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!match) return null;
  return toValidUtcDateMs(Number(match[1]), Number(match[2]), Number(match[3]));
}

export function formatIsoDate(utcMs) {
  if (utcMs === null || utcMs === undefined || !Number.isFinite(utcMs)) return '';
  return new Date(utcMs).toISOString().slice(0, 10);
}

export function daysBetween(startUtcMs, endUtcMs) {
  if (startUtcMs === null || endUtcMs === null) return null;
  return Math.round((endUtcMs - startUtcMs) / 86_400_000);
}

const RAW_INTEGER_COL_RE = /^(?:.*_id|id|year|yob|year_of_birth|birth_year|min_yob|max_yob|.*_yob|.*_year|stratum_1)$/i;

export function formatOmopTableCell(value, header, { fixedDecimals = false } = {}) {
  if (typeof value === 'number') {
    const isRawCol = RAW_INTEGER_COL_RE.test(String(header ?? '').trim());
    if (isRawCol && Number.isInteger(value)) return String(value);
    return formatNumber(value, 2, { fixed: fixedDecimals, group: !isRawCol });
  }
  return value === null || value === undefined || value === '' ? '—' : String(value);
}
