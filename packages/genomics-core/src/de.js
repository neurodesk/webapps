import { GenomicsFormatError, readBoundedText } from './io.js';

function splitDelimited(line, sep) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes) {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else if (cur.trim().length === 0) {
        cur = '';
        inQuotes = true;
      } else {
        cur += ch;
      }
    } else if (ch === sep && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function detectSep(line) {
  const tabs = (line.match(/\t/g) || []).length;
  const commas = (line.match(/,/g) || []).length;
  const semis = (line.match(/;/g) || []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return '\t';
  if (commas >= semis && commas > 0) return ',';
  if (semis > 0) return ';';
  return '\t';
}

const DECIMAL_COMMA_RE = /^[+-]?(?:\d+,\d*|\d*,\d+)(?:e[+-]?\d+)?$/i;

function parseCountNumber(cell, decimalComma = false) {
  if (cell === undefined || cell === null || cell === '') return NaN;
  const text = decimalComma && DECIMAL_COMMA_RE.test(cell) ? cell.replace(',', '.') : cell;
  return Number(text);
}

/** Log-gamma via Lanczos approximation (g = 7, accurate to ~1e-14). */
function lgamma(z) {
  const coef = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z);
  }
  const zm = z - 1;
  let x = coef[0];
  for (let i = 1; i < coef.length; i++) {
    x += coef[i] / (zm + i);
  }
  const t = zm + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Digamma ψ(x) for x > 0 (accurate to < 1e-13). */
export function digamma(x) {
  let v = x;
  let res = 0;
  while (v < 12) {
    res -= 1 / v;
    v += 1;
  }
  const inv = 1 / v;
  const inv2 = inv * inv;
  res += Math.log(v) - 0.5 * inv
    - inv2 * (1 / 12 - inv2 * (1 / 120 - inv2 * (1 / 252 - inv2 / 240)));
  return res;
}

/** Trigamma ψ₁(x) for x > 0 (accurate to < 1e-13). */
export function trigamma(x) {
  let v = x;
  let res = 0;
  while (v < 12) {
    res += 1 / (v * v);
    v += 1;
  }
  const inv = 1 / v;
  const inv2 = inv * inv;
  res += inv + 0.5 * inv2
    + inv2 * inv * (1 / 6 - inv2 * (1 / 30 - inv2 * (1 / 42 - inv2 / 30)));
  return res;
}

/** Regularized incomplete beta I_x(a, b) via Lentz's modified continued fraction. */
function betai(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lnBeta = lgamma(a) + lgamma(b) - lgamma(a + b);
  const front = Math.exp(a * Math.log(x) + b * Math.log(1 - x) - lnBeta);
  if (x < (a + 1) / (a + b + 2)) {
    return (front * betacf(x, a, b)) / a;
  }
  return 1 - (front * betacf(1 - x, b, a)) / b;
}

function betacf(x, a, b) {
  const MAX_IT = 200;
  const EPS = 3e-14;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAX_IT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** High-precision complementary error function erfc(x) via Cody (1969) rational Chebyshev approximation (< 1e-15). */
function erfc(x) {
  const ax = Math.abs(x);
  if (ax === 0) return 1;
  if (ax > 26.5) return x > 0 ? 0 : 2;
  let result;
  if (ax < 0.46875) {
    const a = [3.1611237438705655, 113.86415415105016, 377.485237685302, 3209.3775891384694, 0.18577770618460315];
    const b = [23.601290952344122, 244.02463793444417, 1282.6165260773723, 2844.236833439171];
    const y2 = ax * ax;
    let num = a[4] * y2;
    let den = y2;
    for (let i = 0; i < 3; i++) {
      num = (num + a[i]) * y2;
      den = (den + b[i]) * y2;
    }
    const erfVal = ax * (num + a[3]) / (den + b[3]);
    result = 1 - erfVal;
  } else if (ax <= 4.0) {
    const c = [0.5641884969886701, 8.883149794388377, 66.11919063714163, 298.6351381974001, 881.9522212417691, 1712.0476126340707, 2051.0783778260716, 1230.3393547979972, 2.15311535474404e-8];
    const d = [15.744926110709835, 117.6939508913125, 537.1811018620099, 1621.3895745666903, 3290.7992357334597, 4362.619090143247, 3439.3676741437216, 1230.3393548037495];
    let num = c[8] * ax;
    let den = ax;
    for (let i = 0; i < 7; i++) {
      num = (num + c[i]) * ax;
      den = (den + d[i]) * ax;
    }
    result = Math.exp(-ax * ax) * (num + c[7]) / (den + d[7]);
  } else {
    const p = [0.30532663496123236, 0.36034489994980445, 0.125781726111229, 0.0160837851487423, 6.587491615298378e-4, 0.016315387137302097];
    const q = [2.568520192289822, 1.8729528499234604, 0.5279051029514285, 0.06051834131244132, 0.002335204976268692];
    const y2 = 1 / (ax * ax);
    let num = p[5] * y2;
    let den = y2;
    for (let i = 0; i < 4; i++) {
      num = (num + p[i]) * y2;
      den = (den + q[i]) * y2;
    }
    const r = y2 * (num + p[4]) / (den + q[4]);
    result = Math.exp(-ax * ax) * (1 / Math.sqrt(Math.PI) - r) / ax;
  }
  return x < 0 ? 2 - result : result;
}

/** Exact two-sided Student's t-distribution p-value for statistic `t` and degrees of freedom `df > 0`. */
export function studentTTwoSidedPValue(t, df) {
  if (Number.isNaN(t) || Number.isNaN(df) || df <= 0) return 1;
  if (!Number.isFinite(t)) return 0;
  const at = Math.abs(t);
  if (at === 0) return 1;
  // Normal limit for infinite or very large degrees of freedom (avoids catastrophic cancellation in x = df/(df+t^2))
  if (!Number.isFinite(df) || df > 1e7) {
    return Math.max(0, Math.min(1, erfc(at / Math.SQRT2)));
  }
  const t2 = at * at;
  const x = df / (df + t2);
  const p = betai(x, df / 2, 0.5);
  return Math.max(0, Math.min(1, p));
}

/** Exact Benjamini-Hochberg monotonic step-up FDR adjustment. */
export function benjaminiHochberg(pvalues) {
  const m = pvalues.length;
  const out = new Float64Array(m);
  if (m === 0) return out;
  const order = Array.from({ length: m }, (_, i) => i).sort((a, b) => pvalues[a] - pvalues[b]);
  let minSoFar = 1;
  for (let rank = m; rank >= 1; rank--) {
    const idx = order[rank - 1];
    const adj = Math.min(minSoFar, (pvalues[idx] * m) / rank);
    minSoFar = Math.max(0, Math.min(1, adj));
    out[idx] = minSoFar;
  }
  return out;
}

/**
 * Smyth (2004) empirical Bayes prior estimation (`limma::fitFDist` / `squeezeVar`):
 * estimates prior degrees of freedom `d0` and prior variance `s0^2` by moment-matching log-variances,
 * offsetting zero sample variances away from zero and returning `priorDf = Infinity, priorVar = mean(x)`
 * in the homogeneous-variance limit (matching R `limma 3.62`).
 */
export function estimateEmpiricalBayesPrior(variances, df) {
  const x = [];
  for (let i = 0; i < variances.length; i++) {
    const v = variances[i];
    if (Number.isFinite(v) && v > -1e-15) {
      x.push(Math.max(0, v));
    }
  }
  const n = x.length;
  if (n === 0 || !Number.isFinite(df) || df <= 0) {
    return { priorDf: 0, priorVar: 0.05, zeroVarCount: 0, majorityZeroVar: false };
  }
  if (n < 3) {
    const avg = x.reduce((a, b) => a + b, 0) / n;
    return { priorDf: 0, priorVar: avg, zeroVarCount: x.filter((v) => v === 0).length, majorityZeroVar: false };
  }

  // Exact limma::fitFDist zero-variance offsetting: x = pmax(x, 1e-5 * median(x))
  const sorted = [...x].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  let med = n % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
  let zeroVarCount = 0;
  for (let i = 0; i < n; i++) {
    if (x[i] === 0) zeroVarCount += 1;
  }
  const majorityZeroVar = med === 0;
  if (majorityZeroVar) med = 1;
  const floorVal = 1e-5 * med;
  let sumX = 0;
  const logX = new Float64Array(n);
  let sumLog = 0;
  for (let i = 0; i < n; i++) {
    const xv = Math.max(x[i], floorVal);
    x[i] = xv;
    sumX += xv;
    const lx = Math.log(xv);
    logX[i] = lx;
    sumLog += lx;
  }
  const meanLog = sumLog / n;

  // e_g = log(x_g) + log(df/2) - digamma(df/2)
  const logmdigamma = (v) => Math.log(v) - digamma(v);
  const emean = meanLog + logmdigamma(df / 2);
  let evar = 0;
  for (let i = 0; i < n; i++) {
    const d = logX[i] - meanLog;
    evar += d * d;
  }
  evar = evar / (n - 1) - trigamma(df / 2);

  if (evar <= 0) {
    // Homogeneous-variance limit (limma::fitFDist): df2 = Inf, s20 = mean(x)
    return { priorDf: Infinity, priorVar: sumX / n, zeroVarCount, majorityZeroVar };
  }

  // Solve trigamma(y) = evar via Halley/Newton iteration (matching limma::trigammaInverse)
  let y;
  if (evar > 1e7) {
    y = 1 / Math.sqrt(evar);
  } else if (evar < 1e-6) {
    y = 1 / evar;
  } else {
    y = 0.5 + 1 / evar;
    for (let it = 0; it < 50; it++) {
      const tri = trigamma(y);
      const diff = tri - evar;
      if (Math.abs(diff) <= 1e-12 * Math.max(1, evar)) break;
      const h = Math.max(1e-7, y * 1e-5);
      const tetra = (trigamma(y + h) - trigamma(Math.max(1e-9, y - h))) / (2 * h);
      if (!Number.isFinite(tetra) || tetra >= 0) break;
      // limma::trigammaInverse updates y via y + tri * (1 - tri/evar) / tetra
      const delta = tri * (1 - tri / evar) / tetra;
      const nextY = y + delta;
      y = nextY > 1e-8 ? nextY : y * 0.5;
      if (Math.abs(delta) <= 1e-12 * y) break;
    }
  }
  const priorDf = 2 * y;
  const priorVar = Math.exp(emean - logmdigamma(priorDf / 2));
  return { priorDf, priorVar: Math.max(1e-15, priorVar), zeroVarCount, majorityZeroVar };
}

function parseDesignTable(text) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 3) throw new GenomicsFormatError('Design table must contain a header and at least 2 samples.');
  const sep = detectSep(lines[0]);
  let headers = splitDelimited(lines[0], sep);
  const warnings = [];
  let rStyleShifted = false;
  if (headers.length >= 1) {
    const probeLimit = Math.min(lines.length, 21);
    let extraColRows = 0;
    let nonEmptyLastColRows = 0;
    let exactColRows = 0;
    for (let r = 1; r < probeLimit; r++) {
      const cols = splitDelimited(lines[r], sep);
      if (cols.length === headers.length + 1) {
        extraColRows += 1;
        if (cols[cols.length - 1] !== '') nonEmptyLastColRows += 1;
      } else if (cols.length === headers.length) {
        exactColRows += 1;
      }
    }
    if (extraColRows > 0 && nonEmptyLastColRows > 0 && exactColRows === 0) {
      const rowHeader = headers.some((h) => h.toLowerCase() === 'row_id') ? '_row_id' : 'row_id';
      headers = [rowHeader, ...headers];
      rStyleShifted = true;
      warnings.push('Detected R-style header without row-name column in design table; shifted headers by 1.');
    }
  }
  if (headers.length < 2) throw new GenomicsFormatError('Design table requires at least 2 columns (sample ID and condition/group).');
  const sampleIdx = rStyleShifted
    ? 0
    : Math.max(0, headers.findIndex((h) => /^(?:sample|sample_?id|id|name|library|run)$/i.test(h)));
  const groupCols = headers.map((h, idx) => ({ name: h, idx })).filter((c) => c.idx !== sampleIdx);
  const defaultGroupCol = groupCols.find((c) => /^(?:condition|group|treatment|phenotype|status|class|contrast)$/i.test(c.name)) || groupCols[0];

  const rows = [];
  const rawRows = [];
  const seen = new Set();
  for (let r = 1; r < lines.length; r++) {
    const cols = splitDelimited(lines[r], sep);
    const sample = cols[sampleIdx];
    if (!sample) continue;
    if (seen.has(sample)) {
      throw new GenomicsFormatError(`Duplicate sample ID "${sample}" in design table.`);
    }
    seen.add(sample);
    const values = Object.create(null);
    for (let c = 0; c < headers.length; c++) values[headers[c]] = cols[c] ?? '';
    rows.push({ sample, values });
    rawRows.push(cols);
  }
  return {
    headers,
    sampleIdx,
    sampleColumn: headers[sampleIdx],
    groupColumns: groupCols.map((c) => c.name),
    defaultGroupColumn: defaultGroupCol.name,
    rows,
    rawRows,
    warnings,
  };
}

