import { GenomicsFormatError, GenomicsLimitError, streamLines } from './io.js';
import {
  detectDelimitedSep,
  detectRStyleHeader,
  isSequentialOneBasedIntegers,
  parseDecimalNumber,
  prependUniqueHeader,
  trimTrailingEmptyHeaders,
} from './table-helpers.js';

export { detectRStyleHeader };

export const DEFAULT_MAX_TABLE_ROWS = 1_000_000;
export const DEFAULT_MAX_TABLE_CELLS = 25_000_000;
export const MAX_TABLE_COLUMNS = 512;

/** Parse a single RFC 4180 CSV/TSV or whitespace-delimited line respecting quoted fields and escaped quotes. */
export function splitDelimitedLine(line, delimiter, { strict = false } = {}) {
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
          throw new GenomicsFormatError('Unterminated quoted field in delimited row');
        }
      } else {
        while (i < len && !/\s/.test(line[i])) {
          cur += line[i];
          i += 1;
        }
      }
      fields.push(cur);
      if (fields.length > MAX_TABLE_COLUMNS) {
        throw new GenomicsLimitError(`Delimited row exceeds ${MAX_TABLE_COLUMNS} column cap`);
      }
    }
    return fields;
  }
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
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
      if (fields.length >= MAX_TABLE_COLUMNS) {
        throw new GenomicsLimitError(`Delimited row exceeds ${MAX_TABLE_COLUMNS} column cap`);
      }
    } else {
      cur += ch;
    }
  }
  if (strict && inQuotes) {
    throw new GenomicsFormatError('Unterminated quoted field in delimited row');
  }
  fields.push(cur);
  return fields;
}

export function detectDelimiter(headerLine) {
  return detectDelimitedSep(headerLine, { allowWhitespace: true });
}

export function parseNullableNumber(value, { decimalComma = false } = {}) {
  const num = parseDecimalNumber(value, { decimalComma });
  return Number.isFinite(num) ? num : null;
}

