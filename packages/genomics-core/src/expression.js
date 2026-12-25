import { readBoundedText } from './io.js';

const MAX_EXPRESSION_GENES = 100_000;
const MAX_EXPRESSION_SAMPLES = 500;

function detectDelimiter(headerLine) {
  const tabs = (headerLine.match(/\t/g) || []).length;
  const commas = (headerLine.match(/,/g) || []).length;
  const semis = (headerLine.match(/;/g) || []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return '\t';
  if (commas >= semis && commas > 0) return ',';
  if (semis > 0) return ';';
  return '\t';
}

const DECIMAL_COMMA_RE = /^[+-]?(?:\d+,\d*|\d*,\d+)(?:e[+-]?\d+)?$/i;
const ANNOTATION_COLUMN_RE = /^(?:gene_?name|gene_?symbol|symbol|hgnc_?symbol|mgi_?symbol|gene_?id|ensembl_?id|entrez_?(?:gene_?)?id|transcript_?id|description|gene_?biotype|biotype|gene_?type|chr|chrom|chromosome|seqnames?|start|end|strand|width|length|gene_?length|effective_?length|exon_?length|tx_?length|coord(?:inates)?|locus)$/i;

function parseNumericCell(token, decimalComma = false) {
  if (token === undefined || token === null || token === '' || /^(?:na|nan|null|\.?)$/i.test(token)) {
    return NaN;
  }
  const normalized = decimalComma && DECIMAL_COMMA_RE.test(token) ? token.replace(',', '.') : token;
  return Number(normalized);
}

function splitRow(line, delimiter) {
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
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/**
 * Parse a gene-by-sample expression matrix (TSV or CSV).
 * First column is the gene/feature ID; remaining columns are numeric sample measurements.
 * Rows with any non-finite/NA sample value are skipped and reported (never silently coerced to 0).
 */
export function parseExpressionMatrix(text, { maxGenes = MAX_EXPRESSION_GENES, maxSamples = MAX_EXPRESSION_SAMPLES } = {}) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 3) {
    throw new Error('Expression matrix must have a header row and at least 2 gene rows.');
  }
  const delimiter = detectDelimiter(lines[0]);
  const decimalComma = delimiter === ';';
  let headers = splitRow(lines[0], delimiter);
  const warnings = [];
  // R's default write.table(..., row.names=TRUE) omits the header for the row-name column.
  // Inspect up to the first 20 data rows so a missing final value in row 1 does not hide an
  // R-style shifted header, while consistent trailing delimiters (all empty last cells) do not trigger it.
  if (headers.length >= 2) {
    const probeLimit = Math.min(lines.length, 21);
    let extraColRows = 0;
    let nonEmptyLastColRows = 0;
    for (let r = 1; r < probeLimit; r++) {
      const cols = splitRow(lines[r], delimiter);
      if (cols.length === headers.length + 1) {
        extraColRows += 1;
        if (cols[cols.length - 1] !== '') nonEmptyLastColRows += 1;
      }
    }
    if (extraColRows > 0 && nonEmptyLastColRows > 0) {
      headers = ['gene', ...headers];
      warnings.push('Detected R-style header without row-name column; shifted sample headers by 1.');
    }
  }
  if (headers.length < 3) {
    throw new Error('Expression matrix must have a gene ID column and at least 2 sample columns.');
  }

  // Probe up to 50 data rows to exclude non-numeric or genomic annotation columns (e.g. gene_name, Length, Chr)
  const candidateHeaders = headers.slice(1);
  const nCand = candidateHeaders.length;
  const validNumCounts = new Int32Array(nCand);
  const nonNumTextCounts = new Int32Array(nCand);
  let probedRows = 0;
  for (let r = 1; r < lines.length && probedRows < 50; r++) {
    const cols = splitRow(lines[r], delimiter);
    if (cols.length < headers.length || !cols[0]) continue;
    probedRows += 1;
    for (let j = 0; j < nCand; j++) {
      const token = cols[j + 1];
      if (Number.isFinite(parseNumericCell(token, decimalComma))) {
        validNumCounts[j] += 1;
      } else if (token !== '' && !/^(?:na|nan|null|\.?)$/i.test(token)) {
        nonNumTextCounts[j] += 1;
      }
    }
  }

  const nonNumericMask = new Uint8Array(nCand);
  const namedAnnotMask = new Uint8Array(nCand);
  let nonAnnotNumericRemaining = 0;
  for (let j = 0; j < nCand; j++) {
    const isNonNumeric = probedRows > 0 && (validNumCounts[j] === 0 || nonNumTextCounts[j] > validNumCounts[j]);
    if (isNonNumeric) {
      nonNumericMask[j] = 1;
    } else if (ANNOTATION_COLUMN_RE.test(candidateHeaders[j])) {
      namedAnnotMask[j] = 1;
    } else {
      nonAnnotNumericRemaining += 1;
    }
  }
  const dropNamedAnnot = nonAnnotNumericRemaining >= 2;
  const allKeptIndices = [];
  const allKeptNames = [];
  const droppedColumns = [];
  for (let j = 0; j < nCand; j++) {
    if (nonNumericMask[j] || (dropNamedAnnot && namedAnnotMask[j])) {
      droppedColumns.push(candidateHeaders[j] || `column_${j + 2}`);
    } else {
      allKeptIndices.push(j + 1);
      allKeptNames.push(candidateHeaders[j]);
    }
  }
  if (droppedColumns.length > 0) {
    warnings.push(`Excluded annotation column(s): ${droppedColumns.join(', ')}.`);
  }
  if (allKeptNames.length < 2) {
    throw new Error('Expression matrix must have a gene ID column and at least 2 numeric sample columns.');
  }
  const sampleNames = allKeptNames.slice(0, maxSamples);
  const keptColIndices = allKeptIndices.slice(0, maxSamples);
  if (allKeptNames.length > maxSamples) {
    warnings.push(`Matrix has ${allKeptNames.length} samples; capped at ${maxSamples} samples.`);
  }

  const genes = [];
  const rawValues = [];
  const seenGenes = new Set();
  let skippedRows = 0;
  let duplicateGenes = 0;
  let truncated = false;
  let hasNegative = false;
  const minColsRequired = Math.max(...keptColIndices) + 1;

  for (let r = 1; r < lines.length; r++) {
    const cols = splitRow(lines[r], delimiter);
    if (cols.length < minColsRequired) {
      skippedRows += 1;
      continue;
    }
    const gene = cols[0];
    if (!gene) {
      skippedRows += 1;
      continue;
    }
    const row = new Float64Array(sampleNames.length);
    let valid = true;
    let rowHasNegative = false;
    for (let c = 0; c < sampleNames.length; c++) {
      const token = cols[keptColIndices[c]];
      const val = parseNumericCell(token, decimalComma);
      if (!Number.isFinite(val)) {
        valid = false;
        break;
      }
      if (val < 0) rowHasNegative = true;
      row[c] = val;
    }
    if (!valid) {
      skippedRows += 1;
      continue;
    }
    if (genes.length >= maxGenes) {
      truncated = true;
      break;
    }
    if (rowHasNegative) hasNegative = true;
    let uniqueGene = gene;
    if (seenGenes.has(uniqueGene)) {
      duplicateGenes += 1;
      let suffix = 2;
      while (seenGenes.has(`${gene}_${suffix}`)) suffix += 1;
      uniqueGene = `${gene}_${suffix}`;
    }
    seenGenes.add(uniqueGene);
    genes.push(uniqueGene);
    rawValues.push(row);
  }

  if (genes.length < 2) {
    throw new Error(`Expression matrix has only ${genes.length} valid numeric gene row(s) (${skippedRows} skipped).`);
  }
  if (skippedRows > 0) warnings.push(`Skipped ${skippedRows} row(s) with missing or non-numeric values.`);
  if (duplicateGenes > 0) warnings.push(`Disambiguated ${duplicateGenes} duplicate gene ID(s).`);
  if (truncated) warnings.push(`Capped matrix at ${maxGenes.toLocaleString()} genes.`);

  return {
    geneColumn: headers[0] || 'gene',
    sampleNames,
    genes,
    matrix: rawValues,
    skippedRows,
    truncated,
    hasNegative,
    warnings,
  };
}

