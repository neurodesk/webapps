import { GenomicsFormatError, GenomicsLimitError, streamLines } from './io.js';

export const DEFAULT_MAX_TABLE_ROWS = 1_000_000;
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
  const tabs = (headerLine.match(/\t/g) ?? []).length;
  const commas = (headerLine.match(/,/g) ?? []).length;
  const semis = (headerLine.match(/;/g) ?? []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return '\t';
  if (commas >= semis && commas > 0) return ',';
  if (semis > 0) return ';';
  if (/\s/.test(headerLine.trim())) return 'whitespace';
  return '\t';
}

const DECIMAL_COMMA_RE = /^[+-]?(?:\d+,\d*|\d*,\d+)(?:e[+-]?\d+)?$/i;

export function parseNullableNumber(value, { decimalComma = false } = {}) {
  if (value === undefined || value === null) return null;
  let t = String(value).trim();
  if (!t || /^(na|nan|null|\.|inf|-inf)$/i.test(t)) return null;
  if (decimalComma && DECIMAL_COMMA_RE.test(t)) {
    t = t.replace(',', '.');
  }
  const num = Number(t);
  return Number.isFinite(num) ? num : null;
}

/**
 * Parse a delimited table into headers + rows up to `maxRows`.
 */
export async function parseDelimitedTable(
  source,
  { delimiter = 'auto', maxRows = DEFAULT_MAX_TABLE_ROWS, maxDecompressedBytes = Infinity, signal, onRawBytes } = {},
) {
  let headers = null;
  let resolvedDelimiter = delimiter;
  const rows = [];
  const warnings = [];
  let truncated = false;

  for await (const line of streamLines(source, { maxDecompressedBytes, signal, onRawBytes })) {
    if (!line.trim()) continue;
    if (headers === null) {
      if (line.trimStart().startsWith('##')) continue;
      if (resolvedDelimiter === 'auto') resolvedDelimiter = detectDelimiter(line);
      headers = splitDelimitedLine(line, resolvedDelimiter).map((h) => h.trim());
      if (headers.length < 2) {
        throw new GenomicsFormatError('Delimited table must contain at least 2 columns');
      }
      continue;
    }
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    rows.push(splitDelimitedLine(line, resolvedDelimiter));
  }

  if (!headers) {
    throw new GenomicsFormatError('Empty tabular file', 'EMPTY_TABLE');
  }

  if (rows.length > 0) {
    const probeLimit = Math.min(rows.length, 50);
    let exactWidth = 0;
    let extraNonEmpty = 0;
    let extraTrailingEmpty = 0;
    let otherWidth = 0;
    for (let r = 0; r < probeLimit; r++) {
      const row = rows[r];
      if (row.length === headers.length) {
        exactWidth += 1;
      } else if (row.length === headers.length + 1) {
        if (String(row[row.length - 1] ?? '').trim() !== '') extraNonEmpty += 1;
        else extraTrailingEmpty += 1;
      } else {
        otherWidth += 1;
      }
    }
    if (extraNonEmpty > 0 && exactWidth === 0 && otherWidth === 0) {
      const rowHeader = headers.some((h) => h.toLowerCase() === 'id') ? '_row_id' : 'id';
      headers = [rowHeader, ...headers];
      warnings.push(`Detected R-style header without row-name column; prepended "${rowHeader}" header.`);
    } else if (exactWidth === 0 && extraTrailingEmpty === 0) {
      throw new GenomicsFormatError(
        `Tabular header has ${headers.length} column(s), but data rows have ${rows[0].length} column(s).`,
      );
    } else if (extraNonEmpty > 0 && exactWidth > 0) {
      throw new GenomicsFormatError(
        `Inconsistent column counts across rows: header has ${headers.length} column(s), but data rows vary between ${headers.length} and ${headers.length + 1}.`,
      );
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
  const log2fc = findColumn(headers, [/^(log2foldchange|log2fc|logfc|lfc|beta|effect|log2_fc)$/], -1);
  const padj = findColumn(headers, [/^(padj|fdr|adj\.?p\.?val|qvalue|q_val|p_adj|bh|bonferroni)$/], -1);
  const rawP = findColumn(headers, [/^(pvalue|pval|p_val|p\.value|p)$/], -1);
  const pvalue = padj !== -1 ? padj : rawP;
  const pvalueType = padj !== -1 ? 'adjusted' : rawP !== -1 ? 'raw' : null;
  const baseMean = findColumn(headers, [/^(basemean|aveexpr|logcpm|log2mean|log10mean|mean_expr|mean|a_mean)$/], -1);
  const baseMeanScale = baseMean >= 0 && LOG_MEAN_HEADER_RE.test(headers[baseMean].trim()) ? 'log' : 'linear';
  let gene = findColumn(headers, [/^(gene|symbol|gene_name|gene_id|id|feature|name|ensembl|probe)$/], -1);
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
    ? (/^(padj|fdr|adj|qval|q_val|p_adj|bh|bonf)/i.test(table.headers[iP]) ? 'adjusted' : 'raw')
    : guessed.pvalueType ?? 'raw';

  const decimalComma = table.delimiter === ';';
  const numOpts = decimalComma ? { decimalComma: true } : undefined;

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
    validEntries.push({
      gene: iGene >= 0 ? String(row[iGene] ?? `row_${r + 1}`).trim() : `row_${r + 1}`,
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
  if (table.truncated) {
    warnings.push(`Partial table: stopped at ${(table.maxRowsLimit ?? table.rows.length).toLocaleString()} rows.`);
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
  const snp = findColumn(headers, [/^(snp|rsid|rs_id|marker|markername|variant|variant_id|id)$/], -1);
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

function finalizeGwas(state) {
  const {
    n,
    totalRows,
    skippedRows,
    skippedNonAdd,
    nonAddTests,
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
    if (skippedNonAdd > 0) {
      throw new GenomicsFormatError(
        `No additive (TEST=ADD) GWAS rows found; filtered ${skippedNonAdd.toLocaleString()} row(s) with TEST values: ${[...nonAddTests].join(', ')}.`,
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
  if (skippedNonAdd > 0) {
    warnings.push(
      `Filtered ${skippedNonAdd.toLocaleString()} non-ADD row(s) from TEST column (${[...nonAddTests].join(', ')}) to keep additive SNP tests only.`,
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
  const nonAddTests = new Set();

  let n = 0;
  let totalRows = 0;
  let skippedRows = 0;
  let skippedNonAdd = 0;
  let underflowCount = 0;
  let minNonZeroP = Infinity;

  function pushRow(row) {
    totalRows += 1;
    if (iTest >= 0) {
      const testVal = String(row[iTest] ?? '').trim();
      if (testVal && !/^ADD(?:-(?:FIRTH|SPA))?$/i.test(testVal)) {
        skippedNonAdd += 1;
        skippedRows += 1;
        if (nonAddTests.size < 5) nonAddTests.add(testVal);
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
    if (useLog10P) {
      const lp = parseNullableNumber(row[iLog10P], numOpts);
      if (lp === null || lp < 0) {
        skippedRows += 1;
        return;
      }
      negLog10 = lp;
      p = 10 ** (-lp);
      if (p === 0) underflowCount += 1;
      else if (p < minNonZeroP) minNonZeroP = p;
    } else {
      const parsedP = parseNullableNumber(row[iP], numOpts);
      if (parsedP === null || parsedP < 0 || parsedP > 1) {
        skippedRows += 1;
        return;
      }
      p = parsedP;
      if (p === 0) {
        underflowCount += 1;
        negLog10 = NaN; // resolved against zeroPFloor during finalize
      } else {
        if (p < minNonZeroP) minNonZeroP = p;
        negLog10 = -Math.log10(p);
      }
    }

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
        snp: iSnp >= 0 ? String(row[iSnp] ?? `${chrom}:${pos}`).trim() : `${chrom}:${pos}`,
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

  function finish({ truncated = false, maxRowsLimit = null } = {}) {
    return finalizeGwas({
      n,
      totalRows,
      skippedRows,
      skippedNonAdd,
      nonAddTests,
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

  for await (const line of streamLines(source, { maxDecompressedBytes, signal, onRawBytes })) {
    if (!line.trim()) continue;
    if (headers === null) {
      if (line.trimStart().startsWith('##')) continue;
      if (resolvedDelimiter === 'auto') resolvedDelimiter = detectDelimiter(line);
      headers = splitDelimitedLine(line, resolvedDelimiter).map((h) => h.trim());
      if (headers.length < 3) {
        throw new GenomicsFormatError('GWAS table must contain at least 3 columns (CHR, BP, P)');
      }
      collector = createGwasCollector(headers, {
        ...analysisOptions,
        decimalComma: resolvedDelimiter === ';',
      });
      continue;
    }
    if (collector.getRowCount() >= maxRows) {
      truncated = true;
      break;
    }
    collector.pushRow(splitDelimitedLine(line, resolvedDelimiter));
  }

  if (!collector) {
    throw new GenomicsFormatError('Empty GWAS summary file', 'EMPTY_TABLE');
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
  const lines = [headers.map((h) => escapeTabularCell(h, delimiter)).join(delimiter)];
  for (const row of rows) {
    lines.push(row.map((cell) => escapeTabularCell(cell, delimiter)).join(delimiter));
  }
  return `${lines.join('\n')}\n`;
}