const ROW_ID_HEADER_RE = /^(?:gene|symbol|gene_name|gene_id|id|feature|names?|ensembl|probe|snp|rsid|chr|#chr|chrom|#chrom|chromosome|sample|sample_?id|barcode|spot|cell)$/i;
const MISSING_CELL_RE = /^(?:na|nan|null|\.?)$/i;
const CHROM_PLAUSIBLE_RE = /^(?:chr)?(?:[1-9]\d?|x|y|xy|mt|m|0?[1-9])$/i;

function isMissingCell(value) {
  if (value === undefined || value === null) return true;
  const trimmed = String(value).trim();
  return !trimmed || MISSING_CELL_RE.test(trimmed);
}

const VOLCANO_RAW_P = [/^(pvalue|pval|p_val|p\.value|p)$/, /^pvals$/];
const VOLCANO_ADJUSTED_P = [
  /^(padj|fdr|adj\.?p\.?val|adj_p_val|p_val_adj|qvalue|q_val|p_adj|bh|bonferroni)$/,
  /^pvals_adj$/,
];

function scoreVolcanoAlignment(headers, allRows, numOpts) {
  const volc = guessVolcanoColumns(headers);
  if (volc.log2fc < 0 || volc.pvalue < 0) return null;
  const rawP = findColumn(headers, VOLCANO_RAW_P);
  const padj = findColumn(headers, VOLCANO_ADJUSTED_P);
  const lfcSE = findColumn(headers, [/^(lfcse|se|stderr|std_err|logfc_se)$/], -1);
  const stat = findColumn(headers, [/^(stat|t|tstat|z|zscore|wald|f|lr|b)$/], -1);
  const pct1 = findColumn(headers, [/^(pct\.1|pct_1|pct1)$/], -1);
  const pct2 = findColumn(headers, [/^(pct\.2|pct_2|pct2)$/], -1);

  let validCount = 0;
  let violationCount = 0;
  let padjConsistent = 0;
  let padjInconsistent = 0;
  let geneNonNumeric = 0;
  let checkedInformative = 0;

  for (let r = 0; r < allRows.length && checkedInformative < 50; r++) {
    const row = allRows[r];
    const fcMissing = isMissingCell(row[volc.log2fc]);
    const fc = fcMissing ? null : parseNullableNumber(row[volc.log2fc], numOpts);
    const primaryPMissing = isMissingCell(row[volc.pvalue]);
    const primaryP = primaryPMissing ? null : parseNullableNumber(row[volc.pvalue], numOpts);
    const rawPMissing = rawP < 0 || isMissingCell(row[rawP]);
    const rawPVal = rawPMissing ? null : parseNullableNumber(row[rawP], numOpts);
    const padjMissing = padj < 0 || isMissingCell(row[padj]);
    const padjVal = padjMissing ? null : parseNullableNumber(row[padj], numOpts);

    // Determine whether this row violates any recognized numeric column in this alignment
    let rowViolation = false;
    if (!fcMissing && fc === null) rowViolation = true;
    if (!primaryPMissing && (primaryP === null || primaryP < 0 || primaryP > 1)) rowViolation = true;
    if (!rawPMissing && (rawPVal === null || rawPVal < 0 || rawPVal > 1)) rowViolation = true;
    if (!padjMissing && (padjVal === null || padjVal < 0 || padjVal > 1)) rowViolation = true;

    if (volc.baseMean >= 0 && !isMissingCell(row[volc.baseMean])) {
      const bm = parseNullableNumber(row[volc.baseMean], numOpts);
      if (bm === null || (volc.baseMeanScale === 'linear' && bm < 0)) rowViolation = true;
    }
    if (lfcSE >= 0 && !isMissingCell(row[lfcSE])) {
      const se = parseNullableNumber(row[lfcSE], numOpts);
      if (se === null || se < 0) rowViolation = true;
    }
    if (stat >= 0 && !isMissingCell(row[stat])) {
      if (parseNullableNumber(row[stat], numOpts) === null) rowViolation = true;
    }
    if (pct1 >= 0 && !isMissingCell(row[pct1])) {
      const v = parseNullableNumber(row[pct1], numOpts);
      if (v === null || v < 0 || v > 100) rowViolation = true;
    }
    if (pct2 >= 0 && !isMissingCell(row[pct2])) {
      const v = parseNullableNumber(row[pct2], numOpts);
      if (v === null || v < 0 || v > 100) rowViolation = true;
    }

    // Effective p-value: fall back to rawP ONLY when primary padj is genuinely missing (NA), never when it is text
    const effectiveP = !primaryPMissing
      ? primaryP
      : (rawP >= 0 && rawP !== volc.pvalue && !rawPMissing ? rawPVal : null);
    const hasCore = fc !== null && effectiveP !== null && effectiveP >= 0 && effectiveP <= 1;

    if (!hasCore && !rowViolation) continue;
    checkedInformative += 1;
    if (rowViolation) {
      violationCount += 1;
    } else if (hasCore) {
      validCount += 1;
      if (rawPVal !== null && padjVal !== null) {
        if (padjVal >= rawPVal - 1e-9) padjConsistent += 1;
        else padjInconsistent += 1;
      }
      if (volc.gene >= 0 && !isMissingCell(row[volc.gene]) && parseNullableNumber(row[volc.gene], numOpts) === null) {
        geneNonNumeric += 1;
      }
    }
  }

  return {
    volc,
    validCount,
    violationCount,
    padjConsistent,
    padjInconsistent,
    geneNonNumeric,
  };
}

/**
 * Evaluate whether an all-(headers.length + 1) table should prepend a row-name header.
 * Scans across `allRows` until up to 50 informative rows in either alignment are found so
 * leading all-NA rows (e.g. unsorted DESeq2 tables) never hide an R layout.
 * Returns `'shift'`, `'keep'`, or `'refuse'` (neither alignment yields usable numbers or genuinely ambiguous).
 */
function judgeDelimitedRStyleShift(rawHeaders, allRows, decimalComma, delimiter = '\t') {
  const numOpts = decimalComma ? { decimalComma: true } : undefined;
  const shiftedHeaders = ['id', ...rawHeaders];
  const firstIsId = ROW_ID_HEADER_RE.test(rawHeaders[0] || '');

  // Volcano / differential expression tables
  const shiftedScore = scoreVolcanoAlignment(shiftedHeaders, allRows, numOpts);
  if (shiftedScore) {
    const unshiftedScore = scoreVolcanoAlignment(rawHeaders, allRows, numOpts) ?? {
      validCount: 0,
      violationCount: 0,
      padjConsistent: 0,
      padjInconsistent: 0,
      geneNonNumeric: 0,
    };

    if (shiftedScore.validCount === 0 && unshiftedScore.validCount === 0) return 'refuse_empty';
    if (shiftedScore.validCount > 0 && unshiftedScore.validCount === 0) return 'shift';
    if (unshiftedScore.validCount > 0 && shiftedScore.validCount === 0) return 'keep';

    // Both alignments produced valid rows: compare column-level integrity first
    if (shiftedScore.violationCount === 0 && unshiftedScore.violationCount > 0) return 'shift';
    if (unshiftedScore.violationCount === 0 && shiftedScore.violationCount > 0) return 'keep';
    if (shiftedScore.validCount > unshiftedScore.validCount && shiftedScore.violationCount <= unshiftedScore.violationCount) {
      return 'shift';
    }
    if (unshiftedScore.validCount > shiftedScore.validCount && unshiftedScore.violationCount <= shiftedScore.violationCount) {
      return 'keep';
    }
    if (shiftedScore.padjInconsistent === 0 && unshiftedScore.padjInconsistent > 0) return 'shift';
    if (unshiftedScore.padjInconsistent === 0 && shiftedScore.padjInconsistent > 0) return 'keep';

    // Strong R write.table() signal: sequential 1..N row numbers followed by explicit non-numeric gene symbols
    const seqRowNums = isSequentialOneBasedIntegers(allRows, 0, { limit: 50 });
    if (seqRowNums && shiftedScore.geneNonNumeric > unshiftedScore.geneNonNumeric) return 'shift';
    if (!firstIsId) return 'shift';

    // An unquoted comma in a trailing text/description column leaves valid unshifted columns and trailing text
    if (delimiter === ',' || delimiter === ';') {
      const lastCol = rawHeaders.length - 1;
      let trailingText = 0;
      const sampleN = Math.min(allRows.length, 50);
      for (let r = 0; r < sampleN; r++) {
        const cell = allRows[r]?.[lastCol];
        if (!isMissingCell(cell) && parseNullableNumber(cell, numOpts) === null) trailingText += 1;
      }
      if (trailingText > 0) return 'keep';
    }
    if (seqRowNums) return 'shift';
    return 'refuse_ambiguous';
  }

  // GWAS summary statistics tables
  const gwasDecision = judgeGwasRStyleShift(rawHeaders, allRows, decimalComma);
  if (gwasDecision !== null) {
    return gwasDecision === 'inconclusive' ? 'refuse_empty' : gwasDecision;
  }

  // Generic table fallback: shift only if col 0 header is not an ID and col 0 data is non-numeric while shifted cells are numeric
  if (firstIsId) return 'keep';
  let col0NonNumeric = 0;
  let shiftedNumeric = 0;
  let shiftedChecked = 0;
  const limit = Math.min(allRows.length, 50);
  for (let r = 0; r < limit; r++) {
    const row = allRows[r];
    if (parseNullableNumber(row[0], numOpts) === null && String(row[0] ?? '').trim() !== '') {
      col0NonNumeric += 1;
    }
    for (let c = 1; c <= rawHeaders.length; c++) {
      const cell = String(row[c] ?? '').trim();
      if (!cell) continue;
      shiftedChecked += 1;
      if (parseNullableNumber(cell, numOpts) !== null) shiftedNumeric += 1;
    }
  }
  return col0NonNumeric > 0 && shiftedChecked > 0 && (shiftedNumeric / shiftedChecked) >= 0.5 ? 'shift' : 'keep';
}

function classifyGwasRowForGuess(row, g, numOpts) {
  const chr = String(row[g.chrom] ?? '').trim();
  const chromPlausible = CHROM_PLAUSIBLE_RE.test(chr);
  const posMissing = isMissingCell(row[g.pos]);
  const pos = posMissing ? null : parseNullableNumber(row[g.pos], numOpts);
  const posValid = pos !== null && Number.isSafeInteger(pos) && pos >= 1;
  const pCol = g.pvalue >= 0 ? g.pvalue : g.log10p;
  const pMissing = isMissingCell(row[pCol]);
  let pValid = false;
  if (!pMissing) {
    const val = parseNullableNumber(row[pCol], numOpts);
    pValid = g.pvalue >= 0
      ? (val !== null && val >= 0 && val <= 1)
      : (val !== null && val >= 0);
  }
  if (chr && posValid && pValid) {
    return { status: 'valid', chromPlausible };
  }
  if (chr && chromPlausible && posValid && pMissing) {
    return { status: 'na_structural', chromPlausible: true };
  }
  if ((!posMissing && !posValid) || (!pMissing && !pValid)) {
    return { status: 'violation', chromPlausible };
  }
  return { status: 'missing', chromPlausible };
}

function createGwasProbeStats() {
  return {
    shiftedOk: 0,
    shiftedChromPlausible: 0,
    shiftedSnpNonNumeric: 0,
    shiftedNaStructural: 0,
    shiftedViolations: 0,
    unshiftedOk: 0,
    unshiftedChromPlausible: 0,
    unshiftedSnpNonNumeric: 0,
    unshiftedNaStructural: 0,
    unshiftedViolations: 0,
    seqRowNums: false,
  };
}

function decideGwasAlignmentFromStats(
  rawHeaders,
  stats,
  { unshiftedDisqualified = false, shiftedDisqualified = false } = {},
) {
  const {
    shiftedOk,
    shiftedChromPlausible,
    shiftedSnpNonNumeric,
    shiftedNaStructural,
    shiftedViolations,
    unshiftedOk,
    unshiftedChromPlausible,
    unshiftedSnpNonNumeric,
    unshiftedNaStructural,
    unshiftedViolations,
    seqRowNums,
  } = stats;

  if (unshiftedDisqualified) {
    return shiftedOk > 0 ? 'shift' : 'inconclusive';
  }
  if (shiftedDisqualified) {
    return unshiftedOk > 0 ? 'keep' : 'inconclusive';
  }

  if (shiftedOk === 0 && unshiftedOk === 0) return 'inconclusive';

  // Do not let weak unshifted matches with implausible chromosomes or missing SNP IDs
  // finalize alignment while shifted rows show plausible chromosomes with missing P=NA.
  if (
    shiftedOk === 0
    && shiftedNaStructural > 0
    && shiftedViolations === 0
    && (unshiftedChromPlausible === 0 || (shiftedSnpNonNumeric > 0 && unshiftedSnpNonNumeric === 0))
  ) {
    return 'inconclusive';
  }
  if (
    unshiftedOk === 0
    && unshiftedNaStructural > 0
    && unshiftedViolations === 0
    && (shiftedChromPlausible === 0 || (unshiftedSnpNonNumeric > 0 && shiftedSnpNonNumeric === 0))
  ) {
    return 'inconclusive';
  }

  // Prefer chromosome plausibility over raw accidental matches (e.g. rsIDs landing in CHR with BP in P/LOG10P)
  if (shiftedChromPlausible > 0 && unshiftedChromPlausible === 0) return 'shift';
  if (unshiftedChromPlausible > 0 && shiftedChromPlausible === 0) return 'keep';

  // When both alignments have plausible chromosomes (e.g. CHR-first R export where 1..N row numbers
  // pass chromosome plausibility while BP lands in LOG10P), prefer the alignment whose SNP column
  // holds non-numeric variant IDs and covers all rows without violations.
  if (shiftedOk > 0 && shiftedViolations === 0 && unshiftedViolations === 0) {
    if (
      shiftedSnpNonNumeric > unshiftedSnpNonNumeric
      && (shiftedOk + shiftedNaStructural) >= unshiftedOk
    ) {
      return 'shift';
    }
    if (
      unshiftedSnpNonNumeric > shiftedSnpNonNumeric
      && (unshiftedOk + unshiftedNaStructural) >= shiftedOk
    ) {
      return 'keep';
    }
  }

  // Both or neither have plausible chromosomes: compare violations and valid-row counts
  if (shiftedOk > 0 && shiftedViolations === 0 && unshiftedViolations > 0) return 'shift';
  if (unshiftedOk > 0 && unshiftedViolations === 0 && shiftedViolations > 0) return 'keep';
  if (shiftedOk > unshiftedOk) return 'shift';
  if (unshiftedOk > shiftedOk) return 'keep';
  if (shiftedChromPlausible > unshiftedChromPlausible) return 'shift';
  if (unshiftedChromPlausible > shiftedChromPlausible) return 'keep';
  if (shiftedViolations < unshiftedViolations) return 'shift';
  if (unshiftedViolations < shiftedViolations) return 'keep';
  if (seqRowNums && shiftedSnpNonNumeric > 0) return 'shift';
  if (!ROW_ID_HEADER_RE.test(rawHeaders[0] || '')) return 'shift';
  return 'keep';
}

function judgeGwasRStyleShift(rawHeaders, rows, decimalComma) {
  const numOpts = decimalComma ? { decimalComma: true } : undefined;
  const shiftedHeaders = ['row_id', ...rawHeaders];
  const sGwas = guessGwasColumns(shiftedHeaders);
  if (sGwas.chrom < 0 || sGwas.pos < 0 || (sGwas.pvalue < 0 && sGwas.log10p < 0)) {
    return null;
  }
  const uGwas = guessGwasColumns(rawHeaders);
  const hasUnshifted = uGwas.chrom >= 0 && uGwas.pos >= 0 && (uGwas.pvalue >= 0 || uGwas.log10p >= 0);

  const stats = createGwasProbeStats();
  stats.seqRowNums = isSequentialOneBasedIntegers(rows, 0, { limit: 50 });

  for (let r = 0; r < rows.length; r++) {
    if (stats.shiftedOk >= 50 && (!hasUnshifted || stats.unshiftedOk >= 50)) break;
    const row = rows[r];
    if (stats.shiftedOk < 50) {
      const sInfo = classifyGwasRowForGuess(row, sGwas, numOpts);
      if (sInfo.status === 'valid') {
        stats.shiftedOk += 1;
        if (sInfo.chromPlausible) stats.shiftedChromPlausible += 1;
        if (sGwas.snp >= 0 && !isMissingCell(row[sGwas.snp]) && parseNullableNumber(row[sGwas.snp], numOpts) === null) {
          stats.shiftedSnpNonNumeric += 1;
        }
      } else if (sInfo.status === 'na_structural') {
        stats.shiftedNaStructural += 1;
        if (sGwas.snp >= 0 && !isMissingCell(row[sGwas.snp]) && parseNullableNumber(row[sGwas.snp], numOpts) === null) {
          stats.shiftedSnpNonNumeric += 1;
        }
      } else if (sInfo.status === 'violation') {
        stats.shiftedViolations += 1;
      }
    }
    if (hasUnshifted && stats.unshiftedOk < 50) {
      const uInfo = classifyGwasRowForGuess(row, uGwas, numOpts);
      if (uInfo.status === 'valid') {
        stats.unshiftedOk += 1;
        if (uInfo.chromPlausible) stats.unshiftedChromPlausible += 1;
        if (uGwas.snp >= 0 && !isMissingCell(row[uGwas.snp]) && parseNullableNumber(row[uGwas.snp], numOpts) === null) {
          stats.unshiftedSnpNonNumeric += 1;
        }
      } else if (uInfo.status === 'na_structural') {
        stats.unshiftedNaStructural += 1;
        if (uGwas.snp >= 0 && !isMissingCell(row[uGwas.snp]) && parseNullableNumber(row[uGwas.snp], numOpts) === null) {
          stats.unshiftedSnpNonNumeric += 1;
        }
      } else if (uInfo.status === 'violation') {
        stats.unshiftedViolations += 1;
      }
    }
  }

  return decideGwasAlignmentFromStats(rawHeaders, stats);
}

/**
 * Parse a delimited table into headers + rows up to `maxRows`.
 */
export async function parseDelimitedTable(
  source,
  {
    delimiter = 'auto',
    maxRows = DEFAULT_MAX_TABLE_ROWS,
    maxCells = DEFAULT_MAX_TABLE_CELLS,
    maxDecompressedBytes = Infinity,
    signal,
    onRawBytes,
  } = {},
) {
  let headers = null;
  let resolvedDelimiter = delimiter;
  const rows = [];
  const warnings = [];
  let truncated = false;
  let totalCells = 0;

  for await (const line of streamLines(source, { maxDecompressedBytes, signal, onRawBytes })) {
    if (!line.trim()) continue;
    if (headers === null) {
      if (line.trimStart().startsWith('##')) continue;
      if (resolvedDelimiter === 'auto') resolvedDelimiter = detectDelimiter(line);
      headers = trimTrailingEmptyHeaders(splitDelimitedLine(line, resolvedDelimiter).map((h) => h.trim()));
      if (headers.length < 2) {
        throw new GenomicsFormatError('Delimited table must contain at least 2 columns');
      }
      continue;
    }
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    const fields = splitDelimitedLine(line, resolvedDelimiter);
    totalCells += fields.length;
    if (totalCells > maxCells) {
      throw new GenomicsLimitError(
        `Delimited table exceeds the ${maxCells.toLocaleString()} parsed cell cap (${rows.length.toLocaleString()} rows).`,
      );
    }
    rows.push(fields);
  }

  if (!headers) {
    throw new GenomicsFormatError('Empty tabular file', 'EMPTY_TABLE');
  }

  if (rows.length > 0) {
    const decimalComma = resolvedDelimiter === ';';
    const rCheck = detectRStyleHeader(headers, rows, { probeLimit: 50 });
    const shiftDecision = rCheck.isRStyle ? judgeDelimitedRStyleShift(headers, rows, decimalComma, resolvedDelimiter) : 'keep';
    if (shiftDecision === 'refuse_empty') {
      throw new GenomicsFormatError(
        `Tabular header has ${headers.length} column(s) while rows have ${headers.length + 1} column(s), and neither alignment yields valid numeric values.`,
      );
    }
    if (shiftDecision === 'refuse_ambiguous') {
      throw new GenomicsFormatError(
        `Tabular header has ${headers.length} column(s) while rows have ${headers.length + 1} column(s), and alignment could not be unambiguously resolved.`,
      );
    }
    if (shiftDecision === 'shift') {
      const shifted = prependUniqueHeader(headers, 'id', '_row_id');
      headers = shifted.headers;
      warnings.push(`Detected R-style header without row-name column; prepended "${shifted.name}" header.`);
    } else {
      // Leave short rows sparse (avoid padding O(rows * cols) empty strings in memory);
      // downstream accessors handle absent trailing cells at read time.
      let extraWidthRows = 0;
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (row.length > headers.length) {
          const isSingleTrailingEmpty = row.length === headers.length + 1 && String(row[headers.length] ?? '').trim() === '';
          if (!isSingleTrailingEmpty) extraWidthRows += 1;
        }
      }
      if (extraWidthRows > 0) {
        warnings.push(`${extraWidthRows.toLocaleString()} row(s) had more columns than the ${headers.length}-column header.`);
      }
    }
  }

  return { headers, delimiter: resolvedDelimiter, rows, truncated, maxRowsLimit: maxRows, warnings };
}