/**
 * Parse an optional sample metadata table (TSV/CSV) and match rows to `sampleNames`.
 */
export function parseSampleMetadata(text, sampleNames) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 2) return { columns: [], bySample: {}, matchedCount: 0, warnings: ['Sample metadata table is empty.'] };
  const delimiter = detectDelimiter(lines[0]);
  let headers = splitRow(lines[0], delimiter);
  const warnings = [];
  let rStyleShifted = false;
  if (headers.length >= 1) {
    const probeLimit = Math.min(lines.length, 21);
    let extraColRows = 0;
    let nonEmptyLastColRows = 0;
    let exactColRows = 0;
    for (let r = 1; r < probeLimit; r++) {
      const cols = splitRow(lines[r], delimiter);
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
      warnings.push('Detected R-style header without row-name column in sample metadata; shifted headers by 1.');
    }
  }
  const sampleSet = new Set(sampleNames);
  const parsedRows = [];
  for (let r = 1; r < lines.length; r++) {
    parsedRows.push(splitRow(lines[r], delimiter));
  }

  let idIdx = rStyleShifted
    ? 0
    : Math.max(0, headers.findIndex((h) => /^(?:sample|sample_id|id|name|taxon|tip)$/i.test(h)));

  const countHits = (colIdx) => {
    const seen = new Set();
    for (const cols of parsedRows) {
      const id = cols[colIdx];
      if (id && sampleSet.has(id)) seen.add(id);
    }
    return seen.size;
  };
  if (countHits(idIdx) === 0) {
    let bestIdx = idIdx;
    let bestHits = 0;
    for (let c = 0; c < headers.length; c++) {
      const hits = countHits(c);
      if (hits > bestHits) {
        bestHits = hits;
        bestIdx = c;
      }
    }
    idIdx = bestIdx;
  }

  const otherCols = headers.filter((_, i) => i !== idIdx);
  const bySample = Object.create(null);
  let matchedCount = 0;

  for (const cols of parsedRows) {
    const id = cols[idIdx];
    if (!id || !sampleSet.has(id)) continue;
    const entry = Object.create(null);
    for (let c = 0; c < headers.length; c++) {
      if (c === idIdx) continue;
      entry[headers[c]] = cols[c] ?? '';
    }
    if (!Object.hasOwn(bySample, id)) matchedCount += 1;
    bySample[id] = entry;
  }

  if (matchedCount < sampleNames.length) {
    warnings.push(`Sample metadata matched ${matchedCount} of ${sampleNames.length} matrix samples.`);
  }
  return {
    idColumn: headers[idIdx],
    columns: otherCols,
    groupColumn: otherCols.find((c) => /^(?:group|condition|treatment|cell_type|cluster|cohort|status)$/i.test(c)) || otherCols[0] || null,
    bySample,
    matchedCount,
    warnings,
  };
}

