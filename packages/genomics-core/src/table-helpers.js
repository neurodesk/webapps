/**
 * Shared tabular format helpers for genomics parsers:
 * - Delimiter detection (TSV, CSV, European semicolon CSV, optional whitespace)
 * - Decimal-comma parsing for semicolon-delimited files
 * - R `write.table(..., row.names=TRUE)` shifted-header detection
 * - Non-numeric & genomic annotation column probing for count/expression matrices
 */

export const DECIMAL_COMMA_RE = /^[+-]?(?:\d+,\d*|\d*,\d+)(?:e[+-]?\d+)?$/i;

export const UNCONDITIONAL_ANNOTATION_COLUMN_RE = /^(?:gene_?name|gene_?symbol|symbol|hgnc_?symbol|mgi_?symbol|gene_?id|ensembl_?id|entrez_?(?:gene_?)?id|entrez|transcript_?id|description|gene_?biotype|biotype|gene_?type|chr|chrom|chromosome|seqnames?|strand|length|gene_?length|effective_?length|exon_?length|tx_?length|coord(?:inates)?|locus)$/i;

export const COORD_GROUP_COLUMN_RE = /^(?:start|end|width)$/i;

const GENOMIC_CONTEXT_COLUMN_RE = /^(?:chr|chrom|chromosome|seqnames?|strand|length|gene_?length|effective_?length|exon_?length|tx_?length|coord(?:inates)?|locus)$/i;

const MISSING_TOKEN_RE = /^(?:na|nan|null|\.?)$/i;

export function detectDelimitedSep(headerLine, { allowWhitespace = false } = {}) {
  const tabs = (headerLine.match(/\t/g) ?? []).length;
  const commas = (headerLine.match(/,/g) ?? []).length;
  const semis = (headerLine.match(/;/g) ?? []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return '\t';
  if (commas >= semis && commas > 0) return ',';
  if (semis > 0) return ';';
  if (allowWhitespace && /\s/.test(headerLine.trim())) return 'whitespace';
  return '\t';
}

export function parseDecimalNumber(token, { decimalComma = false } = {}) {
  if (token === undefined || token === null) return NaN;
  const trimmed = String(token).trim();
  if (!trimmed || MISSING_TOKEN_RE.test(trimmed)) return NaN;
  const normalized = decimalComma && DECIMAL_COMMA_RE.test(trimmed)
    ? trimmed.replace(',', '.')
    : trimmed;
  return Number(normalized);
}

/** Remove empty trailing header cells (e.g. Excel trailing delimiter), preserving any empty leading corner cell. */
export function trimTrailingEmptyHeaders(headers) {
  let end = headers.length;
  while (end > 1 && String(headers[end - 1] ?? '').trim() === '') {
    end -= 1;
  }
  return end === headers.length ? [...headers] : headers.slice(0, end);
}

export function prependUniqueHeader(headers, preferred = 'row_id', fallback = '_row_id') {
  const lower = new Set(headers.map((h) => String(h).trim().toLowerCase()));
  const name = lower.has(preferred.toLowerCase()) ? fallback : preferred;
  return { name, headers: [name, ...headers] };
}

/**
 * Inspect data row widths relative to `headers` to detect R `write.table(..., row.names=TRUE)`
 * layouts where the header omits the row-name column.
 *
 * Returns `{ isRStyle, counts }`. If `validateShift` is provided, `isRStyle` is true only
 * when `validateShift(headers, sampleRows)` also confirms the shifted alignment is valid.
 */
export function detectRStyleHeader(headers, sampleRows, { probeLimit = 50, validateShift = null } = {}) {
  const counts = {
    probed: 0,
    exact: 0,
    extraNonEmpty: 0,
    extraTrailingEmpty: 0,
    short: 0,
    wideOther: 0,
  };
  if (!headers || headers.length < 1 || !sampleRows || sampleRows.length === 0) {
    return { isRStyle: false, counts };
  }
  const limit = Math.min(sampleRows.length, probeLimit);
  for (let r = 0; r < limit; r++) {
    const row = sampleRows[r];
    if (!row || row.length === 0) continue;
    counts.probed += 1;
    if (row.length === headers.length) {
      counts.exact += 1;
    } else if (row.length === headers.length + 1) {
      if (String(row[row.length - 1] ?? '').trim() !== '') counts.extraNonEmpty += 1;
      else counts.extraTrailingEmpty += 1;
    } else if (row.length < headers.length) {
      counts.short += 1;
    } else {
      counts.wideOther += 1;
    }
  }
  let isRStyle = counts.probed > 0
    && counts.extraNonEmpty > 0
    && counts.exact === 0
    && counts.short === 0
    && counts.wideOther === 0;
  if (isRStyle && typeof validateShift === 'function') {
    isRStyle = Boolean(validateShift(headers, sampleRows.slice(0, limit)));
  }
  return { isRStyle, counts };
}

function valuesLookLikeGenomicCoordinates(probedRows, startColIdx, endColIdx, decimalComma) {
  let pairs = 0;
  let validOrder = 0;
  let maxEnd = -Infinity;
  let spanSum = 0;
  for (let r = 0; r < probedRows.length; r++) {
    const row = probedRows[r];
    const s = parseDecimalNumber(row[startColIdx], { decimalComma });
    const e = parseDecimalNumber(row[endColIdx], { decimalComma });
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < 0) return false;
    pairs += 1;
    if (e >= s) {
      validOrder += 1;
      spanSum += (e - s);
    }
    if (e > maxEnd) maxEnd = e;
  }
  if (pairs === 0) return false;
  return (validOrder / pairs) >= 0.95 && maxEnd >= 10_000 && (spanSum / pairs) >= 50;
}

