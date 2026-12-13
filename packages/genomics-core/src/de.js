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
  return (line.match(/\t/g) || []).length >= (line.match(/,/g) || []).length ? '\t' : ',';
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

/** Exact two-sided Student's t-distribution p-value for statistic `t` and degrees of freedom `df > 0`. */
export function studentTTwoSidedPValue(t, df) {
  if (!Number.isFinite(t) || !Number.isFinite(df) || df <= 0) return 1;
  const t2 = t * t;
  if (t2 === 0) return 1;
  const x = df / (df + t2);
  const p = betai(x, df / 2, 0.5);
  return Math.max(1e-300, Math.min(1, p));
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
 * Smyth (2004) empirical Bayes prior estimation (`fitFDist` / `squeezeVar`):
 * estimates prior degrees of freedom `d0` and prior variance `s0^2` by moment-matching log-variances.
 */
export function estimateEmpiricalBayesPrior(variances, df) {
  const validLogs = [];
  for (let i = 0; i < variances.length; i++) {
    const v = variances[i];
    if (Number.isFinite(v) && v > 1e-12) {
      validLogs.push(Math.log(v));
    }
  }
  if (validLogs.length < 3 || df <= 0) {
    const fallback = validLogs.length ? Math.exp(validLogs.reduce((a, b) => a + b, 0) / validLogs.length) : 0.05;
    return { priorDf: 0, priorVar: fallback };
  }

  const n = validLogs.length;
  let meanLog = 0;
  for (let i = 0; i < n; i++) meanLog += validLogs[i];
  meanLog /= n;

  // e_g = log(s_g^2) - digamma(df/2) + log(df/2)
  const shift = digamma(df / 2) - Math.log(df / 2);
  const meanE = meanLog - shift;
  let varE = 0;
  for (let i = 0; i < n; i++) {
    const d = validLogs[i] - meanLog;
    varE += d * d;
  }
  varE /= (n - 1);

  const targetTrigamma = varE - trigamma(df / 2);
  let priorDf;
  if (targetTrigamma <= 1e-6) {
    // Effectively infinite prior df (homoscedastic genes); cap cleanly for numerical stability
    priorDf = 1000;
  } else {
    // Solve trigamma(y) = targetTrigamma via Newton-Raphson (using asymptotic seed)
    let y = 0.5 + 1 / targetTrigamma;
    for (let it = 0; it < 30; it++) {
      const f = trigamma(y) - targetTrigamma;
      if (Math.abs(f) < 1e-11) break;
      // Derivative of trigamma (tetragamma) via finite difference
      const h = Math.max(1e-6, y * 1e-5);
      const fp = (trigamma(y + h) - trigamma(Math.max(1e-7, y - h))) / (2 * h);
      if (!Number.isFinite(fp) || fp >= 0) break;
      const nextY = y - f / fp;
      y = nextY > 1e-4 ? nextY : y * 0.5;
    }
    priorDf = Math.max(0, Math.min(1000, 2 * y));
  }

  const priorVar = priorDf > 0
    ? Math.exp(meanE + digamma(priorDf / 2) - Math.log(priorDf / 2))
    : Math.exp(meanE);

  return { priorDf, priorVar: Math.max(1e-12, priorVar) };
}

function parseDesignTable(text) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 3) throw new GenomicsFormatError('Design table must contain a header and at least 2 samples.');
  const sep = detectSep(lines[0]);
  const headers = splitDelimited(lines[0], sep);
  if (headers.length < 2) throw new GenomicsFormatError('Design table requires at least 2 columns (sample ID and condition/group).');
  const sampleIdx = Math.max(0, headers.findIndex((h) => /^(?:sample|sample_?id|id|name|library|run)$/i.test(h)));
  const groupCols = headers.map((h, idx) => ({ name: h, idx })).filter((c) => c.idx !== sampleIdx);
  const defaultGroupCol = groupCols.find((c) => /^(?:condition|group|treatment|phenotype|status|class|contrast)$/i.test(c.name)) || groupCols[0];

  const rows = [];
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
  }
  return {
    headers,
    sampleColumn: headers[sampleIdx],
    groupColumns: groupCols.map((c) => c.name),
    defaultGroupColumn: defaultGroupCol.name,
    rows,
  };
}