/** Normalize an expression matrix (`log2cpm`, `log2`, or `none`). */
export function normalizeExpressionMatrix(parsed, normalization = 'log2cpm') {
  const { genes, sampleNames, matrix, hasNegative } = parsed;
  const nGenes = genes.length;
  const nSamples = sampleNames.length;
  const warnings = [...(parsed.warnings || [])];
  let effectiveNorm = normalization;

  if ((normalization === 'log2cpm' || normalization === 'log2') && hasNegative) {
    warnings.push(`Input contains negative values; fell back from ${normalization} to raw values (none).`);
    effectiveNorm = 'none';
  }

  const librarySizes = new Float64Array(nSamples);
  for (let r = 0; r < nGenes; r++) {
    const row = matrix[r];
    for (let c = 0; c < nSamples; c++) {
      librarySizes[c] += Math.max(0, row[c]);
    }
  }

  const normalized = new Array(nGenes);
  for (let r = 0; r < nGenes; r++) {
    const src = matrix[r];
    const dst = new Float64Array(nSamples);
    if (effectiveNorm === 'log2cpm') {
      for (let c = 0; c < nSamples; c++) {
        const lib = librarySizes[c] > 0 ? librarySizes[c] : 1;
        dst[c] = Math.log2((Math.max(0, src[c]) / lib) * 1e6 + 1);
      }
    } else if (effectiveNorm === 'log2') {
      for (let c = 0; c < nSamples; c++) {
        dst[c] = Math.log2(Math.max(0, src[c]) + 1);
      }
    } else {
      for (let c = 0; c < nSamples; c++) dst[c] = src[c];
    }
    normalized[r] = dst;
  }

  return { normalized, effectiveNorm, librarySizes: Array.from(librarySizes), warnings };
}

/**
 * Exact agglomerative hierarchical clustering (Euclidean distance, UPGMA average or complete linkage).
 * Returns deterministic leaf ordering and merge steps for dendrogram rendering.
 */