function findColumn(headers, patterns, fallback = -1) {
  const lower = headers.map((h) => h.trim().toLowerCase());
  for (const pattern of patterns) {
    const idx = lower.findIndex((h) => pattern.test(h));
    if (idx !== -1) return idx;
  }
  return fallback;
}

const LOG_MEAN_HEADER_RE = /^(aveexpr|logcpm|log2mean|log10mean|log_expr|a_mean)$/i;

export function guessVolcanoColumns(headers) {
  const log2fc = findColumn(
    headers,
    [/^(log2foldchange|log2fc|avg_log2fc|avg_log2_fc|avg_logfc|logfc|lfc|beta|effect|log2_fc)$/, /^logfoldchanges$/],
    -1,
  );
  const padj = findColumn(headers, VOLCANO_ADJUSTED_P);
  const rawP = findColumn(headers, VOLCANO_RAW_P);
  const pvalue = padj !== -1 ? padj : rawP;
  const pvalueType = padj !== -1 ? 'adjusted' : rawP !== -1 ? 'raw' : null;
  const baseMean = findColumn(headers, [/^(basemean|aveexpr|logcpm|log2mean|log10mean|mean_expr|mean|a_mean)$/], -1);
  const baseMeanScale = baseMean >= 0 && LOG_MEAN_HEADER_RE.test(headers[baseMean].trim()) ? 'log' : 'linear';
  let gene = findColumn(
    headers,
    [
      /^(gene|symbol|gene_name|gene_symbol|gene_id|hgnc_symbol|mgi_symbol)$/,
      /^(feature|ensembl|probe|name)$/,
      /^names$/,
      /^(id|row_id|_row_id)$/,
    ],
    -1,
  );
  if (gene === -1 && log2fc !== 0 && pvalue !== 0) gene = 0;
  return { gene, log2fc, pvalue, pvalueType, baseMean, baseMeanScale };
}

