/** Bounded TSV/CSV head parsing shared by the table-like previewers. */
import { detectRStyleHeader, streamLines } from '../io.js';
import {
  PREVIEW_CHUNK_BYTES,
  PREVIEW_MAX_DECOMPRESSED_BYTES,
  isLimitError,
  isAbortError,
  truncateText,
  hasBinaryBytes,
  detectNumericColumns,
} from './shared.js';

const MAX_PREVIEW_HEADER_COLUMNS = 200_000;

const RECOGNIZED_HASH_HEADER_RE = /^#(?:chrom|chr|snp|rsid|marker|variant)\b/i;

function detectDelimiter(headerLine) {
  const tabs = (headerLine.match(/\t/g) ?? []).length;
  const commas = (headerLine.match(/,/g) ?? []).length;
  const semis = (headerLine.match(/;/g) ?? []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return '\t';
  if (commas >= semis && commas > 0) return ',';
  if (semis > 0) return ';';
  return '\t';
}

function parseDelimitedFields(
  line,
  delimiter,
  { maxFields = MAX_PREVIEW_HEADER_COLUMNS, maxStore = maxFields } = {},
) {
  const fields = [];
  const storeLimit = Math.min(maxFields, maxStore);
  let totalCount = 0;
  let cur = '';
  let fieldEmpty = true;
  let curHasContent = false;
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          if (totalCount < storeLimit) cur += '"';
          curHasContent = true;
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (totalCount < storeLimit) cur += ch;
        if (ch !== ' ' && ch !== '\t' && ch !== '\r') curHasContent = true;
      }
    } else if (ch === '"' && fieldEmpty) {
      inQuotes = true;
      fieldEmpty = false;
    } else if (ch === delimiter) {
      if (totalCount < storeLimit) fields.push(cur);
      totalCount += 1;
      cur = '';
      fieldEmpty = true;
      curHasContent = false;
      if (totalCount >= maxFields) {
        return { fields, count: totalCount, truncated: true, lastNonEmpty: false };
      }
    } else {
      fieldEmpty = false;
      if (totalCount < storeLimit) cur += ch;
      if (ch !== ' ' && ch !== '\t' && ch !== '\r') curHasContent = true;
    }
  }
  if (totalCount < storeLimit) fields.push(cur);
  totalCount += 1;
  return { fields, count: totalCount, truncated: false, lastNonEmpty: curHasContent };
}

/**
 * Bounded streaming preview for TSV/CSV/delimited tables (plain or gzipped).
 * Always skips leading `##` metadata lines (up to 50), skips single-`#` comment lines by default
 * except recognized delimited genomic headers (`#CHROM`, `#CHR`, `#SNP`, `#RSID`, `#MARKER`, `#VARIANT`),
 * aligns R-style shifted headers, and treats preview byte-budget exhaustion cleanly as end-of-sample.
 */
export async function previewDelimitedFile(
  file,
  { maxRows = 12, maxCols = 12, skipHashComments = true, signal } = {},
) {
  let headers = null;
  let totalColsTruncated = false;
  let delimiter = '\t';
  const rows = [];
  let hasMore = false;
  let hitBudget = false;
  let metaSkips = 0;
  let commentSkips = 0;

  try {
    for await (const rawLine of streamLines(file, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      onTruncated: () => { hitBudget = true; },
      signal,
    })) {
      if (hasBinaryBytes(rawLine)) return null;
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (headers === null) {
        if (trimmed.startsWith('##') && metaSkips < 50) {
          metaSkips += 1;
          continue;
        }
        if (
          skipHashComments
          && trimmed.startsWith('#')
          && !trimmed.startsWith('##')
          && !RECOGNIZED_HASH_HEADER_RE.test(trimmed)
          && commentSkips < 200
        ) {
          commentSkips += 1;
          continue;
        }
        delimiter = detectDelimiter(rawLine);
        const parsedHeader = parseDelimitedFields(rawLine, delimiter, {
          maxFields: MAX_PREVIEW_HEADER_COLUMNS,
        });
        const parsedHeaders = parsedHeader.fields.map((h) => h.trim());
        if (parsedHeaders.length < 2) return null;
        headers = parsedHeaders;
        totalColsTruncated = parsedHeader.truncated;
        continue;
      }
      if (rows.length >= maxRows) {
        hasMore = true;
        break;
      }
      rows.push(parseDelimitedFields(rawLine, delimiter, {
        maxFields: MAX_PREVIEW_HEADER_COLUMNS,
        maxStore: maxCols + 1,
      }));
    }
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (isLimitError(error)) {
      hitBudget = true;
    } else {
      throw error;
    }
  }

  if (hitBudget) hasMore = true;
  if (!headers) return null;

  // Detect R-style tables where data rows carry a leading row-name column not present in header.
  if (!totalColsTruncated && detectRStyleHeader(headers, rows, { probeLimit: rows.length }).isRStyle) {
    headers = ['Feature', ...headers];
  }

  const shownCols = Math.min(headers.length, maxCols);
  const displayHeaders = headers.slice(0, shownCols);
  const displayRows = rows.map((row) => {
    const out = new Array(shownCols);
    for (let c = 0; c < shownCols; c++) {
      out[c] = truncateText(String(row.fields[c] ?? '').trim(), 48);
    }
    return out;
  });
  const numericColumns = detectNumericColumns(displayRows, shownCols);
  const formatLabel = delimiter === '\t' ? 'TSV' : delimiter === ',' ? 'CSV' : 'Delimited';

  return {
    delimiter,
    formatLabel,
    headers,
    displayHeaders,
    rows: displayRows,
    totalCols: headers.length,
    totalColsTruncated,
    hiddenCols: Math.max(0, headers.length - shownCols),
    hasMore,
    numericColumns,
  };
}