export function hierarchicalCluster(vectors, { linkage = 'average' } = {}) {
  const n = vectors.length;
  if (n === 0) return { order: [], merges: [] };
  if (n === 1) return { order: [0], merges: [] };

  const dim = vectors[0].length;
  const dist = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const vi = vectors[i];
    for (let j = i + 1; j < n; j++) {
      const vj = vectors[j];
      let sumSq = 0;
      for (let k = 0; k < dim; k++) {
        const d = vi[k] - vj[k];
        sumSq += d * d;
      }
      const dVal = Math.sqrt(sumSq);
      dist[i * n + j] = dVal;
      dist[j * n + i] = dVal;
    }
  }

  // Active clusters indexed by original slot id; distances updated in place.
  const active = [];
  for (let i = 0; i < n; i++) {
    active.push({ id: i, nodeId: i, size: 1, leaves: [i], height: 0 });
  }
  const merges = [];
  let nextNodeId = n;

  while (active.length > 1) {
    let bestI = 0;
    let bestJ = 1;
    let bestD = Infinity;
    for (let a = 0; a < active.length; a++) {
      const rowOffset = active[a].id * n;
      for (let b = a + 1; b < active.length; b++) {
        const d = dist[rowOffset + active[b].id];
        if (d < bestD - 1e-12) {
          bestD = d;
          bestI = a;
          bestJ = b;
        }
      }
    }

    const left = active[bestI];
    const right = active[bestJ];
    const mergedNode = {
      id: left.id,
      nodeId: nextNodeId++,
      size: left.size + right.size,
      leaves: [...left.leaves, ...right.leaves],
      height: bestD,
    };
    merges.push({
      nodeId: mergedNode.nodeId,
      left: left.nodeId,
      right: right.nodeId,
      leftLeaves: left.leaves,
      rightLeaves: right.leaves,
      height: bestD,
    });

    // Lance-Williams update
    for (let k = 0; k < active.length; k++) {
      if (k === bestI || k === bestJ) continue;
      const otherId = active[k].id;
      const dLeft = dist[left.id * n + otherId];
      const dRight = dist[right.id * n + otherId];
      const dNew = linkage === 'complete'
        ? Math.max(dLeft, dRight)
        : (dLeft * left.size + dRight * right.size) / (left.size + right.size);
      dist[left.id * n + otherId] = dNew;
      dist[otherId * n + left.id] = dNew;
    }

    active[bestI] = mergedNode;
    active.splice(bestJ, 1);
  }

  return { order: active[0].leaves, merges };
}

/**
 * Cyclic Jacobi eigendecomposition of a real symmetric m×m matrix (flat Float64Array).
 * Returns eigenvalues and eigenvectors sorted descending by eigenvalue.
 */
export function symmetricEigen(matrixFlat, m, maxSweeps = 100) {
  const A = new Float64Array(matrixFlat);
  const V = new Float64Array(m * m);
  for (let i = 0; i < m; i++) V[i * m + i] = 1;

  // Scale convergence thresholds relative to matrix magnitude so tiny-scale inputs
  // (e.g. 1e-8) converge identically to unit-scale inputs.
  let scale = 0;
  for (let i = 0; i < A.length; i++) {
    const a = Math.abs(A[i]);
    if (a > scale) scale = a;
  }
  const stopTol = scale > 0 ? scale * 1e-12 : 0;
  const pivotTol = scale > 0 ? scale * 1e-15 : 0;

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let maxOff = 0;
    for (let p = 0; p < m; p++) {
      for (let q = p + 1; q < m; q++) {
        const val = Math.abs(A[p * m + q]);
        if (val > maxOff) maxOff = val;
      }
    }
    if (maxOff <= stopTol) break;

    for (let p = 0; p < m; p++) {
      for (let q = p + 1; q < m; q++) {
        const apq = A[p * m + q];
        if (Math.abs(apq) <= pivotTol) continue;
        const app = A[p * m + p];
        const aqq = A[q * m + q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        A[p * m + p] = app - t * apq;
        A[q * m + q] = aqq + t * apq;
        A[p * m + q] = 0;
        A[q * m + p] = 0;

        for (let r = 0; r < m; r++) {
          if (r === p || r === q) continue;
          const arp = A[r * m + p];
          const arq = A[r * m + q];
          A[r * m + p] = c * arp - s * arq;
          A[p * m + r] = A[r * m + p];
          A[r * m + q] = s * arp + c * arq;
          A[q * m + r] = A[r * m + q];
        }
        for (let r = 0; r < m; r++) {
          const vrp = V[r * m + p];
          const vrq = V[r * m + q];
          V[r * m + p] = c * vrp - s * vrq;
          V[r * m + q] = s * vrp + c * vrq;
        }
      }
    }
  }

  const pairs = [];
  for (let i = 0; i < m; i++) {
    const vec = new Float64Array(m);
    for (let r = 0; r < m; r++) vec[r] = V[r * m + i];
    // Deterministic sign convention: largest-magnitude entry positive.
    let maxIdx = 0;
    for (let r = 1; r < m; r++) {
      if (Math.abs(vec[r]) > Math.abs(vec[maxIdx])) maxIdx = r;
    }
    if (vec[maxIdx] < 0) {
      for (let r = 0; r < m; r++) vec[r] = -vec[r];
    }
    pairs.push({ value: Math.max(0, A[i * m + i]), vector: vec });
  }
  pairs.sort((a, b) => b.value - a.value);
  return pairs;
}