const SUMMARY_ROW_RE = /^(?:__(?:no_feature|ambiguous|too_low_aQual|not_aligned|alignment_not_unique)|N_(?:unmapped|multimapping|noFeature|ambiguous))$/i;
const ANNOTATION_COLUMN_RE = /^(?:gene_?name|gene_?symbol|symbol|hgnc_?symbol|mgi_?symbol|gene_?id|ensembl_?id|entrez_?(?:gene_?)?id|transcript_?id|description|gene_?biotype|biotype|gene_?type|chr|chrom|chromosome|seqnames?|start|end|strand|width|length|gene_?length|effective_?length|exon_?length|tx_?length|coord(?:inates)?|locus)$/i;

function isValidCountCell(cell, decimalComma = false) {
  if (cell === undefined || cell === null || cell === '') return false;
  const v = parseCountNumber(cell, decimalComma);
  return Number.isFinite(v) && v >= 0;
}

function hasAtLeastTwoCountCells(cells, decimalComma = false) {
  let count = 0;
  for (let i = 0; i < cells.length; i++) {
    if (isValidCountCell(cells[i], decimalComma)) {
      count += 1;
      if (count >= 2) return true;
    }
  }
  return false;
}

function parseCountMatrix(text, designSampleSet = null) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 3) throw new GenomicsFormatError('Count matrix must contain a header and at least 2 genes.');
  const sep = detectSep(lines[0]);
  const decimalComma = sep === ';';
  const rawHeaders = splitDelimited(lines[0], sep);
  // Strip single trailing empty header cell if present (e.g. Excel trailing delimiter)
  const trimmedHeaders = (rawHeaders.length > 1 && rawHeaders[rawHeaders.length - 1] === '')
    ? rawHeaders.slice(0, -1)
    : rawHeaders;

  // Vote across up to 50 valid data rows to distinguish standard (N+1 headers) vs R-style (N sample headers)
  // and disambiguate mixed-width tables using the design table's known sample IDs.
  let stdVotes = 0;
  let rStyleVotes = 0;
  let trailingDelimVotes = 0;

  for (let r = 1; r < Math.min(lines.length, 51); r++) {
    const cols = splitDelimited(lines[r], sep);
    if (cols.length < 2 || !cols[0]) continue;
    if (cols.length === trimmedHeaders.length + 1 && cols[cols.length - 1] === '') {
      // Single trailing empty cell on a standard-width row (e.g. Excel trailing tab)
      const withoutTail = cols.slice(0, -1);
      if (trimmedHeaders.length >= 3 && hasAtLeastTwoCountCells(withoutTail.slice(1), decimalComma)) {
        stdVotes += 1;
        trailingDelimVotes += 1;
        continue;
      }
    }
    if (cols.length === trimmedHeaders.length + 2 && cols[cols.length - 1] === '') {
      const withoutTail = cols.slice(0, -1);
      if (trimmedHeaders.length >= 2 && hasAtLeastTwoCountCells(withoutTail.slice(1), decimalComma)) {
        rStyleVotes += 1;
        trailingDelimVotes += 1;
        continue;
      }
    }
    if (cols.length === trimmedHeaders.length + 1 && trimmedHeaders.length >= 2 && hasAtLeastTwoCountCells(cols.slice(1), decimalComma)) {
      rStyleVotes += 1;
    } else if (cols.length === trimmedHeaders.length && trimmedHeaders.length >= 3 && hasAtLeastTwoCountCells(cols.slice(1), decimalComma)) {
      stdVotes += 1;
    }
  }

  let candidateNames = null;
  const firstHeaderIsDesignSample = Boolean(designSampleSet && trimmedHeaders.length >= 2 && designSampleSet.has(trimmedHeaders[0]));
  if (firstHeaderIsDesignSample && rStyleVotes > 0) {
    // Design table explicitly names header column 0 as a sample -> unambiguous R-style header
    candidateNames = trimmedHeaders;
  } else if (firstHeaderIsDesignSample && stdVotes > 0 && rStyleVotes === 0) {
    throw new GenomicsFormatError(
      `Ambiguous count matrix: header "${trimmedHeaders[0]}" matches a design sample (R-style) but data rows have only ${trimmedHeaders.length - 1} count column(s).`,
    );
  } else if (rStyleVotes > 0 && stdVotes > 0 && !designSampleSet) {
    throw new GenomicsFormatError('Ambiguous count matrix column widths across rows; check for truncated or shifted rows.');
  } else if (rStyleVotes > stdVotes && trimmedHeaders.length >= 2) {
    candidateNames = trimmedHeaders;
  } else if (stdVotes > 0 && trimmedHeaders.length >= 3) {
    candidateNames = trimmedHeaders.slice(1);
  }
  if (!candidateNames || candidateNames.length < 2) {
    throw new GenomicsFormatError('Count matrix must have a gene column and at least 2 numeric sample columns.');
  }

  // Probe up to 50 rows to exclude non-numeric or genomic annotation columns (e.g. gene_name, Length, Chr)
  const nCand = candidateNames.length;
  const validNumCounts = new Int32Array(nCand);
  const nonNumTextCounts = new Int32Array(nCand);
  let probedRows = 0;
  for (let r = 1; r < lines.length && probedRows < 50; r++) {
    let cols = splitDelimited(lines[r], sep);
    if (cols.length === nCand + 2 && cols[cols.length - 1] === '') {
      cols = cols.slice(0, -1);
    }
    if (cols.length !== nCand + 1 || !cols[0] || SUMMARY_ROW_RE.test(cols[0])) continue;
    probedRows += 1;
    for (let j = 0; j < nCand; j++) {
      const cell = cols[j + 1];
      if (isValidCountCell(cell, decimalComma)) {
        validNumCounts[j] += 1;
      } else if (cell !== '' && !/^(?:na|nan|null|\.?)$/i.test(cell)) {
        nonNumTextCounts[j] += 1;
      }
    }
  }

  const nonNumericMask = new Uint8Array(nCand);
  const namedAnnotMask = new Uint8Array(nCand);
  let numericRemaining = 0;
  let nonAnnotNumericRemaining = 0;
  for (let j = 0; j < nCand; j++) {
    const isNonNumeric = probedRows > 0 && (validNumCounts[j] === 0 || nonNumTextCounts[j] > validNumCounts[j]);
    if (isNonNumeric) {
      nonNumericMask[j] = 1;
    } else {
      numericRemaining += 1;
      const isNamedAnnot = ANNOTATION_COLUMN_RE.test(candidateNames[j])
        && !(designSampleSet && designSampleSet.has(candidateNames[j]));
      if (isNamedAnnot) namedAnnotMask[j] = 1;
      else nonAnnotNumericRemaining += 1;
    }
  }
  const dropNamedAnnot = nonAnnotNumericRemaining >= 2;
  const keptColIndices = [];
  const sampleNames = [];
  const droppedColumns = [];
  for (let j = 0; j < nCand; j++) {
    if (nonNumericMask[j] || (dropNamedAnnot && namedAnnotMask[j])) {
      droppedColumns.push(candidateNames[j] || `column_${j + 2}`);
    } else {
      keptColIndices.push(j + 1);
      sampleNames.push(candidateNames[j]);
    }
  }
  if (sampleNames.length < 2 || numericRemaining < 2) {
    throw new GenomicsFormatError('Count matrix must have a gene column and at least 2 numeric sample columns.');
  }

  const seenSamples = new Set();
  for (const s of sampleNames) {
    if (!s) throw new GenomicsFormatError('Count matrix contains an empty sample column name.');
    if (seenSamples.has(s)) throw new GenomicsFormatError(`Duplicate sample column "${s}" in count matrix.`);
    seenSamples.add(s);
  }

  const nSamples = sampleNames.length;
  const genes = [];
  const counts = []; // array of Float64Array(nSamples)
  const seenGenes = new Set();
  let skippedMalformed = 0;
  let skippedSummary = 0;

  for (let r = 1; r < lines.length; r++) {
    let cols = splitDelimited(lines[r], sep);
    // Allow consistent trailing empty delimiter cell when trailing delimiter was detected
    if (cols.length === nCand + 2 && cols[cols.length - 1] === '') {
      cols = cols.slice(0, -1);
    }
    if (cols.length !== nCand + 1) {
      skippedMalformed += 1;
      continue;
    }
    const gene = cols[0];
    if (!gene) {
      skippedMalformed += 1;
      continue;
    }
    if (SUMMARY_ROW_RE.test(gene)) {
      skippedSummary += 1;
      continue;
    }
    if (seenGenes.has(gene)) {
      skippedMalformed += 1;
      continue;
    }
    const rowVals = new Float64Array(nSamples);
    let ok = true;
    for (let s = 0; s < nSamples; s++) {
      const cell = cols[keptColIndices[s]];
      if (!isValidCountCell(cell, decimalComma)) {
        ok = false;
        break;
      }
      rowVals[s] = parseCountNumber(cell, decimalComma);
    }
    if (!ok) {
      skippedMalformed += 1;
      continue;
    }
    seenGenes.add(gene);
    genes.push(gene);
    counts.push(rowVals);
  }

  if (genes.length < 2) {
    throw new GenomicsFormatError('Count matrix contained fewer than 2 valid non-negative gene count rows.');
  }
  return {
    sampleNames,
    genes,
    counts,
    skippedMalformed,
    skippedSummary,
    droppedColumns,
    hadTrailingDelimiter: trailingDelimVotes > 0,
  };
}