/**
 * Analyze a precomputed differential expression table for Volcano and MA plots.
 */
export function analyzeVolcanoTable(
  table,
  {
    geneCol,
    log2fcCol,
    pvalueCol,
    baseMeanCol,
    fcThreshold = 1.0,
    pThreshold = 0.05,
    topLabelCount = 12,
  } = {},
) {
  if (!Number.isFinite(fcThreshold) || fcThreshold < 0) {
    throw new GenomicsFormatError(`Invalid fold-change threshold: ${fcThreshold}`);
  }
  if (!Number.isFinite(pThreshold) || pThreshold <= 0 || pThreshold > 1) {
    throw new GenomicsFormatError(`Invalid p-value threshold: ${pThreshold}`);
  }
  const guessed = guessVolcanoColumns(table.headers);
  const iGene = geneCol !== undefined ? geneCol : guessed.gene;
  const iFc = log2fcCol !== undefined ? log2fcCol : guessed.log2fc;
  const iP = pvalueCol !== undefined ? pvalueCol : guessed.pvalue;
  const iMean = baseMeanCol !== undefined ? baseMeanCol : guessed.baseMean;

  if (iFc < 0 || iFc >= table.headers.length || iP < 0 || iP >= table.headers.length) {
    throw new GenomicsFormatError(
      `Could not identify required log2FC and p-value columns in headers: ${table.headers.join(', ')}`,
    );
  }
  const baseMeanScale = iMean >= 0 && LOG_MEAN_HEADER_RE.test(table.headers[iMean].trim()) ? 'log' : 'linear';
  const pvalueType = pvalueCol !== undefined
    ? (/^(padj|fdr|adj|p_val_adj|pvals_adj|qval|q_val|p_adj|bh|bonf)/i.test(table.headers[iP]) ? 'adjusted' : 'raw')
    : guessed.pvalueType ?? 'raw';

  const decimalComma = table.delimiter === ';';
  const numOpts = decimalComma ? { decimalComma: true } : undefined;

  // Scanpy and Seurat can stack several comparisons in one results table.
  const comparisonColumns = [/^group$/, /^cluster$/]
    .map((pattern) => findColumn(table.headers, [pattern]))
    .filter((index) => index >= 0 && index !== iGene)
    .map((index) => ({ index, values: new Set() }));
  const seenGenes = new Set();
  let repeatedGene = false;

  // Pass 1: collect valid rows & discover smallest non-zero p-value so p=0 does not squash y-axis to 300.
  const validEntries = [];
  let skippedRows = 0;
  let minNonZeroP = Infinity;
  let zeroPCount = 0;

  for (let r = 0; r < table.rows.length; r++) {
    const row = table.rows[r];
    const fc = parseNullableNumber(row[iFc], numOpts);
    const p = parseNullableNumber(row[iP], numOpts);
    if (fc === null || p === null || p < 0 || p > 1) {
      skippedRows += 1;
      continue;
    }
    if (p > 0 && p < minNonZeroP) minNonZeroP = p;
    if (p === 0) zeroPCount += 1;
    const meanVal = iMean >= 0 ? parseNullableNumber(row[iMean], numOpts) : null;
    const meanCoord = meanVal === null
      ? null
      : baseMeanScale === 'log'
        ? meanVal
        : meanVal > 0 ? Math.log10(meanVal) : null;
    const gene = String(row[iGene] ?? `row_${r + 1}`).trim();
    if (comparisonColumns.length && !repeatedGene && !isMissingCell(row[iGene])) {
      repeatedGene = seenGenes.has(gene);
      seenGenes.add(gene);
    }
    for (const { index, values } of comparisonColumns) {
      if (!isMissingCell(row[index])) values.add(String(row[index]).trim());
    }
    validEntries.push({
      gene,
      log2fc: fc,
      pvalue: p,
      baseMean: meanVal,
      log10Mean: meanCoord,
    });
  }

  if (!validEntries.length) {
    throw new GenomicsFormatError('No valid numeric fold-change and p-value rows found');
  }

  const zeroPFloor = Number.isFinite(minNonZeroP)
    ? Math.max(Number.MIN_VALUE, minNonZeroP / 10)
    : 1e-300;

  const points = [];
  let upCount = 0;
  let downCount = 0;
  let nsCount = 0;
  let minFc = Infinity;
  let maxFc = -Infinity;
  let maxNegLog10P = 0;
  let hasBaseMean = false;

  for (let i = 0; i < validEntries.length; i++) {
    const item = validEntries[i];
    const clampedP = item.pvalue === 0 ? zeroPFloor : item.pvalue;
    const negLog10P = -Math.log10(clampedP);
    let direction = 'ns';
    if (item.pvalue <= pThreshold && item.log2fc >= fcThreshold) {
      direction = 'up';
      upCount += 1;
    } else if (item.pvalue <= pThreshold && item.log2fc <= -fcThreshold) {
      direction = 'down';
      downCount += 1;
    } else {
      nsCount += 1;
    }
    if (item.log2fc < minFc) minFc = item.log2fc;
    if (item.log2fc > maxFc) maxFc = item.log2fc;
    if (negLog10P > maxNegLog10P) maxNegLog10P = negLog10P;
    if (item.log10Mean !== null) hasBaseMean = true;
    points.push({
      ...item,
      negLog10P,
      direction,
    });
  }

  const significant = points
    .filter((pt) => pt.direction !== 'ns')
    .sort((a, b) => a.pvalue - b.pvalue || Math.abs(b.log2fc) - Math.abs(a.log2fc));
  const topHits = significant.slice(0, topLabelCount);

  const warnings = [...(table.warnings ?? [])];
  const combined = comparisonColumns.find(({ values }) => values.size > 1);
  if (repeatedGene && combined) {
    const column = table.headers[combined.index].trim().toLowerCase();
    const message = `${combined.values.size} comparisons plotted together. Filter to one ${column}`;
    const names = [];
    for (const value of combined.values) {
      names.push(value);
      if (names.length === 5) break;
    }
    const preview = names.join(', ') + (combined.values.size > names.length ? ', …' : '');
    // The plot shows just the first notice. Keep its text within the 90-character help limit.
    const available = 90 - message.length - 4;
    const list = preview.length > available ? preview.slice(0, available - 1) + '…' : preview;
    warnings.unshift(`${message} (${list}).`);
  }
  if (table.truncated) {
    warnings.push(`Partial table: stopped at ${(table.maxRowsLimit ?? table.rows.length).toLocaleString()} rows.`);
  }
  if (/^logfoldchanges$/i.test(table.headers[iFc].trim())) {
    warnings.push('Scanpy logfoldchanges are approximate log2 fold changes, plotted as supplied.');
  }
  if (zeroPCount > 0) {
    warnings.push(`${zeroPCount.toLocaleString()} row(s) had p = 0 and were plotted at p = ${zeroPFloor.toExponential(1)}.`);
  }

  return {
    totalRows: table.rows.length,
    validRows: points.length,
    skippedRows,
    zeroPCount,
    truncated: Boolean(table.truncated),
    maxRowsLimit: table.maxRowsLimit ?? null,
    upCount,
    downCount,
    nsCount,
    fcThreshold,
    pThreshold,
    minFc,
    maxFc,
    maxNegLog10P,
    hasBaseMean: iMean >= 0 && hasBaseMean,
    baseMeanScale,
    pvalueType,
    warnings,
    columns: {
      gene: iGene >= 0 ? table.headers[iGene] : null,
      log2fc: table.headers[iFc],
      pvalue: table.headers[iP],
      baseMean: iMean >= 0 ? table.headers[iMean] : null,
    },
    points,
    topHits,
  };
}