/**
 * Exact sample PCA via Gram matrix eigendecomposition (`X_centered^T X_centered`).
 * `rows` is an array of Float64Array gene vectors of length `nSamples`.
 */
export function computeSamplePca(rows, sampleNames, genes) {
  const nGenes = rows.length;
  const nSamples = sampleNames.length;
  // Center each gene across samples.
  const centered = new Array(nGenes);
  for (let g = 0; g < nGenes; g++) {
    const src = rows[g];
    let mean = 0;
    for (let s = 0; s < nSamples; s++) mean += src[s];
    mean /= nSamples;
    const c = new Float64Array(nSamples);
    for (let s = 0; s < nSamples; s++) c[s] = src[s] - mean;
    centered[g] = c;
  }

  // Gram matrix G = X_c^T X_c (nSamples × nSamples)
  const gram = new Float64Array(nSamples * nSamples);
  for (let g = 0; g < nGenes; g++) {
    const row = centered[g];
    for (let i = 0; i < nSamples; i++) {
      const ri = row[i];
      const off = i * nSamples;
      for (let j = i; j < nSamples; j++) {
        gram[off + j] += ri * row[j];
      }
    }
  }
  for (let i = 0; i < nSamples; i++) {
    for (let j = i + 1; j < nSamples; j++) {
      gram[j * nSamples + i] = gram[i * nSamples + j];
    }
  }

  const eigen = symmetricEigen(gram, nSamples);
  const totalVar = eigen.reduce((sum, e) => sum + e.value, 0);
  const nComp = Math.min(3, nSamples);
  const varianceExplained = [];
  const scores = sampleNames.map((sample) => ({ sample, pc1: 0, pc2: 0, pc3: 0 }));
  const topLoadings = [];

  for (let k = 0; k < nComp; k++) {
    const lambda = eigen[k].value;
    const sigma = Math.sqrt(lambda);
    const pct = totalVar > 0 ? (lambda / totalVar) * 100 : 0;
    varianceExplained.push(pct);
    const v = eigen[k].vector;
    const key = `pc${k + 1}`;
    for (let s = 0; s < nSamples; s++) {
      scores[s][key] = v[s] * sigma;
    }
    // Gene loadings u_g = (X_c v)_g / sigma
    if (sigma > 1e-12) {
      const loadings = [];
      for (let g = 0; g < nGenes; g++) {
        const row = centered[g];
        let dot = 0;
        for (let s = 0; s < nSamples; s++) dot += row[s] * v[s];
        loadings.push({ gene: genes[g], loading: dot / sigma });
      }
      loadings.sort((a, b) => Math.abs(b.loading) - Math.abs(a.loading));
      topLoadings.push(loadings.slice(0, 15));
    } else {
      topLoadings.push([]);
    }
  }

  return { varianceExplained, scores, topLoadings };
}

/**
 * Complete Expression Map analysis pipeline: parse, normalize, select top variable genes,
 * Z-score scale, cluster rows & columns, and compute sample PCA.
 */