/**
 * Run differential expression analysis from a raw gene count matrix + sample design table:
 * DESeq2 median-of-ratios (or CPM) normalization, unweighted log2-CPM linear modeling, Smyth (2004)
 * empirical Bayes moderated t-test (matching limma fitFDist/squeezeVar), and Benjamini-Hochberg FDR adjustment.
 */
export async function analyzeDifferentialExpression(countsSource, designSource, {
  groupColumn = '',
  controlGroup = '',
  treatedGroup = '',
  minTotalCount = 10,
  fdrThreshold = 0.05,
  lfcThreshold = 1.0,
  normalization = 'median-of-ratios',
  signal,
} = {}) {
  if (!countsSource) throw new GenomicsFormatError('Load a gene count matrix TSV/CSV file first.');
  if (!designSource) throw new GenomicsFormatError('Load a sample design TSV/CSV file specifying group assignments.');

  const countsText = typeof countsSource === 'string'
    ? countsSource
    : await readBoundedText(countsSource, { maxDecompressedBytes: 64 * 1024 * 1024, signal });
  const designText = typeof designSource === 'string'
    ? designSource
    : await readBoundedText(designSource, { maxDecompressedBytes: 8 * 1024 * 1024, signal });

  const design = parseDesignTable(designText);
  const designSampleSet = new Set(design.rows.map((r) => r.sample));
  const mat = parseCountMatrix(countsText, designSampleSet);
  const warnings = [...(design.warnings ?? [])];
  if (mat.droppedColumns?.length > 0) {
    warnings.push(`Excluded annotation column(s) from count matrix: ${mat.droppedColumns.join(', ')}.`);
  }
  if (mat.skippedSummary > 0) {
    warnings.push(`Skipped ${mat.skippedSummary.toLocaleString()} aligner summary row(s) (e.g. __no_feature, N_unmapped).`);
  }
  if (mat.skippedMalformed > 0) {
    warnings.push(`Skipped ${mat.skippedMalformed.toLocaleString()} malformed, blank, duplicate, or negative-count row(s).`);
  }

  const sampleIdxByName = new Map(mat.sampleNames.map((s, idx) => [s, idx]));
  let designRows = design.rows;
  let designGroupCols = design.groupColumns;
  let designDefaultGroupCol = design.defaultGroupColumn;

  // If the default sample ID column matched <4 samples (e.g. R numeric row names 1,2,3...), check if another design column matches better.
  const initialMatches = designRows.filter((row) => sampleIdxByName.has(row.sample)).length;
  if (initialMatches < 4) {
    let bestCol = -1;
    let bestMatches = initialMatches;
    for (let c = 0; c < design.headers.length; c++) {
      if (c === design.sampleIdx) continue;
      const uniqueIds = new Set();
      let dup = false;
      let hits = 0;
      for (const cols of design.rawRows) {
        const id = cols[c];
        if (!id) continue;
        if (uniqueIds.has(id)) {
          dup = true;
          break;
        }
        uniqueIds.add(id);
        if (sampleIdxByName.has(id)) hits += 1;
      }
      if (!dup && hits > bestMatches) {
        bestMatches = hits;
        bestCol = c;
      }
    }
    if (bestCol >= 0) {
      designRows = design.rawRows
        .filter((cols) => Boolean(cols[bestCol]))
        .map((cols) => {
          const values = Object.create(null);
          for (let c = 0; c < design.headers.length; c++) values[design.headers[c]] = cols[c] ?? '';
          return { sample: cols[bestCol], values };
        });
      designGroupCols = design.headers.filter((_, idx) => idx !== bestCol);
      designDefaultGroupCol = designGroupCols.find((name) => /^(?:condition|group|treatment|phenotype|status|class|contrast)$/i.test(name)) || designGroupCols[0];
    }
  }

  const reqGroupCol = String(groupColumn ?? '').trim();
  if (reqGroupCol && !designGroupCols.includes(reqGroupCol)) {
    throw new GenomicsFormatError(
      `Requested group column "${reqGroupCol}" not found in design table (available: ${designGroupCols.join(', ')}).`,
    );
  }
  const resolvedGroupCol = reqGroupCol || designDefaultGroupCol;

  const matchedSamples = [];
  for (const row of designRows) {
    const colIdx = sampleIdxByName.get(row.sample);
    if (colIdx === undefined) continue;
    const grp = String(row.values[resolvedGroupCol] ?? '').trim();
    if (!grp) continue;
    matchedSamples.push({ sample: row.sample, colIdx, group: grp });
  }
  if (matchedSamples.length < 4) {
    throw new GenomicsFormatError(
      `Matched only ${matchedSamples.length} sample(s) between counts and design table; need at least 2 replicates in each of 2 groups.`,
    );
  }

  const availableGroups = [...new Set(matchedSamples.map((s) => s.group))].sort((a, b) => a.localeCompare(b));
  if (availableGroups.length < 2) {
    throw new GenomicsFormatError(`Design column "${resolvedGroupCol}" has only 1 group ("${availableGroups[0] || ''}"); need at least 2 groups.`);
  }

  const reqCtrl = String(controlGroup ?? '').trim();
  const reqTrt = String(treatedGroup ?? '').trim();
  if (reqCtrl && !availableGroups.includes(reqCtrl)) {
    throw new GenomicsFormatError(
      `Requested control group "${reqCtrl}" not found in column "${resolvedGroupCol}" (available: ${availableGroups.join(', ')}).`,
    );
  }
  if (reqTrt && !availableGroups.includes(reqTrt)) {
    throw new GenomicsFormatError(
      `Requested treated group "${reqTrt}" not found in column "${resolvedGroupCol}" (available: ${availableGroups.join(', ')}).`,
    );
  }
  if (reqCtrl && reqTrt && reqCtrl === reqTrt) {
    throw new GenomicsFormatError(`Control group and treated group cannot both be "${reqCtrl}".`);
  }

  let ctrl = reqCtrl;
  let trt = reqTrt;
  if (!ctrl) {
    ctrl = availableGroups.find((g) => g !== trt && /^(?:control|ctrl|wt|untreated|untrt|vehicle|normal|baseline)$/i.test(g))
      || availableGroups.find((g) => g !== trt);
  }
  if (!trt) {
    trt = availableGroups.find((g) => g !== ctrl);
  }

  const contrastSamples = matchedSamples.filter((s) => s.group === ctrl || s.group === trt);
  const ctrlLocalIdx = [];
  const trtLocalIdx = [];
  contrastSamples.forEach((s, i) => {
    if (s.group === ctrl) ctrlLocalIdx.push(i);
    else trtLocalIdx.push(i);
  });
  if (ctrlLocalIdx.length < 2 || trtLocalIdx.length < 2) {
    throw new GenomicsFormatError(
      `Contrast "${trt} vs ${ctrl}" requires at least 2 replicates per group (found ${trtLocalIdx.length} ${trt}, ${ctrlLocalIdx.length} ${ctrl}).`,
    );
  }

  const nSamp = contrastSamples.length;
  const nGenesRaw = mat.genes.length;

  // Library sizes across all raw genes for contrast samples
  const libSizes = new Float64Array(nSamp);
  for (let g = 0; g < nGenesRaw; g++) {
    const row = mat.counts[g];
    for (let s = 0; s < nSamp; s++) {
      libSizes[s] += row[contrastSamples[s].colIdx];
    }
  }
  for (let s = 0; s < nSamp; s++) {
    if (libSizes[s] <= 0) {
      throw new GenomicsFormatError(`Sample "${contrastSamples[s].sample}" has zero total counts.`);
    }
  }

  // Size factors: DESeq2 median-of-ratios (Anders & Huber 2010) or CPM library-size scaling
  const sizeFactors = new Float64Array(nSamp).fill(1);
  let usedNorm = normalization;

  if (normalization === 'median-of-ratios') {
    const logRatios = Array.from({ length: nSamp }, () => []);
    for (let g = 0; g < nGenesRaw; g++) {
      const row = mat.counts[g];
      let allPos = true;
      let sumLog = 0;
      for (let s = 0; s < nSamp; s++) {
        const v = row[contrastSamples[s].colIdx];
        if (v <= 0) { allPos = false; break; }
        sumLog += Math.log(v);
      }
      if (!allPos) continue;
      const gmeanLog = sumLog / nSamp;
      for (let s = 0; s < nSamp; s++) {
        logRatios[s].push(Math.log(row[contrastSamples[s].colIdx]) - gmeanLog);
      }
    }
    if (logRatios[0].length >= 5) {
      for (let s = 0; s < nSamp; s++) {
        const arr = logRatios[s].sort((a, b) => a - b);
        const mid = Math.floor(arr.length / 2);
        const med = arr.length % 2 === 1 ? arr[mid] : 0.5 * (arr[mid - 1] + arr[mid]);
        sizeFactors[s] = Math.exp(med);
      }
    } else {
      usedNorm = 'cpm';
      warnings.push('Fewer than 5 genes had strictly positive counts across all samples; fell back to library-size CPM normalization.');
    }
  }
  if (usedNorm === 'cpm') {
    let meanLib = 0;
    for (let s = 0; s < nSamp; s++) meanLib += libSizes[s];
    meanLib /= nSamp;
    for (let s = 0; s < nSamp; s++) sizeFactors[s] = libSizes[s] / meanLib;
  }

  // Normalize size factors to geometric mean = 1 so effective library sizes stay on original count scale
  let sumLogSf = 0;
  for (let s = 0; s < nSamp; s++) sumLogSf += Math.log(Math.max(1e-12, sizeFactors[s]));
  const sfScale = Math.exp(sumLogSf / nSamp);
  const effLibSizes = new Float64Array(nSamp);
  let meanLib = 0;
  for (let s = 0; s < nSamp; s++) meanLib += libSizes[s];
  meanLib /= nSamp;
  for (let s = 0; s < nSamp; s++) {
    sizeFactors[s] /= sfScale;
    effLibSizes[s] = usedNorm === 'median-of-ratios' ? meanLib * sizeFactors[s] : libSizes[s];
  }

  // Filter low-count genes and compute log2-CPM & pooled within-group residual variances
  const nCtrl = ctrlLocalIdx.length;
  const nTrt = trtLocalIdx.length;
  const dfResid = nCtrl + nTrt - 2;

  const testedGenes = [];
  const rawVars = [];
  let filteredLowCount = 0;

  for (let g = 0; g < nGenesRaw; g++) {
    const row = mat.counts[g];
    let tot = 0;
    let nonZero = 0;
    for (let s = 0; s < nSamp; s++) {
      const v = row[contrastSamples[s].colIdx];
      tot += v;
      if (v > 0) nonZero += 1;
    }
    if (tot < minTotalCount || nonZero < 2) {
      filteredLowCount += 1;
      continue;
    }

    let sumNorm = 0;
    let meanCtrl = 0;
    let meanTrt = 0;
    const yCtrl = new Float64Array(nCtrl);
    const yTrt = new Float64Array(nTrt);

    for (let i = 0; i < nCtrl; i++) {
      const s = ctrlLocalIdx[i];
      const raw = row[contrastSamples[s].colIdx];
      sumNorm += raw / sizeFactors[s];
      const y = Math.log2(((raw + 0.5) / (effLibSizes[s] + 1)) * 1e6);
      yCtrl[i] = y;
      meanCtrl += y;
    }
    meanCtrl /= nCtrl;

    for (let i = 0; i < nTrt; i++) {
      const s = trtLocalIdx[i];
      const raw = row[contrastSamples[s].colIdx];
      sumNorm += raw / sizeFactors[s];
      const y = Math.log2(((raw + 0.5) / (effLibSizes[s] + 1)) * 1e6);
      yTrt[i] = y;
      meanTrt += y;
    }
    meanTrt /= nTrt;

    let ss = 0;
    for (let i = 0; i < nCtrl; i++) {
      const d = yCtrl[i] - meanCtrl;
      ss += d * d;
    }
    for (let i = 0; i < nTrt; i++) {
      const d = yTrt[i] - meanTrt;
      ss += d * d;
    }
    const s2 = ss / dfResid;
    rawVars.push(s2);
    testedGenes.push({
      gene: mat.genes[g],
      baseMean: sumNorm / nSamp,
      meanCtrl,
      meanTrt,
      log2FoldChange: meanTrt - meanCtrl,
      rawVar: s2,
    });
  }

  if (testedGenes.length < 2) {
    throw new GenomicsFormatError(
      `Only ${testedGenes.length} gene(s) passed minTotalCount >= ${minTotalCount}; lower the minimum count filter.`,
    );
  }

  // Empirical Bayes variance moderation (Smyth 2004, exact limma::fitFDist + squeezeVar + .ebayes parity)
  const { priorDf, priorVar, zeroVarCount, majorityZeroVar } = estimateEmpiricalBayesPrior(rawVars, dfResid);
  if (majorityZeroVar) {
    warnings.push('More than half of gene residual variances are zero; empirical Bayes estimates may be unreliable.');
  } else if (zeroVarCount > 0) {
    warnings.push(`Offset ${zeroVarCount.toLocaleString()} zero-variance gene(s) away from zero for empirical Bayes prior estimation.`);
  }
  const dfPooled = testedGenes.length * dfResid;
  const dfTotal = Math.min(dfResid + priorDf, dfPooled);
  const seFactor = Math.sqrt(1 / nCtrl + 1 / nTrt);

  const pvalues = new Float64Array(testedGenes.length);
  for (let i = 0; i < testedGenes.length; i++) {
    const g = testedGenes[i];
    let postVar;
    if (!Number.isFinite(priorDf)) {
      postVar = priorVar;
    } else if (priorDf <= 0) {
      postVar = g.rawVar;
    } else {
      postVar = (priorDf * priorVar + dfResid * g.rawVar) / (priorDf + dfResid);
    }
    const lfcSE = Math.sqrt(Math.max(0, postVar)) * seFactor;
    let stat;
    let pvalue;
    if (lfcSE === 0) {
      stat = g.log2FoldChange === 0 ? 0 : Math.sign(g.log2FoldChange) * Infinity;
      pvalue = g.log2FoldChange === 0 ? 1 : 0;
    } else {
      stat = g.log2FoldChange / lfcSE;
      pvalue = studentTTwoSidedPValue(stat, dfTotal);
    }
    g.lfcSE = lfcSE;
    g.stat = stat;
    g.pvalue = pvalue;
    pvalues[i] = pvalue;
  }

  const padjArr = benjaminiHochberg(pvalues);
  let upRegulated = 0;
  let downRegulated = 0;

  for (let i = 0; i < testedGenes.length; i++) {
    const g = testedGenes[i];
    g.padj = padjArr[i];
    const isSig = g.padj <= fdrThreshold && Math.abs(g.log2FoldChange) >= lfcThreshold;
    g.direction = !isSig ? 'NS' : (g.log2FoldChange > 0 ? 'UP' : 'DOWN');
    if (g.direction === 'UP') upRegulated += 1;
    else if (g.direction === 'DOWN') downRegulated += 1;
  }

  testedGenes.sort((a, b) => (a.padj - b.padj) || (a.pvalue - b.pvalue) || (Math.abs(b.log2FoldChange) - Math.abs(a.log2FoldChange)));

  return {
    contrastLabel: `${trt} vs ${ctrl}`,
    groupColumn: resolvedGroupCol,
    controlGroup: ctrl,
    treatedGroup: trt,
    availableGroups,
    availableGroupColumns: designGroupCols,
    normalization: usedNorm,
    fdrThreshold,
    lfcThreshold,
    minTotalCount,
    totalInputGenes: nGenesRaw,
    testedGeneCount: testedGenes.length,
    filteredLowCount,
    upRegulated,
    downRegulated,
    priorDf,
    priorVar,
    dfTotal,
    samples: contrastSamples.map((s, idx) => ({
      sample: s.sample,
      group: s.group,
      librarySize: libSizes[idx],
      sizeFactor: sizeFactors[idx],
    })),
    genes: testedGenes,
    warnings,
  };
}