function normalizeChromOrder(chrom) {
  const clean = String(chrom).trim().replace(/^chr/i, '');
  const n = Number(clean);
  if (Number.isInteger(n) && n >= 1 && n <= 99) return n;
  const upper = clean.toUpperCase();
  if (upper === 'X') return 23;
  if (upper === 'Y') return 24;
  if (upper === 'MT' || upper === 'M') return 25;
  return 100;
}

// Inverse normal CDF (Acklam's rational approximation) for chi-square(1) median -> lambda_GC.
function normInv(p) {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0, -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/** Convert a two-sided p-value to chi-square(1) using the lower tail without float64 underflow. */
export function pValueToChi2(p) {
  // Clamp at 1e-300 before dividing by 2 so subnormal inputs (e.g. 5e-324) never underflow to 0 -> Infinity.
  const safeP = Math.max(1e-300, Math.min(1, p));
  if (safeP >= 1) return 0;
  const z = normInv(safeP / 2);
  return z * z;
}

export function guessGwasColumns(headers) {
  const snp = findColumn(
    headers,
    [
      /^(snp|rsid|rs_id|marker|markername|variant|variant_id)$/,
      /^(id)$/,
    ],
    -1,
  );
  const chrom = findColumn(headers, [/^(chr|#chr|chrom|#chrom|chromosome|chr_id)$/], -1);
  const pos = findColumn(headers, [/^(bp|pos|position|genpos|base_pair_location|bp_pos|ps)$/], -1);
  const pvalue = findColumn(
    headers,
    [/^(p|pval|pvalue|p_value|p-value|p_val|p\.value|p_bolt_lmm|p_bolt_lmm_inf|p_wald|p_lrt|p_score)$/],
    -1,
  );
  const log10p = findColumn(headers, [/^(log10p|neg_log10_p|mlog10p|-log10p)$/], -1);
  const test = findColumn(headers, [/^(test)$/], -1);
  return { snp, chrom, pos, pvalue, log10p, test };
}

function growArray(arr, TypedCtor) {
  const next = new TypedCtor(arr.length * 2);
  next.set(arr);
  return next;
}

const ADDITIVE_TEST_RE = /^ADD(?:-(?:FIRTH|SPA|WGR|LR|HYBRID|APPROX|SCORE|WALD|LRT))+$/;
const FALLBACK_GWAS_MODELS = ['TREND', 'ALLELIC', 'DOM', 'REC', 'GENO'];

function classifyGwasTest(rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  const upper = trimmed.toUpperCase();
  if (!upper || upper === 'NA' || upper === 'NAN' || upper === '.' || upper === 'NULL') {
    return { priority: 6, category: 'BLANK', label: trimmed };
  }
  if (upper === 'ADD' || ADDITIVE_TEST_RE.test(upper)) {
    return { priority: 0, category: 'ADD', label: trimmed };
  }
  const modelIdx = FALLBACK_GWAS_MODELS.indexOf(upper);
  if (modelIdx >= 0) {
    return { priority: modelIdx + 1, category: FALLBACK_GWAS_MODELS[modelIdx], label: trimmed };
  }
  return { priority: -1, category: 'OTHER', label: trimmed };
}

function finalizeGwas(state) {
  const {
    n,
    totalRows,
    skippedRows,
    activeTestCategory,
    filteredTestRows,
    filteredTestNames,
    initialWarnings,
    underflowCount,
    truncated,
    maxRowsLimit,
    genomeWideP,
    suggestiveP,
    maxTopHits,
    chromNamesRaw,
    chromMax,
    rawChrIds,
    rawPositions,
    rawPValues,
    rawNegLog10P,
    minNonZeroP,
    topHitsRaw,
    columns,
  } = state;

  if (n === 0) {
    if (filteredTestRows > 0) {
      throw new GenomicsFormatError(
        `No primary genetic association rows found in TEST column; filtered ${filteredTestRows.toLocaleString()} covariate/interaction row(s) (${[...filteredTestNames].join(', ')}).`,
      );
    }
    throw new GenomicsFormatError('No valid GWAS rows (chromosome, positive integer position, p-value) found');
  }

  // Display floor for plotting raw p === 0 rows when no explicit LOG10P was supplied.
  // Always at least one decade more significant than both minNonZeroP and genomeWideP so
  // underflowed hits never plot below the genome-wide significance line.
  const zeroPFloor = Math.max(
    1e-300,
    Math.min(Number.isFinite(minNonZeroP) ? minNonZeroP : genomeWideP, genomeWideP) / 10,
  );
  const zeroNegLog10 = -Math.log10(zeroPFloor);

  const chromNames = [...chromMax.keys()].sort((a, b) => {
    const oa = normalizeChromOrder(a);
    const ob = normalizeChromOrder(b);
    return oa !== ob ? oa - ob : a.localeCompare(b);
  });

  const chromOffsets = new Map();
  const chromIndexMap = new Map();
  const chromosomes = [];
  let cursor = 0;
  let maxSpan = 0;
  for (const name of chromNames) {
    const span = chromMax.get(name);
    if (span > maxSpan) maxSpan = span;
  }
  const gap = Math.max(1000, Math.round(maxSpan * 0.03));

  for (let i = 0; i < chromNames.length; i++) {
    const name = chromNames[i];
    const span = chromMax.get(name);
    chromOffsets.set(name, cursor);
    chromIndexMap.set(name, i);
    chromosomes.push({
      chrom: name,
      index: i,
      start: cursor,
      end: cursor + span,
      center: cursor + span / 2,
    });
    cursor += span + gap;
  }

  // Map raw discovery chromosome IDs -> sorted chromosome index + offset
  const rawIdToSortedIdx = new Uint16Array(chromNamesRaw.length);
  const rawIdToOffset = new Float64Array(chromNamesRaw.length);
  for (let id = 0; id < chromNamesRaw.length; id++) {
    const name = chromNamesRaw[id];
    rawIdToSortedIdx[id] = chromIndexMap.get(name);
    rawIdToOffset[id] = chromOffsets.get(name);
  }

  const totalSpan = Math.max(1, cursor - gap);
  const xCoords = new Float64Array(n);
  const yCoords = new Float32Array(n);
  const chrIndices = new Uint16Array(n);
  const pValues = new Float64Array(n);
  let maxNegLog10P = 0;
  let genomeWideCount = 0;
  let suggestiveCount = 0;

  for (let i = 0; i < n; i++) {
    const rawCid = rawChrIds[i];
    const x = rawIdToOffset[rawCid] + rawPositions[i];
    if (!Number.isFinite(x)) {
      throw new GenomicsFormatError(`Non-finite cumulative GWAS coordinate at row ${i + 1}`);
    }
    const rawP = rawPValues[i];
    const y = Number.isFinite(rawNegLog10P[i]) ? rawNegLog10P[i] : zeroNegLog10;
    xCoords[i] = x;
    yCoords[i] = y;
    chrIndices[i] = rawIdToSortedIdx[rawCid];
    // Preserve raw statistical p-values for significance counts, λGC, and QQ ordering.
    pValues[i] = rawP;
    if (y > maxNegLog10P) maxNegLog10P = y;
    if (rawP <= genomeWideP) genomeWideCount += 1;
    if (rawP <= suggestiveP) suggestiveCount += 1;
  }

  const topHits = topHitsRaw
    .map((hit) => ({
      snp: hit.snp,
      chrom: hit.chrom,
      pos: hit.pos,
      p: hit.p,
      plotP: hit.p === 0 ? zeroPFloor : hit.p,
      negLog10P: Number.isFinite(hit.negLog10P) ? hit.negLog10P : zeroNegLog10,
      x: chromOffsets.get(hit.chrom) + hit.pos,
    }))
    .sort((a, b) => a.p - b.p || b.negLog10P - a.negLog10P)
    .slice(0, maxTopHits);

  // Genomic inflation factor lambda_GC = median(chi2_obs) / 0.454936423119572
  // Because chi2(p) is strictly decreasing in p, median(chi2) is exact from the central sorted p-values.
  const sortedP = Float64Array.from(pValues).sort();
  const chi2Med = n % 2 === 1
    ? pValueToChi2(sortedP[(n - 1) >> 1])
    : 0.5 * (pValueToChi2(sortedP[(n >> 1) - 1]) + pValueToChi2(sortedP[n >> 1]));
  const lambdaGc = chi2Med / 0.454936423119572;

  // Downsample QQ points deterministically (preserve all top 500 tail points + uniform bulk sample)
  // Sort descending by observed -log10(p) so explicit LOG10P values (e.g. 400) match the Manhattan plot.
  const sortedObsNegLog10 = Float64Array.from(yCoords).sort((a, b) => b - a);
  const qqPoints = [];
  const step = Math.max(1, Math.floor(n / 2000));
  for (let i = 0; i < n; i++) {
    if (i < 500 || i % step === 0 || i === n - 1) {
      const expectedP = (i + 0.5) / n;
      qqPoints.push({
        expected: -Math.log10(expectedP),
        observed: sortedObsNegLog10[i],
      });
    }
  }

  const warnings = [...(initialWarnings ?? [])];
  if (activeTestCategory === 'ADD' && filteredTestRows > 0) {
    warnings.push(
      `Filtered ${filteredTestRows.toLocaleString()} non-ADD row(s) from TEST column (${[...filteredTestNames].join(', ')}) to keep additive SNP tests only.`,
    );
  } else if (FALLBACK_GWAS_MODELS.includes(activeTestCategory)) {
    if (filteredTestRows > 0) {
      warnings.push(
        `No additive (TEST=ADD) rows found; using TEST=${activeTestCategory} genetic model and filtered ${filteredTestRows.toLocaleString()} row(s) from other TEST values (${[...filteredTestNames].join(', ')}).`,
      );
    } else {
      warnings.push(`No additive (TEST=ADD) rows found; using TEST=${activeTestCategory} genetic model.`);
    }
  } else if (activeTestCategory === 'BLANK' && filteredTestRows > 0) {
    warnings.push(
      `Filtered ${filteredTestRows.toLocaleString()} covariate/interaction row(s) from TEST column (${[...filteredTestNames].join(', ')}).`,
    );
  }
  if (truncated) {
    warnings.push(`Partial scan: stopped at ${(maxRowsLimit ?? totalRows).toLocaleString()} rows; λGC and Manhattan reflect scanned rows only.`);
  }
  if (underflowCount > 0) {
    warnings.push(`${underflowCount.toLocaleString()} variant(s) had underflowed p = 0 (kept as p = 0 for counts/export; plotted at p = ${zeroPFloor.toExponential(1)} when LOG10P is absent).`);
  }

  return {
    totalRows,
    validRows: n,
    skippedRows,
    underflowCount,
    truncated: Boolean(truncated),
    maxRowsLimit: maxRowsLimit ?? null,
    genomeWideP,
    suggestiveP,
    genomeWideCount,
    suggestiveCount,
    lambdaGc,
    maxNegLog10P,
    totalSpan,
    chromosomes,
    xCoords,
    yCoords,
    chrIndices,
    topHits,
    qqPoints,
    warnings,
    columns,
  };
}

function createGwasBucket(initialCapacity, { suggestiveP, maxTopHits }) {
  let cap = Math.max(256, initialCapacity);
  let rawChrIds = new Uint16Array(cap);
  let rawPositions = new Float64Array(cap);
  let rawPValues = new Float64Array(cap);
  let rawNegLog10P = new Float64Array(cap);

  const chromIdMap = new Map();
  const chromNamesRaw = [];
  const chromMax = new Map();
  const topHitsRaw = [];
  const hitPoolLimit = Math.max(maxTopHits * 4, 2000);

  let n = 0;
  let underflowCount = 0;
  let minNonZeroP = Infinity;

  function add(chrom, pos, p, negLog10, isUnderflow, snpLabel) {
    if (isUnderflow) underflowCount += 1;
    else if (p > 0 && p < minNonZeroP) minNonZeroP = p;

    if (n === cap) {
      rawChrIds = growArray(rawChrIds, Uint16Array);
      rawPositions = growArray(rawPositions, Float64Array);
      rawPValues = growArray(rawPValues, Float64Array);
      rawNegLog10P = growArray(rawNegLog10P, Float64Array);
      cap *= 2;
    }

    let cid = chromIdMap.get(chrom);
    if (cid === undefined) {
      cid = chromNamesRaw.length;
      if (cid >= 65535) {
        throw new GenomicsLimitError('GWAS input exceeds 65,535 distinct contigs/chromosomes');
      }
      chromIdMap.set(chrom, cid);
      chromNamesRaw.push(chrom);
    }

    rawChrIds[n] = cid;
    rawPositions[n] = pos;
    rawPValues[n] = p;
    rawNegLog10P[n] = negLog10;
    n += 1;

    const prevMax = chromMax.get(chrom) ?? 0;
    if (pos > prevMax) chromMax.set(chrom, pos);

    if (p <= suggestiveP) {
      topHitsRaw.push({
        snp: snpLabel,
        chrom,
        pos,
        p,
        negLog10P: negLog10,
      });
      if (topHitsRaw.length > hitPoolLimit) {
        topHitsRaw.sort((a, b) => a.p - b.p || (Number.isFinite(b.negLog10P) ? b.negLog10P : Infinity) - (Number.isFinite(a.negLog10P) ? a.negLog10P : Infinity));
        topHitsRaw.length = maxTopHits;
      }
    }
  }

  return {
    add,
    getState: () => ({
      n,
      underflowCount,
      minNonZeroP,
      chromNamesRaw,
      chromMax,
      rawChrIds,
      rawPositions,
      rawPValues,
      rawNegLog10P,
      topHitsRaw,
    }),
  };
}

function createGwasCollector(headers, options = {}) {
  const {
    snpCol,
    chromCol,
    posCol,
    pvalueCol,
    log10pCol,
    testCol,
    decimalComma = false,
    initialWarnings = [],
    genomeWideP = 5e-8,
    suggestiveP = 1e-5,
    maxTopHits = 500,
    initialCapacity = 4096,
  } = options;

  if (!Number.isFinite(genomeWideP) || genomeWideP <= 0 || genomeWideP > 1) {
    throw new GenomicsFormatError(`Invalid genome-wide p-value threshold: ${genomeWideP}`);
  }
  if (!Number.isFinite(suggestiveP) || suggestiveP <= 0 || suggestiveP > 1) {
    throw new GenomicsFormatError(`Invalid suggestive p-value threshold: ${suggestiveP}`);
  }
  if (suggestiveP < genomeWideP) {
    throw new GenomicsFormatError(
      `Suggestive p-value threshold (${suggestiveP}) must be greater than or equal to genome-wide threshold (${genomeWideP})`,
    );
  }

  const guessed = guessGwasColumns(headers);
  const iSnp = snpCol !== undefined ? snpCol : guessed.snp;
  const iChr = chromCol !== undefined ? chromCol : guessed.chrom;
  const iPos = posCol !== undefined ? posCol : guessed.pos;
  const iP = pvalueCol !== undefined ? pvalueCol : guessed.pvalue;
  const iLog10P = log10pCol !== undefined ? log10pCol : (iP === -1 ? guessed.log10p : -1);
  const iTest = testCol !== undefined ? testCol : guessed.test;

  if (iChr < 0 || iChr >= headers.length || iPos < 0 || iPos >= headers.length || (iP < 0 && iLog10P < 0)) {
    throw new GenomicsFormatError(
      `Could not identify required GWAS columns (CHR, BP/POS, P or LOG10P) in headers: ${headers.join(', ')}`,
    );
  }

  const useLog10P = iP < 0 && iLog10P >= 0;
  const numOpts = decimalComma ? { decimalComma: true } : undefined;
  const bucketOpts = { suggestiveP, maxTopHits };

  let totalRows = options.initialTotalRows ?? 0;
  let skippedRows = options.initialSkippedRows ?? 0;
  let filteredTestRows = 0;
  const filteredTestNames = new Set();

  let bestPriority = iTest >= 0 ? 7 : 0;
  let activeCategory = iTest >= 0 ? null : 'NONE';
  let activeBucket = iTest >= 0 ? null : createGwasBucket(initialCapacity, bucketOpts);

  function recordFilteredTest(label, count = 1) {
    filteredTestRows += count;
    skippedRows += count;
    if (label && filteredTestNames.size < 6) filteredTestNames.add(label);
  }

  function pushRow(row) {
    totalRows += 1;
    let testInfo = null;
    if (iTest >= 0) {
      testInfo = classifyGwasTest(row[iTest]);
      if (testInfo.priority < 0 || testInfo.priority > bestPriority) {
        recordFilteredTest(testInfo.label || testInfo.category);
        return;
      }
    }

    const chrom = String(row[iChr] ?? '').trim();
    const pos = parseNullableNumber(row[iPos], numOpts);
    if (!chrom || pos === null || !Number.isSafeInteger(pos) || pos < 1) {
      skippedRows += 1;
      return;
    }

    let p;
    let negLog10;
    let isUnderflow = false;
    if (useLog10P) {
      const lp = parseNullableNumber(row[iLog10P], numOpts);
      if (lp === null || lp < 0) {
        skippedRows += 1;
        return;
      }
      negLog10 = lp;
      p = 10 ** (-lp);
      if (p === 0) isUnderflow = true;
    } else {
      const parsedP = parseNullableNumber(row[iP], numOpts);
      if (parsedP === null || parsedP < 0 || parsedP > 1) {
        skippedRows += 1;
        return;
      }
      p = parsedP;
      if (p === 0) {
        isUnderflow = true;
        negLog10 = NaN; // resolved against zeroPFloor during finalize
      } else {
        negLog10 = -Math.log10(p);
      }
    }

    if (iTest >= 0 && testInfo.priority < bestPriority) {
      if (activeBucket) {
        const prevCount = activeBucket.getState().n;
        if (prevCount > 0) recordFilteredTest(activeCategory, prevCount);
      }
      bestPriority = testInfo.priority;
      activeCategory = testInfo.category;
      activeBucket = createGwasBucket(initialCapacity, bucketOpts);
    }

    const snpLabel = iSnp >= 0 ? String(row[iSnp] ?? `${chrom}:${pos}`).trim() : `${chrom}:${pos}`;
    activeBucket.add(chrom, pos, p, negLog10, isUnderflow, snpLabel);
  }

  function finish({ truncated = false, maxRowsLimit = null } = {}) {
    const emptyState = {
      n: 0,
      underflowCount: 0,
      minNonZeroP: Infinity,
      chromNamesRaw: [],
      chromMax: new Map(),
      rawChrIds: new Uint16Array(0),
      rawPositions: new Float64Array(0),
      rawPValues: new Float64Array(0),
      rawNegLog10P: new Float64Array(0),
      topHitsRaw: [],
    };
    const bucketState = activeBucket ? activeBucket.getState() : emptyState;
    return finalizeGwas({
      ...bucketState,
      totalRows,
      skippedRows,
      activeTestCategory: activeCategory,
      filteredTestRows,
      filteredTestNames,
      initialWarnings,
      truncated,
      maxRowsLimit,
      genomeWideP,
      suggestiveP,
      maxTopHits,
      columns: {
        snp: iSnp >= 0 ? headers[iSnp] : null,
        chrom: headers[iChr],
        pos: headers[iPos],
        pvalue: useLog10P ? headers[iLog10P] : headers[iP],
        isLog10P: useLog10P,
      },
    });
  }

  return { pushRow, finish, getRowCount: () => totalRows };
}

/**
 * Analyze an already-parsed GWAS table for Manhattan and QQ plots.
 */
export function analyzeGwasTable(table, options = {}) {
  const collector = createGwasCollector(table.headers, {
    ...options,
    decimalComma: table.delimiter === ';',
    initialWarnings: table.warnings ?? [],
    initialCapacity: Math.min(Math.max(256, table.rows.length), 1_000_000),
  });
  for (let r = 0; r < table.rows.length; r++) {
    collector.pushRow(table.rows[r]);
  }
  return collector.finish({
    truncated: Boolean(table.truncated),
    maxRowsLimit: table.maxRowsLimit ?? null,
  });
}

/**
 * Stream a GWAS summary statistics file directly into compact typed arrays without
 * retaining raw row strings in memory.
 */
export async function analyzeGwasStream(
  source,
  {
    delimiter = 'auto',
    maxRows = DEFAULT_MAX_TABLE_ROWS,
    maxDecompressedBytes = Infinity,
    signal,
    onRawBytes,
    ...analysisOptions
  } = {},
) {
  let headers = null;
  let resolvedDelimiter = delimiter;
  let collector = null;
  let truncated = false;
  const initialBuffer = [];
  const PROBE_ROWS = 50;
  const MAX_DEFERRED_BUFFER = 256;
  let resolvingRStyle = false;
  const informativeBuffer = [];
  let deferredTotalRows = 0;
  let deferredSkippedRows = 0;
  let shiftedGuess = null;
  let unshiftedGuess = null;
  let hasShiftedCols = false;
  let hasUnshiftedCols = false;
  let unshiftedDisqualified = false;
  let shiftedDisqualified = false;
  const streamStats = createGwasProbeStats();

  function updateDisqualification() {
    const unshiftedNoEvidence = streamStats.unshiftedChromPlausible === 0
      || (streamStats.shiftedSnpNonNumeric >= PROBE_ROWS && streamStats.unshiftedSnpNonNumeric === 0);
    const shiftedNoEvidence = streamStats.shiftedChromPlausible === 0
      || (streamStats.unshiftedSnpNonNumeric >= PROBE_ROWS && streamStats.shiftedSnpNonNumeric === 0);
    if (
      !unshiftedDisqualified
      && streamStats.shiftedOk === 0
      && streamStats.shiftedNaStructural >= PROBE_ROWS
      && streamStats.shiftedViolations === 0
      && unshiftedNoEvidence
      && (streamStats.unshiftedViolations > 0 || streamStats.unshiftedOk >= PROBE_ROWS)
    ) {
      // Unshifted alignment has no chromosome/SNP evidence across >=50 rows while shifted rows are structurally valid
      // with missing P/LOG10P; discard buffered unshifted-only rows so subsequent NA rows run in O(1) memory/time.
      unshiftedDisqualified = true;
      deferredTotalRows += informativeBuffer.length;
      deferredSkippedRows += informativeBuffer.length;
      informativeBuffer.length = 0;
    } else if (
      !shiftedDisqualified
      && streamStats.unshiftedOk === 0
      && streamStats.unshiftedNaStructural >= PROBE_ROWS
      && streamStats.unshiftedViolations === 0
      && shiftedNoEvidence
      && (streamStats.shiftedViolations > 0 || streamStats.shiftedOk >= PROBE_ROWS)
    ) {
      shiftedDisqualified = true;
      deferredTotalRows += informativeBuffer.length;
      deferredSkippedRows += informativeBuffer.length;
      informativeBuffer.length = 0;
    }
  }

  function recordDeferredProbeRow(row, numOpts) {
    const sInfo = (!shiftedDisqualified && hasShiftedCols)
      ? classifyGwasRowForGuess(row, shiftedGuess, numOpts)
      : { status: 'missing', chromPlausible: false };
    const uInfo = (!unshiftedDisqualified && hasUnshiftedCols)
      ? classifyGwasRowForGuess(row, unshiftedGuess, numOpts)
      : { status: 'missing', chromPlausible: false };

    if (!shiftedDisqualified) {
      if (sInfo.status === 'valid') {
        streamStats.shiftedOk += 1;
        if (sInfo.chromPlausible) streamStats.shiftedChromPlausible += 1;
        if (shiftedGuess.snp >= 0 && !isMissingCell(row[shiftedGuess.snp]) && parseNullableNumber(row[shiftedGuess.snp], numOpts) === null) {
          streamStats.shiftedSnpNonNumeric += 1;
        }
      } else if (sInfo.status === 'na_structural') {
        streamStats.shiftedNaStructural += 1;
        if (shiftedGuess.snp >= 0 && !isMissingCell(row[shiftedGuess.snp]) && parseNullableNumber(row[shiftedGuess.snp], numOpts) === null) {
          streamStats.shiftedSnpNonNumeric += 1;
        }
      } else if (sInfo.status === 'violation') {
        streamStats.shiftedViolations += 1;
      }
    }

    if (!unshiftedDisqualified) {
      if (uInfo.status === 'valid') {
        streamStats.unshiftedOk += 1;
        if (uInfo.chromPlausible) streamStats.unshiftedChromPlausible += 1;
        if (unshiftedGuess.snp >= 0 && !isMissingCell(row[unshiftedGuess.snp]) && parseNullableNumber(row[unshiftedGuess.snp], numOpts) === null) {
          streamStats.unshiftedSnpNonNumeric += 1;
        }
      } else if (uInfo.status === 'na_structural') {
        streamStats.unshiftedNaStructural += 1;
        if (unshiftedGuess.snp >= 0 && !isMissingCell(row[unshiftedGuess.snp]) && parseNullableNumber(row[unshiftedGuess.snp], numOpts) === null) {
          streamStats.unshiftedSnpNonNumeric += 1;
        }
      } else if (uInfo.status === 'violation') {
        streamStats.unshiftedViolations += 1;
      }
    }

    const keepForShift = !shiftedDisqualified && sInfo.status === 'valid';
    const keepForUnshift = !unshiftedDisqualified && uInfo.status === 'valid';
    if (keepForShift || keepForUnshift) {
      informativeBuffer.push(row);
      return true;
    }
    deferredTotalRows += 1;
    deferredSkippedRows += 1;
    return false;
  }

  function initCollector(decision, rowsToFlush, preTotalRows = 0, preSkippedRows = 0) {
    const decimalComma = resolvedDelimiter === ';';
    const initialWarnings = [];
    if (decision === 'shift') {
      const shifted = prependUniqueHeader(headers, 'row_id', '_row_id');
      headers = shifted.headers;
      initialWarnings.push(`Detected R-style header without row-name column; prepended "${shifted.name}" header.`);
    }
    collector = createGwasCollector(headers, {
      ...analysisOptions,
      decimalComma,
      initialWarnings,
      initialTotalRows: preTotalRows,
      initialSkippedRows: preSkippedRows,
    });
    for (let i = 0; i < rowsToFlush.length; i++) {
      collector.pushRow(rowsToFlush[i]);
    }
    rowsToFlush.length = 0;
  }

  function tryResolveInitialBuffer(atEof) {
    const decimalComma = resolvedDelimiter === ';';
    if (initialBuffer.length === 0) {
      initCollector('keep', initialBuffer);
      return;
    }
    const rCheck = detectRStyleHeader(headers, initialBuffer, { probeLimit: PROBE_ROWS });
    if (!rCheck.isRStyle) {
      initCollector('keep', initialBuffer);
      return;
    }
    const decision = judgeGwasRStyleShift(headers, initialBuffer, decimalComma);
    if (decision === 'shift' || decision === 'keep') {
      initCollector(decision, initialBuffer);
      return;
    }
    if (decision === null) {
      initCollector('keep', initialBuffer);
      return;
    }
    if (atEof) {
      throw new GenomicsFormatError(
        `GWAS header has ${headers.length} column(s) while rows have ${headers.length + 1} column(s), and neither alignment yields valid chromosome, position, and p-value rows.`,
      );
    }
    // First 50 R-width rows were inconclusive (e.g. leading P/LOG10P=NA rows): enter O(1) streaming resolution.
    resolvingRStyle = true;
    shiftedGuess = guessGwasColumns(['row_id', ...headers]);
    unshiftedGuess = guessGwasColumns(headers);
    hasShiftedCols = shiftedGuess.chrom >= 0 && shiftedGuess.pos >= 0 && (shiftedGuess.pvalue >= 0 || shiftedGuess.log10p >= 0);
    hasUnshiftedCols = unshiftedGuess.chrom >= 0 && unshiftedGuess.pos >= 0 && (unshiftedGuess.pvalue >= 0 || unshiftedGuess.log10p >= 0);
    streamStats.seqRowNums = isSequentialOneBasedIntegers(initialBuffer, 0, { limit: initialBuffer.length });
    const numOpts = decimalComma ? { decimalComma: true } : undefined;
    for (let i = 0; i < initialBuffer.length; i++) {
      recordDeferredProbeRow(initialBuffer[i], numOpts);
    }
    initialBuffer.length = 0;
    updateDisqualification();
  }

  for await (const line of streamLines(source, { maxDecompressedBytes, signal, onRawBytes })) {
    if (!line.trim()) continue;
    if (headers === null) {
      if (line.trimStart().startsWith('##')) continue;
      if (resolvedDelimiter === 'auto') resolvedDelimiter = detectDelimiter(line);
      headers = trimTrailingEmptyHeaders(splitDelimitedLine(line, resolvedDelimiter).map((h) => h.trim()));
      if (headers.length < 3) {
        throw new GenomicsFormatError('GWAS table must contain at least 3 columns (CHR, BP, P)');
      }
      continue;
    }
    if (!collector) {
      if (!resolvingRStyle) {
        if (initialBuffer.length >= maxRows) {
          truncated = true;
          break;
        }
        initialBuffer.push(splitDelimitedLine(line, resolvedDelimiter));
        if (initialBuffer.length >= PROBE_ROWS) {
          tryResolveInitialBuffer(false);
        }
        continue;
      }
      // Bounded O(1)-per-row streaming resolution after leading NA/invalid R-width rows
      if (deferredTotalRows + informativeBuffer.length >= maxRows) {
        truncated = true;
        break;
      }
      const row = splitDelimitedLine(line, resolvedDelimiter);
      const decimalComma = resolvedDelimiter === ';';
      const numOpts = decimalComma ? { decimalComma: true } : undefined;
      const buffered = recordDeferredProbeRow(row, numOpts);
      updateDisqualification();
      if (buffered) {
        const decision = decideGwasAlignmentFromStats(headers, streamStats, {
          unshiftedDisqualified,
          shiftedDisqualified,
        });
        if (decision === 'shift' || decision === 'keep') {
          initCollector(decision, informativeBuffer, deferredTotalRows, deferredSkippedRows);
          resolvingRStyle = false;
        } else if (informativeBuffer.length >= MAX_DEFERRED_BUFFER) {
          throw new GenomicsFormatError(
            `GWAS header has ${headers.length} column(s) while rows have ${headers.length + 1} column(s), and alignment could not be resolved within the first ${(deferredTotalRows + informativeBuffer.length).toLocaleString()} rows.`,
          );
        }
      }
      continue;
    }
    if (collector.getRowCount() >= maxRows) {
      truncated = true;
      break;
    }
    collector.pushRow(splitDelimitedLine(line, resolvedDelimiter));
  }

  if (headers === null) {
    throw new GenomicsFormatError('Empty GWAS summary file', 'EMPTY_TABLE');
  }
  if (!collector) {
    if (resolvingRStyle) {
      const decision = decideGwasAlignmentFromStats(headers, streamStats, {
        unshiftedDisqualified,
        shiftedDisqualified,
      });
      if (decision !== 'shift' && decision !== 'keep') {
        throw new GenomicsFormatError(
          `GWAS header has ${headers.length} column(s) while rows have ${headers.length + 1} column(s), and neither alignment yields valid chromosome, position, and p-value rows.`,
        );
      }
      initCollector(decision, informativeBuffer, deferredTotalRows, deferredSkippedRows);
    } else {
      tryResolveInitialBuffer(true);
    }
  }
  return collector.finish({ truncated, maxRowsLimit: maxRows });
}

// Recognize the same signed decimal forms on import and on spreadsheet-safe
// export. In particular, +2 and -.5 are measurements, whereas +2+3 is a formula.
export function isDecimal(text) {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text.trim());
}

/**
 * Formula-injection-safe CSV/TSV cell escaping (prefixes leading =, +, -, @ with ',
 * including after leading whitespace or NBSP, while preserving ordinary numeric literals).
 */
export function escapeTabularCell(value, delimiter = ',') {
  if (value === null || value === undefined) return '';
  let str = String(value);
  const isBareStrand = str === '+' || str === '-';
  if (!isDecimal(str) && !isBareStrand && (/^[\s\u00a0]*[=+\-@]/.test(str) || /^[\t\r\n]/.test(str))) {
    str = `'${str}`;
  }
  if (str.includes(delimiter) || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

export function serializeDelimited(headers, rows, delimiter = ',') {
  if (rows.length > DEFAULT_MAX_TABLE_ROWS) {
    throw new GenomicsLimitError(`Export exceeds ${DEFAULT_MAX_TABLE_ROWS} row limit`);
  }
  const nCols = headers.length;
  const lines = [headers.map((h) => escapeTabularCell(h, delimiter)).join(delimiter)];
  for (const row of rows) {
    const out = new Array(Math.max(nCols, row.length));
    for (let c = 0; c < out.length; c++) {
      out[c] = escapeTabularCell(row[c] ?? '', delimiter);
    }
    lines.push(out.join(delimiter));
  }
  return `${lines.join('\n')}\n`;
}