export async function analyzeExpressionMap(file, {
  metadataFile = null,
  normalization = 'log2cpm',
  topGenes = 50,
  scaleRows = 'zscore',
  linkage = 'average',
  signal,
} = {}) {
  const text = typeof file === 'string' ? file : await readBoundedText(file, { signal });
  const parsed = parseExpressionMatrix(text);
  const { normalized, effectiveNorm, librarySizes, warnings } = normalizeExpressionMatrix(parsed, normalization);

  let metadata = null;
  if (metadataFile) {
    const metaText = typeof metadataFile === 'string' ? metadataFile : await readBoundedText(metadataFile, { signal });
    metadata = parseSampleMetadata(metaText, parsed.sampleNames);
    warnings.push(...metadata.warnings);
  }

  const nSamples = parsed.sampleNames.length;
  const geneStats = parsed.genes.map((gene, idx) => {
    const row = normalized[idx];
    let mean = 0;
    for (let s = 0; s < nSamples; s++) mean += row[s];
    mean /= nSamples;
    let varSum = 0;
    for (let s = 0; s < nSamples; s++) {
      const d = row[s] - mean;
      varSum += d * d;
    }
    const variance = nSamples > 1 ? varSum / (nSamples - 1) : 0;
    return { idx, gene, mean, variance, sd: Math.sqrt(variance) };
  });

  // PCA uses up to top 2000 most variable genes (or all if fewer) for speed and stability.
  const ranked = [...geneStats].sort((a, b) => b.variance - a.variance || a.idx - b.idx);
  const pcaSubset = ranked.slice(0, Math.min(2000, ranked.length));
  const pca = computeSamplePca(
    pcaSubset.map((g) => normalized[g.idx]),
    parsed.sampleNames,
    pcaSubset.map((g) => g.gene),
  );

  // Attach sample metadata group to PCA scores.
  const groupCol = metadata?.groupColumn || null;
  for (const sc of pca.scores) {
    sc.group = groupCol ? (metadata.bySample[sc.sample]?.[groupCol] || 'Unassigned') : 'All samples';
  }

  // Heatmap uses top N variable genes.
  const topN = Math.max(2, Math.min(500, Math.floor(topGenes || 50), ranked.length));
  const heatGenes = ranked.slice(0, topN);
  const heatRows = heatGenes.map((g) => {
    const src = normalized[g.idx];
    const dst = new Float64Array(nSamples);
    if (scaleRows === 'zscore') {
      const sd = g.sd > 1e-12 ? g.sd : 0;
      for (let s = 0; s < nSamples; s++) {
        dst[s] = sd > 0 ? Math.max(-4, Math.min(4, (src[s] - g.mean) / sd)) : 0;
      }
    } else {
      for (let s = 0; s < nSamples; s++) dst[s] = src[s];
    }
    return dst;
  });

  // Cluster genes (rows) and samples (columns).
  const rowCluster = hierarchicalCluster(heatRows, { linkage });
  const sampleVectors = parsed.sampleNames.map((_, s) => {
    const v = new Float64Array(topN);
    for (let g = 0; g < topN; g++) v[g] = heatRows[g][s];
    return v;
  });
  const colCluster = hierarchicalCluster(sampleVectors, { linkage });

  const orderedGenes = rowCluster.order.map((i) => heatGenes[i].gene);
  const orderedSamples = colCluster.order.map((i) => parsed.sampleNames[i]);
  const orderedGroups = orderedSamples.map((s) => (groupCol ? (metadata.bySample[s]?.[groupCol] || 'Unassigned') : null));
  const orderedMatrix = rowCluster.order.map((ri) => {
    const row = heatRows[ri];
    return colCluster.order.map((ci) => row[ci]);
  });

  let minValue = Infinity;
  let maxValue = -Infinity;
  for (const row of orderedMatrix) {
    for (const v of row) {
      if (v < minValue) minValue = v;
      if (v > maxValue) maxValue = v;
    }
  }

  return {
    totalGenes: parsed.genes.length,
    totalSamples: nSamples,
    skippedRows: parsed.skippedRows,
    truncated: parsed.truncated,
    normalization: effectiveNorm,
    scaleRows,
    linkage,
    librarySizes,
    sampleNames: parsed.sampleNames,
    metadata: metadata ? {
      groupColumn: groupCol,
      columns: metadata.columns,
      matchedCount: metadata.matchedCount,
      bySample: metadata.bySample,
    } : null,
    heatmap: {
      genes: orderedGenes,
      samples: orderedSamples,
      groups: orderedGroups,
      values: orderedMatrix,
      rowCluster,
      colCluster,
      minValue: Number.isFinite(minValue) ? minValue : 0,
      maxValue: Number.isFinite(maxValue) ? maxValue : 0,
    },
    pca,
    warnings,
  };
}