function parseCountMatrix(text) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 3) throw new GenomicsFormatError('Count matrix must contain a header and at least 2 genes.');
  const sep = detectSep(lines[0]);
  const rawHeaders = splitDelimited(lines[0], sep);

  // Detect standard (N+1 headers) vs R-style (N sample headers for N+1 columns) using first complete data row
  let sampleNames = null;
  for (let r = 1; r < Math.min(lines.length, 25); r++) {
    const cols = splitDelimited(lines[r], sep);
    if (cols.length === rawHeaders.length + 1 && rawHeaders.length >= 2) {
      sampleNames = rawHeaders;
      break;
    }
    if (cols.length === rawHeaders.length && rawHeaders.length >= 3) {
      sampleNames = rawHeaders.slice(1);
      break;
    }
  }
  if (!sampleNames || sampleNames.length < 2) {
    throw new GenomicsFormatError('Count matrix must have a gene column and at least 2 numeric sample columns.');
  }
  const seenSamples = new Set();
  for (const s of sampleNames) {
    if (seenSamples.has(s)) throw new GenomicsFormatError(`Duplicate sample column "${s}" in count matrix.`);
    seenSamples.add(s);
  }

  const nSamples = sampleNames.length;
  const genes = [];
  const counts = []; // array of Float64Array(nSamples)
  const seenGenes = new Set();
  let skippedMalformed = 0;

  for (let r = 1; r < lines.length; r++) {
    const cols = splitDelimited(lines[r], sep);
    if (cols.length < nSamples + 1) {
      skippedMalformed += 1;
      continue;
    }
    const gene = cols[0];
    if (!gene || seenGenes.has(gene)) {
      skippedMalformed += 1;
      continue;
    }
    const rowVals = new Float64Array(nSamples);
    let ok = true;
    for (let s = 0; s < nSamples; s++) {
      const v = Number(cols[s + 1]);
      if (!Number.isFinite(v) || v < 0) {
        ok = false;
        break;
      }
      rowVals[s] = v;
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
  return { sampleNames, genes, counts, skippedMalformed };
}

/**
 * Run differential expression analysis from a raw gene count matrix + sample design table:
 * DESeq2 median-of-ratios (or CPM) normalization, voom log2-CPM transformation, Smyth (2004)
 * empirical Bayes moderated t-test, and Benjamini-Hochberg FDR adjustment.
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

  const mat = parseCountMatrix(countsText);
  const design = parseDesignTable(designText);
  const warnings = [];
  if (mat.skippedMalformed > 0) {
    warnings.push(`Skipped ${mat.skippedMalformed.toLocaleString()} malformed, duplicate, or negative-count row(s).`);
  }

  const resolvedGroupCol = groupColumn && design.groupColumns.includes(groupColumn)
    ? groupColumn
    : design.defaultGroupColumn;

  const sampleIdxByName = new Map(mat.sampleNames.map((s, idx) => [s, idx]));
  const matchedSamples = [];
  for (const row of design.rows) {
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

  let ctrl = String(controlGroup ?? '').trim();
  let trt = String(treatedGroup ?? '').trim();
  if (!ctrl || !availableGroups.includes(ctrl)) {
    ctrl = availableGroups.find((g) => /^(?:control|ctrl|wt|untreated|vehicle|normal|baseline)$/i.test(g)) || availableGroups[0];
  }
  if (!trt || !availableGroups.includes(trt) || trt === ctrl) {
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

  // Empirical Bayes variance moderation (Smyth 2004)
  const { priorDf, priorVar } = estimateEmpiricalBayesPrior(rawVars, dfResid);
  const dfTotal = priorDf + dfResid;
  const seFactor = Math.sqrt(1 / nCtrl + 1 / nTrt);

  const pvalues = new Float64Array(testedGenes.length);
  for (let i = 0; i < testedGenes.length; i++) {
    const g = testedGenes[i];
    const postVar = dfTotal > 0 ? (priorDf * priorVar + dfResid * g.rawVar) / dfTotal : g.rawVar;
    const lfcSE = Math.sqrt(Math.max(1e-12, postVar)) * seFactor;
    const stat = g.log2FoldChange / lfcSE;
    const pvalue = studentTTwoSidedPValue(stat, dfTotal);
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
    availableGroupColumns: design.groupColumns,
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
