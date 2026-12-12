import { GenomicsFormatError, GenomicsLimitError, streamLines } from './io.js';

export const DEFAULT_MAX_TABLE_ROWS = 1_000_000;

/** Parse a single RFC 4180 CSV or TSV line respecting quoted fields and escaped quotes. */
export function splitDelimitedLine(line, delimiter) {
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
    } else {
      cur += ch;
    }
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
  return '\t';
}

export function parseNullableNumber(value) {
  if (value === undefined || value === null) return null;
  const t = String(value).trim();
  if (!t || /^(na|nan|null|\.|inf|-inf)$/i.test(t)) return null;
  const num = Number(t);
  return Number.isFinite(num) ? num : null;
}

/**
 * Parse a delimited table into headers + rows up to `maxRows`.
 */
export async function parseDelimitedTable(
  source,
  { delimiter = 'auto', maxRows = DEFAULT_MAX_TABLE_ROWS, maxDecompressedBytes = 128 * 1024 * 1024, signal } = {},
) {
  let headers = null;
  let resolvedDelimiter = delimiter;
  const rows = [];
  let truncated = false;

  for await (const line of streamLines(source, { maxDecompressedBytes, signal })) {
    if (!line.trim()) continue;
    if (headers === null) {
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
  return { headers, delimiter: resolvedDelimiter, rows, truncated };
}

function findColumn(headers, patterns, fallback = -1) {
  const lower = headers.map((h) => h.toLowerCase());
  for (const pattern of patterns) {
    const idx = lower.findIndex((h) => pattern.test(h));
    if (idx !== -1) return idx;
  }
  return fallback;
}

export function guessVolcanoColumns(headers) {
  return {
    gene: findColumn(headers, [/^(gene|symbol|gene_name|gene_id|id|feature|name)$/], 0),
    log2fc: findColumn(headers, [/^(log2foldchange|log2fc|logfc|lfc|beta|effect)$/], Math.min(1, headers.length - 1)),
    pvalue: findColumn(headers, [/^(padj|fdr|adj\.?p\.?val|qvalue|q_val|p_adj)$/], findColumn(headers, [/^(pvalue|pval|p_val|p)$/], Math.min(2, headers.length - 1))),
    baseMean: findColumn(headers, [/^(basemean|aveexpr|logcpm|mean_expr|mean)$/], -1),
  };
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
    baseMeanCol = -1,
    fcThreshold = 1.0,
    pThreshold = 0.05,
    topLabelCount = 12,
  } = {},
) {
  const guessed = guessVolcanoColumns(table.headers);
  const iGene = geneCol ?? guessed.gene;
  const iFc = log2fcCol ?? guessed.log2fc;
  const iP = pvalueCol ?? guessed.pvalue;
  const iMean = baseMeanCol !== undefined ? baseMeanCol : guessed.baseMean;

  const points = [];
  let upCount = 0;
  let downCount = 0;
  let nsCount = 0;
  let skippedRows = 0;
  let minFc = Infinity;
  let maxFc = -Infinity;
  let maxNegLog10P = 0;

  for (let r = 0; r < table.rows.length; r++) {
    const row = table.rows[r];
    const fc = parseNullableNumber(row[iFc]);
    const p = parseNullableNumber(row[iP]);
    if (fc === null || p === null || p < 0 || p > 1) {
      skippedRows += 1;
      continue;
    }
    const clampedP = Math.max(p, 1e-300);
    const negLog10P = -Math.log10(clampedP);
    const meanVal = iMean >= 0 ? parseNullableNumber(row[iMean]) : null;
    const log10Mean = meanVal !== null && meanVal > 0 ? Math.log10(meanVal) : null;

    let direction = 'ns';
    if (p <= pThreshold && fc >= fcThreshold) {
      direction = 'up';
      upCount += 1;
    } else if (p <= pThreshold && fc <= -fcThreshold) {
      direction = 'down';
      downCount += 1;
    } else {
      nsCount += 1;
    }

    if (fc < minFc) minFc = fc;
    if (fc > maxFc) maxFc = fc;
    if (negLog10P > maxNegLog10P) maxNegLog10P = negLog10P;

    points.push({
      gene: (row[iGene] ?? `row_${r + 1}`).trim(),
      log2fc: fc,
      pvalue: p,
      negLog10P,
      baseMean: meanVal,
      log10Mean,
      direction,
    });
  }

  if (!points.length) {
    throw new GenomicsFormatError('No valid numeric fold-change and p-value rows found');
  }

  const significant = points
    .filter((pt) => pt.direction !== 'ns')
    .sort((a, b) => a.pvalue - b.pvalue || Math.abs(b.log2fc) - Math.abs(a.log2fc));
  const topHits = significant.slice(0, topLabelCount);

  return {
    totalRows: table.rows.length,
    validRows: points.length,
    skippedRows,
    upCount,
    downCount,
    nsCount,
    fcThreshold,
    pThreshold,
    minFc,
    maxFc,
    maxNegLog10P,
    hasBaseMean: iMean >= 0 && points.some((pt) => pt.log10Mean !== null),
    columns: {
      gene: table.headers[iGene],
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

export function guessGwasColumns(headers) {
  return {
    snp: findColumn(headers, [/^(snp|rsid|marker|variant|id)$/], 0),
    chrom: findColumn(headers, [/^(chr|chrom|chromosome|#chrom)$/], Math.min(1, headers.length - 1)),
    pos: findColumn(headers, [/^(bp|pos|position|base_pair_location)$/], Math.min(2, headers.length - 1)),
    pvalue: findColumn(headers, [/^(p|pval|pvalue|p_value|p_val)$/], Math.min(3, headers.length - 1)),
  };
}

/**
 * Analyze GWAS summary statistics for Manhattan and QQ plots, computing cumulative
 * chromosomal coordinates, genomic inflation lambda_GC, and genome-wide hits.
 */
export function analyzeGwasTable(
  table,
  {
    snpCol,
    chromCol,
    posCol,
    pvalueCol,
    genomeWideP = 5e-8,
    suggestiveP = 1e-5,
    maxTopHits = 500,
  } = {},
) {
  const guessed = guessGwasColumns(table.headers);
  const iSnp = snpCol ?? guessed.snp;
  const iChr = chromCol ?? guessed.chrom;
  const iPos = posCol ?? guessed.pos;
  const iP = pvalueCol ?? guessed.pvalue;

  const rawRows = [];
  const chromMax = new Map();
  let skippedRows = 0;

  for (let r = 0; r < table.rows.length; r++) {
    const row = table.rows[r];
    const chrom = String(row[iChr] ?? '').trim();
    const pos = parseNullableNumber(row[iPos]);
    const p = parseNullableNumber(row[iP]);
    if (!chrom || pos === null || pos < 0 || p === null || p <= 0 || p > 1) {
      skippedRows += 1;
      continue;
    }
    rawRows.push({
      snp: String(row[iSnp] ?? `${chrom}:${pos}`).trim(),
      chrom,
      pos,
      p,
      negLog10P: -Math.log10(Math.max(p, 1e-300)),
    });
    const prev = chromMax.get(chrom) ?? 0;
    if (pos > prev) chromMax.set(chrom, pos);
  }

  if (!rawRows.length) {
    throw new GenomicsFormatError('No valid GWAS rows (chromosome, position, p-value) found');
  }

  const chromNames = [...chromMax.keys()].sort((a, b) => {
    const oa = normalizeChromOrder(a);
    const ob = normalizeChromOrder(b);
    return oa !== ob ? oa - ob : a.localeCompare(b);
  });

  const chromOffsets = new Map();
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
    chromosomes.push({
      chrom: name,
      index: i,
      start: cursor,
      end: cursor + span,
      center: cursor + span / 2,
    });
    cursor += span + gap;
  }

  const totalSpan = Math.max(1, cursor - gap);
  const chromIndexMap = new Map(chromosomes.map((c) => [c.chrom, c.index]));
  const n = rawRows.length;
  const xCoords = new Float64Array(n);
  const yCoords = new Float32Array(n);
  const chrIndices = new Uint16Array(n);
  const pValues = new Float64Array(n);
  let maxNegLog10P = 0;
  let genomeWideCount = 0;
  let suggestiveCount = 0;
  const hits = [];

  for (let i = 0; i < n; i++) {
    const item = rawRows[i];
    const x = chromOffsets.get(item.chrom) + item.pos;
    xCoords[i] = x;
    yCoords[i] = item.negLog10P;
    chrIndices[i] = chromIndexMap.get(item.chrom);
    pValues[i] = item.p;
    if (item.negLog10P > maxNegLog10P) maxNegLog10P = item.negLog10P;
    if (item.p <= genomeWideP) genomeWideCount += 1;
    if (item.p <= suggestiveP) {
      suggestiveCount += 1;
      hits.push({ ...item, x });
    }
  }

  hits.sort((a, b) => a.p - b.p);
  const topHits = hits.slice(0, maxTopHits);

  // Compute genomic inflation factor lambda_GC = median(chi2_obs) / 0.454936423119572
  const sortedP = Float64Array.from(pValues).sort();
  const medianP = n % 2 === 1 ? sortedP[(n - 1) >> 1] : 0.5 * (sortedP[(n >> 1) - 1] + sortedP[n >> 1]);
  const zMed = normInv(1 - medianP / 2);
  const chi2Med = zMed * zMed;
  const lambdaGc = chi2Med / 0.454936423119572;

  // Downsample QQ points deterministically (preserve all top 500 tail points + uniform sample across bulk)
  const qqPoints = [];
  const step = Math.max(1, Math.floor(n / 2000));
  for (let i = 0; i < n; i++) {
    if (i < 500 || i % step === 0 || i === n - 1) {
      const expectedP = (i + 0.5) / n;
      qqPoints.push({
        expected: -Math.log10(expectedP),
        observed: -Math.log10(Math.max(sortedP[i], 1e-300)),
      });
    }
  }

  return {
    totalRows: table.rows.length,
    validRows: n,
    skippedRows,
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
    columns: {
      snp: table.headers[iSnp],
      chrom: table.headers[iChr],
      pos: table.headers[iPos],
      pvalue: table.headers[iP],
    },
  };
}

/**
 * Formula-injection-safe CSV/TSV cell escaping (prefixes leading =, +, -, @ with ').
 */
export function escapeTabularCell(value, delimiter = ',') {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str) && !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(str)) {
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