/**
 * Probe candidate columns (columns after column 0) of an expression or count matrix
 * to exclude non-numeric columns (empty/NA/text such as `gene_name`) and genomic annotation
 * columns (`Length`, `Chr`, `Strand`, `EntrezID`, plus `Start`/`End`/`Width` when in genomic
 * coordinate context) without misclassifying time-course samples named `start`/`end`.
 */
export function probeMatrixColumns(
  candidateHeaders,
  probedRows,
  {
    decimalComma = false,
    nonNegativeOnly = false,
    protectedNames = null,
    colOffset = 1,
  } = {},
) {
  const nCand = candidateHeaders.length;
  const validNumCounts = new Int32Array(nCand);
  const nonNumTextCounts = new Int32Array(nCand);
  const nProbed = probedRows.length;

  for (let r = 0; r < nProbed; r++) {
    const cols = probedRows[r];
    for (let j = 0; j < nCand; j++) {
      const token = String(cols[j + colOffset] ?? '').trim();
      const val = parseDecimalNumber(token, { decimalComma });
      const isValid = Number.isFinite(val) && (!nonNegativeOnly || val >= 0);
      if (isValid) {
        validNumCounts[j] += 1;
      } else if (token !== '' && !MISSING_TOKEN_RE.test(token)) {
        nonNumTextCounts[j] += 1;
      }
    }
  }

  // Decide whether Start/End/Width columns represent genomic coordinates vs time-course samples
  let hasGenomicContext = false;
  let coordGroupCount = 0;
  let hasWidth = false;
  let startIdx = -1;
  let endIdx = -1;
  for (let j = 0; j < nCand; j++) {
    const h = candidateHeaders[j] || '';
    if (GENOMIC_CONTEXT_COLUMN_RE.test(h)) hasGenomicContext = true;
    if (COORD_GROUP_COLUMN_RE.test(h)) {
      coordGroupCount += 1;
      if (/^width$/i.test(h)) hasWidth = true;
      if (/^start$/i.test(h)) startIdx = j;
      if (/^end$/i.test(h)) endIdx = j;
    }
  }
  const hasStartEndCoords = startIdx >= 0
    && endIdx >= 0
    && valuesLookLikeGenomicCoordinates(probedRows, startIdx + colOffset, endIdx + colOffset, decimalComma);
  const treatCoordGroupAsAnnot = hasGenomicContext || coordGroupCount >= 3 || (hasWidth && coordGroupCount >= 2) || hasStartEndCoords;

  const nonNumericMask = new Uint8Array(nCand);
  const namedAnnotMask = new Uint8Array(nCand);
  let numericRemaining = 0;
  let nonAnnotNumericRemaining = 0;

  for (let j = 0; j < nCand; j++) {
    const isNonNumeric = nProbed > 0 && (validNumCounts[j] === 0 || nonNumTextCounts[j] > validNumCounts[j]);
    if (isNonNumeric) {
      nonNumericMask[j] = 1;
    } else {
      numericRemaining += 1;
      const h = candidateHeaders[j] || '';
      const isProtected = Boolean(protectedNames && protectedNames.has(h));
      const isNamedAnnot = !isProtected && (
        UNCONDITIONAL_ANNOTATION_COLUMN_RE.test(h)
        || (treatCoordGroupAsAnnot && COORD_GROUP_COLUMN_RE.test(h))
      );
      if (isNamedAnnot) namedAnnotMask[j] = 1;
      else nonAnnotNumericRemaining += 1;
    }
  }

  const dropNamedAnnot = nonAnnotNumericRemaining >= 2;
  const keptIndices = [];
  const keptNames = [];
  const droppedColumns = [];
  for (let j = 0; j < nCand; j++) {
    if (nonNumericMask[j] || (dropNamedAnnot && namedAnnotMask[j])) {
      droppedColumns.push(candidateHeaders[j] || `column_${j + colOffset + 1}`);
    } else {
      keptIndices.push(j + colOffset);
      keptNames.push(candidateHeaders[j]);
    }
  }

  return {
    keptIndices,
    keptNames,
    droppedColumns,
    numericRemaining,
  };
}
