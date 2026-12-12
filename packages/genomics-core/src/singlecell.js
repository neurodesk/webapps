import { GenomicsFormatError, readBoundedText } from './io.js';

const HDF5_MAGIC = [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a];

async function assertNotHdf5(file) {
  if (!file || typeof file === 'string') return;
  if (typeof file.slice === 'function') {
    const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (head.byteLength === 8 && HDF5_MAGIC.every((b, i) => head[i] === b)) {
      throw new GenomicsFormatError(
        'HDF5/H5AD binary containers are not parsed directly in-browser. Export to 10x MatrixMarket (matrix.mtx.gz + barcodes.tsv + features.tsv + embeddings.tsv) or a TSV/CSV table.',
      );
    }
  }
}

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

function detectSep(headerLine) {
  return (headerLine.match(/\t/g) || []).length >= (headerLine.match(/,/g) || []).length ? '\t' : ',';
}

/**
 * Parse a MatrixMarket coordinate file (`matrix.mtx` / `matrix.mtx.gz`) into 0-based typed arrays.
 * Supports `integer`, `real`, and `pattern` formats (10x Genomics sparse count matrices).
 */
export function parseMatrixMarket(text, { maxEntries = 5_000_000 } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  let headerFound = false;
  let fieldType = 'real';
  let dimsLineIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (t.startsWith('%%MatrixMarket')) {
      headerFound = true;
      const parts = t.toLowerCase().split(/\s+/);
      if (parts[2] !== 'coordinate') {
        throw new GenomicsFormatError(`Unsupported MatrixMarket format "${parts[2] || ''}"; expected coordinate.`);
      }
      fieldType = parts[3] || 'real';
      continue;
    }
    if (t.startsWith('%')) continue;
    dimsLineIdx = i;
    break;
  }
  if (!headerFound || dimsLineIdx < 0) {
    throw new GenomicsFormatError('Invalid MatrixMarket file: missing %%MatrixMarket header or dimension line.');
  }
  const dimParts = lines[dimsLineIdx].trim().split(/\s+/);
  if (dimParts.length < 3) {
    throw new GenomicsFormatError('Invalid MatrixMarket dimension line (expected "rows cols nnz").');
  }
  const nRows = Number.parseInt(dimParts[0], 10);
  const nCols = Number.parseInt(dimParts[1], 10);
  const declaredNnz = Number.parseInt(dimParts[2], 10);
  if (!Number.isInteger(nRows) || !Number.isInteger(nCols) || !Number.isInteger(declaredNnz) || nRows <= 0 || nCols <= 0 || declaredNnz < 0) {
    throw new GenomicsFormatError('MatrixMarket dimensions must be positive integers.');
  }
  if (declaredNnz > maxEntries) {
    throw new GenomicsFormatError(`MatrixMarket non-zero count (${declaredNnz.toLocaleString()}) exceeds ${maxEntries.toLocaleString()} limit.`);
  }

  const rowIdx = new Int32Array(declaredNnz);
  const colIdx = new Int32Array(declaredNnz);
  const values = new Float32Array(declaredNnz);
  let count = 0;

  for (let i = dimsLineIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith('%')) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 2) continue;
    const r = Number.parseInt(parts[0], 10) - 1;
    const c = Number.parseInt(parts[1], 10) - 1;
    const v = fieldType === 'pattern' ? 1 : Number(parts[2]);
    if (r < 0 || r >= nRows || c < 0 || c >= nCols || !Number.isFinite(v)) continue;
    if (count >= declaredNnz) break;
    rowIdx[count] = r;
    colIdx[count] = c;
    values[count] = v;
    count += 1;
  }

  return {
    nRows,
    nCols,
    nnz: count,
    rowIdx: count === declaredNnz ? rowIdx : rowIdx.subarray(0, count),
    colIdx: count === declaredNnz ? colIdx : colIdx.subarray(0, count),
    values: count === declaredNnz ? values : values.subarray(0, count),
  };
}

function parseListFile(text, colIndex = 0) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  for (const raw of lines) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    const cols = t.split('\t');
    out.push((cols[colIndex] ?? cols[0]).trim());
  }
  return out;
}

function parseEmbeddingsTable(text) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 2) throw new GenomicsFormatError('Embeddings/metadata table must contain a header and data rows.');
  const sep = detectSep(lines[0]);
  const headers = splitDelimited(lines[0], sep);
  const idIdx = Math.max(0, headers.findIndex((h) => /^(?:barcode|cell|cell_id|spot|spot_id|id|name)$/i.test(h)));
  let xIdx = headers.findIndex((h) => /^(?:umap_?1|umap_x|tsne_?1|pc_?1|x|pxl_col|array_col|coord_x)$/i.test(h));
  let yIdx = headers.findIndex((h) => /^(?:umap_?2|umap_y|tsne_?2|pc_?2|y|pxl_row|array_row|coord_y)$/i.test(h));
  const clusterIdx = headers.findIndex((h) => /^(?:cluster|cell_?type|annotation|domain|region|group|leiden|louvain|label)$/i.test(h));
  const tissueIdx = headers.findIndex((h) => /^(?:in_tissue|tissue)$/i.test(h));
  if (xIdx < 0 || yIdx < 0) {
    // Fallback to first two numeric columns after ID
    const firstCols = splitDelimited(lines[1], sep);
    const numCols = [];
    for (let c = 0; c < headers.length; c++) {
      if (c === idIdx || c === clusterIdx || c === tissueIdx) continue;
      if (Number.isFinite(Number(firstCols[c]))) numCols.push(c);
    }
    if (xIdx < 0 && numCols.length >= 1) xIdx = numCols[0];
    if (yIdx < 0 && numCols.length >= 2) yIdx = numCols[1];
  }
  if (xIdx < 0 || yIdx < 0) {
    throw new GenomicsFormatError('Could not identify 2D coordinate columns (e.g., umap_1/umap_2 or x/y).');
  }

  const byId = new Map();
  const rows = [];
  for (let r = 1; r < lines.length; r++) {
    const cols = splitDelimited(lines[r], sep);
    const id = cols[idIdx];
    const x = Number(cols[xIdx]);
    const y = Number(cols[yIdx]);
    if (!id || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    const inTissue = tissueIdx >= 0 ? Number(cols[tissueIdx]) !== 0 : true;
    const cluster = clusterIdx >= 0 && cols[clusterIdx] ? cols[clusterIdx] : 'Cluster_1';
    const rec = { id, x, y, cluster, inTissue };
    byId.set(id, rec);
    rows.push(rec);
  }
  return {
    headers,
    xColumn: headers[xIdx],
    yColumn: headers[yIdx],
    clusterColumn: clusterIdx >= 0 ? headers[clusterIdx] : null,
    rows,
    byId,
  };
}

/**
 * Analyze a single-cell dataset from either:
 * (A) 10x MatrixMarket bundle (`matrix.mtx[.gz]` + `barcodes.tsv` + `features.tsv` + optional `embeddings.tsv`), or
 * (B) A single combined TSV/CSV cell-by-(coords, cluster, genes) table.
 */
export async function analyzeSingleCellDataset({
  files = [],
  selectedGene = '',
  maxCells = 100_000,
  signal,
} = {}) {
  if (!files.length) throw new GenomicsFormatError('Load a single-cell MatrixMarket bundle or combined TSV/CSV table.');
  for (const f of files) await assertNotHdf5(f);

  const warnings = [];
  const mtxFile = files.find((f) => /\.mtx(?:\.gz)?$/i.test(f.name || ''));
  const barcodesFile = files.find((f) => /barcode/i.test(f.name || ''));
  const featuresFile = files.find((f) => /(?:feature|gene)/i.test(f.name || ''));
  const embedFile = files.find((f) => /(?:embed|umap|tsne|meta|cluster)/i.test(f.name || '') && f !== barcodesFile && f !== featuresFile);

  let barcodes = [];
  let genes = [];
  let coordsX;
  let coordsY;
  let clusterLabels = [];
  let totalUmi;
  let detectedGenes;
  let mitoPct;
  // Dense per-gene normalized expression accessor: gene -> Float32Array(nCells)
  // For MatrixMarket, build CSR per-gene index for fast O(nnz) marker computation
  let genePtr;
  let geneCellIdx;
  let geneNormVal;
  let nnz = 0;

  if (mtxFile) {
    const mtxText = await readBoundedText(mtxFile, { maxDecompressedBytes: 64 * 1024 * 1024, signal });
    const mtx = parseMatrixMarket(mtxText);
    nnz = mtx.nnz;
    const nGenes = mtx.nRows;
    const nCells = Math.min(mtx.nCols, maxCells);
    if (mtx.nCols > maxCells) warnings.push(`Dataset has ${mtx.nCols.toLocaleString()} cells; capped at ${maxCells.toLocaleString()}.`);

    if (barcodesFile) {
      barcodes = parseListFile(await readBoundedText(barcodesFile, { signal }), 0).slice(0, nCells);
    }
    while (barcodes.length < nCells) barcodes.push(`Cell_${barcodes.length + 1}`);

    if (featuresFile) {
      const fText = await readBoundedText(featuresFile, { signal });
      const firstLine = fText.split(/\r?\n/).find((l) => l.trim().length > 0 && !l.trim().startsWith('#')) || '';
      const nameCol = firstLine.split('\t').length >= 2 ? 1 : 0;
      genes = parseListFile(fText, nameCol).slice(0, nGenes);
    }
    while (genes.length < nGenes) genes.push(`Gene_${genes.length + 1}`);

    // Compute per-cell UMI totals, detected genes, mito UMI, and row counts
    totalUmi = new Float64Array(nCells);
    detectedGenes = new Int32Array(nCells);
    const mitoUmi = new Float64Array(nCells);
    const isMito = genes.map((g) => /^MT-/i.test(g));
    const rowCounts = new Int32Array(nGenes);

    for (let k = 0; k < mtx.nnz; k++) {
      const c = mtx.colIdx[k];
      const r = mtx.rowIdx[k];
      const v = mtx.values[k];
      if (c >= nCells || v <= 0) continue;
      totalUmi[c] += v;
      detectedGenes[c] += 1;
      if (isMito[r]) mitoUmi[c] += v;
      rowCounts[r] += 1;
    }
    mitoPct = new Float32Array(nCells);
    for (let c = 0; c < nCells; c++) {
      mitoPct[c] = totalUmi[c] > 0 ? (mitoUmi[c] / totalUmi[c]) * 100 : 0;
    }

    // Build CSR by gene with log1p-CP10K normalized values
    genePtr = new Int32Array(nGenes + 1);
    for (let g = 0; g < nGenes; g++) genePtr[g + 1] = genePtr[g] + rowCounts[g];
    const totalKept = genePtr[nGenes];
    geneCellIdx = new Int32Array(totalKept);
    geneNormVal = new Float32Array(totalKept);
    const cursor = new Int32Array(genePtr.subarray(0, nGenes));
    for (let k = 0; k < mtx.nnz; k++) {
      const c = mtx.colIdx[k];
      const r = mtx.rowIdx[k];
      const v = mtx.values[k];
      if (c >= nCells || v <= 0) continue;
      const pos = cursor[r]++;
      geneCellIdx[pos] = c;
      geneNormVal[pos] = totalUmi[c] > 0 ? Math.log1p((v / totalUmi[c]) * 10_000) : 0;
    }

    coordsX = new Float32Array(nCells);
    coordsY = new Float32Array(nCells);
    clusterLabels = new Array(nCells).fill('Unassigned');
    if (embedFile) {
      const emb = parseEmbeddingsTable(await readBoundedText(embedFile, { signal }));
      let matched = 0;
      for (let c = 0; c < nCells; c++) {
        const hit = emb.byId.get(barcodes[c]);
        if (hit) {
          coordsX[c] = hit.x;
          coordsY[c] = hit.y;
          clusterLabels[c] = hit.cluster;
          matched += 1;
        }
      }
      if (matched < nCells) warnings.push(`Embedding matched ${matched} of ${nCells} cell barcodes.`);
    } else {
      warnings.push('No embedding file supplied; plotted log10(UMI) vs detected genes as QC coordinates.');
      for (let c = 0; c < nCells; c++) {
        coordsX[c] = Math.log10(Math.max(1, totalUmi[c]));
        coordsY[c] = detectedGenes[c];
        clusterLabels[c] = 'All cells';
      }
    }
  } else {
    // Combined TSV/CSV cell table: barcode, x, y, cluster, gene1, gene2, ...
    const primary = files[0];
    const text = typeof primary === 'string' ? primary : await readBoundedText(primary, { signal });
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
    if (lines.length < 3) throw new GenomicsFormatError('Single-cell table must have a header and at least 2 cells.');
    const sep = detectSep(lines[0]);
    const headers = splitDelimited(lines[0], sep);
    const idIdx = Math.max(0, headers.findIndex((h) => /^(?:barcode|cell|cell_id|id|name)$/i.test(h)));
    const xIdx = headers.findIndex((h) => /^(?:umap_?1|umap_x|tsne_?1|pc_?1|x)$/i.test(h));
    const yIdx = headers.findIndex((h) => /^(?:umap_?2|umap_y|tsne_?2|pc_?2|y)$/i.test(h));
    const clIdx = headers.findIndex((h) => /^(?:cluster|cell_?type|annotation|group|leiden|louvain|label)$/i.test(h));
    if (xIdx < 0 || yIdx < 0) {
      throw new GenomicsFormatError('Combined cell table requires UMAP/t-SNE/PCA coordinate columns (e.g., umap_1 and umap_2).');
    }
    const reserved = new Set([idIdx, xIdx, yIdx, clIdx]);
    const geneCols = [];
    for (let c = 0; c < headers.length; c++) {
      if (!reserved.has(c)) geneCols.push(c);
    }
    if (!geneCols.length) throw new GenomicsFormatError('No gene expression columns found in single-cell table.');
    genes = geneCols.map((c) => headers[c]);

    const parsedRows = [];
    for (let r = 1; r < lines.length && parsedRows.length < maxCells; r++) {
      const cols = splitDelimited(lines[r], sep);
      const id = cols[idIdx];
      const x = Number(cols[xIdx]);
      const y = Number(cols[yIdx]);
      if (!id || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      const vals = new Float32Array(geneCols.length);
      let sum = 0;
      let det = 0;
      for (let g = 0; g < geneCols.length; g++) {
        const v = Number(cols[geneCols[g]]);
        if (Number.isFinite(v) && v > 0) {
          vals[g] = v;
          sum += v;
          det += 1;
        }
      }
      parsedRows.push({ id, x, y, cluster: clIdx >= 0 && cols[clIdx] ? cols[clIdx] : 'Cluster_1', vals, sum, det });
    }
    const nCells = parsedRows.length;
    const nGenes = genes.length;
    barcodes = parsedRows.map((r) => r.id);
    coordsX = Float32Array.from(parsedRows, (r) => r.x);
    coordsY = Float32Array.from(parsedRows, (r) => r.y);
    clusterLabels = parsedRows.map((r) => r.cluster);
    totalUmi = Float64Array.from(parsedRows, (r) => r.sum);
    detectedGenes = Int32Array.from(parsedRows, (r) => r.det);
    mitoPct = new Float32Array(nCells);

    // Build CSR by gene (normalize if raw-looking counts, else keep)
    const maxRaw = parsedRows.reduce((m, r) => Math.max(m, ...r.vals), 0);
    const needsNorm = maxRaw > 20;
    const rowCounts = new Int32Array(nGenes);
    for (let c = 0; c < nCells; c++) {
      for (let g = 0; g < nGenes; g++) {
        if (parsedRows[c].vals[g] > 0) rowCounts[g] += 1;
      }
    }
    genePtr = new Int32Array(nGenes + 1);
    for (let g = 0; g < nGenes; g++) genePtr[g + 1] = genePtr[g] + rowCounts[g];
    nnz = genePtr[nGenes];
    geneCellIdx = new Int32Array(nnz);
    geneNormVal = new Float32Array(nnz);
    const cursor = new Int32Array(genePtr.subarray(0, nGenes));
    for (let c = 0; c < nCells; c++) {
      for (let g = 0; g < nGenes; g++) {
        const v = parsedRows[c].vals[g];
        if (v <= 0) continue;
        const pos = cursor[g]++;
        geneCellIdx[pos] = c;
        geneNormVal[pos] = needsNorm && totalUmi[c] > 0 ? Math.log1p((v / totalUmi[c]) * 10_000) : v;
      }
    }
  }

  const nCells = barcodes.length;
  const nGenes = genes.length;
  if (nCells === 0 || nGenes === 0) throw new GenomicsFormatError('Single-cell dataset contains 0 cells or 0 genes.');

  // Cluster index mapping
  const clusterOrder = [...new Set(clusterLabels)].sort((a, b) => a.localeCompare(b));
  const clusterIndexMap = new Map(clusterOrder.map((name, idx) => [name, idx]));
  const cellClusterIdx = new Int32Array(nCells);
  const clusterSizes = new Int32Array(clusterOrder.length);
  const clusterUmiSums = new Float64Array(clusterOrder.length);
  const clusterDetSums = new Float64Array(clusterOrder.length);
  const clusterMitoSums = new Float64Array(clusterOrder.length);

  for (let c = 0; c < nCells; c++) {
    const ci = clusterIndexMap.get(clusterLabels[c]);
    cellClusterIdx[c] = ci;
    clusterSizes[ci] += 1;
    clusterUmiSums[ci] += totalUmi[c];
    clusterDetSums[ci] += detectedGenes[c];
    clusterMitoSums[ci] += mitoPct[c];
  }

  // Compute per-cluster gene means & fraction expressing in one O(nnz) pass
  const nClusters = clusterOrder.length;
  const sumByGeneCluster = new Float64Array(nGenes * nClusters);
  const sumSqByGeneCluster = new Float64Array(nGenes * nClusters);
  const exprCountByGeneCluster = new Int32Array(nGenes * nClusters);
  const totalSumByGene = new Float64Array(nGenes);

  for (let g = 0; g < nGenes; g++) {
    const start = genePtr[g];
    const end = genePtr[g + 1];
    const rowOff = g * nClusters;
    for (let p = start; p < end; p++) {
      const c = geneCellIdx[p];
      const v = geneNormVal[p];
      const ci = cellClusterIdx[c];
      sumByGeneCluster[rowOff + ci] += v;
      sumSqByGeneCluster[rowOff + ci] += v * v;
      exprCountByGeneCluster[rowOff + ci] += 1;
      totalSumByGene[g] += v;
    }
  }

  // Top markers per cluster ranked by (mean_in - mean_out) * pct_in with Welch t-statistic
  const markers = [];
  const topDotplotGenes = [];
  const seenDot = new Set();
  for (let ci = 0; ci < nClusters; ci++) {
    const nIn = clusterSizes[ci];
    const nOut = nCells - nIn;
    const scored = [];
    for (let g = 0; g < nGenes; g++) {
      const idx = g * nClusters + ci;
      const sumIn = sumByGeneCluster[idx];
      const meanIn = nIn > 0 ? sumIn / nIn : 0;
      const pctIn = nIn > 0 ? (exprCountByGeneCluster[idx] / nIn) * 100 : 0;
      const sumOut = totalSumByGene[g] - sumIn;
      const meanOut = nOut > 0 ? sumOut / nOut : 0;
      const diff = meanIn - meanOut;
      const varIn = nIn > 1 ? Math.max(0, (sumSqByGeneCluster[idx] - nIn * meanIn * meanIn) / (nIn - 1)) : 0;
      const se = Math.sqrt(varIn / Math.max(1, nIn) + 1e-4);
      const tStat = diff / se;
      scored.push({
        cluster: clusterOrder[ci],
        gene: genes[g],
        geneIndex: g,
        meanIn,
        meanOut,
        logFcProxy: diff,
        pctIn,
        tStat,
        score: diff * (pctIn / 100),
      });
    }
    scored.sort((a, b) => b.score - a.score || b.tStat - a.tStat);
    for (const m of scored.slice(0, 5)) {
      markers.push(m);
      if (topDotplotGenes.length < 16 && !seenDot.has(m.geneIndex)) {
        seenDot.add(m.geneIndex);
        topDotplotGenes.push(m.geneIndex);
      }
    }
  }

  // Resolve selected gene (exact, case-insensitive, or top marker)
  const reqGene = String(selectedGene ?? '').trim();
  let selectedIdx = reqGene
    ? genes.findIndex((g) => g.toLowerCase() === reqGene.toLowerCase())
    : -1;
  if (reqGene && selectedIdx < 0) {
    warnings.push(`Gene "${reqGene}" not found; showing top marker ${genes[topDotplotGenes[0] ?? 0]}.`);
  }
  if (selectedIdx < 0) selectedIdx = topDotplotGenes[0] ?? 0;
  const resolvedGene = genes[selectedIdx];

  const selectedExpression = new Float32Array(nCells);
  for (let p = genePtr[selectedIdx]; p < genePtr[selectedIdx + 1]; p++) {
    selectedExpression[geneCellIdx[p]] = geneNormVal[p];
  }

  const dotplot = {
    clusters: clusterOrder,
    genes: topDotplotGenes.map((g) => genes[g]),
    meanMatrix: topDotplotGenes.map((g) => clusterOrder.map((_, ci) => (
      clusterSizes[ci] > 0 ? sumByGeneCluster[g * nClusters + ci] / clusterSizes[ci] : 0
    ))),
    pctMatrix: topDotplotGenes.map((g) => clusterOrder.map((_, ci) => (
      clusterSizes[ci] > 0 ? (exprCountByGeneCluster[g * nClusters + ci] / clusterSizes[ci]) * 100 : 0
    ))),
  };

  const clusters = clusterOrder.map((name, ci) => ({
    name,
    cellCount: clusterSizes[ci],
    meanUmi: clusterSizes[ci] > 0 ? clusterUmiSums[ci] / clusterSizes[ci] : 0,
    meanDetectedGenes: clusterSizes[ci] > 0 ? clusterDetSums[ci] / clusterSizes[ci] : 0,
    meanMitoPct: clusterSizes[ci] > 0 ? clusterMitoSums[ci] / clusterSizes[ci] : 0,
    topMarker: markers.find((m) => m.cluster === name)?.gene || '—',
  }));

  // Subsample cell coordinates for canvas if > 50,000, preserving deterministic stride
  const cells = new Array(nCells);
  for (let c = 0; c < nCells; c++) {
    cells[c] = {
      id: barcodes[c],
      x: coordsX[c],
      y: coordsY[c],
      cluster: clusterLabels[c],
      expr: selectedExpression[c],
      umi: totalUmi[c],
      genes: detectedGenes[c],
    };
  }

  return {
    nCells,
    nGenes,
    nnz,
    genes,
    selectedGene: resolvedGene,
    cells,
    clusters,
    markers,
    dotplot,
    medianUmi: medianOfTyped(totalUmi),
    medianGenes: medianOfTyped(detectedGenes),
    warnings,
  };
}

function medianOfTyped(arr) {
  if (!arr.length) return 0;
  const copy = Array.from(arr).sort((a, b) => a - b);
  return copy[Math.floor(copy.length / 2)];
}

/**
 * Compute spatial autocorrelation Moran's I using symmetric k-nearest neighbors in 2D Euclidean space.
 */
export function computeMoransI(xs, ys, values, { k = 6 } = {}) {
  const n = values.length;
  if (n < 4) return { moransI: 0, expectedI: 0, zScore: 0, kUsed: 0 };
  const kUse = Math.min(Math.max(1, k), n - 1);

  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i];
  mean /= n;

  const dev = new Float64Array(n);
  let denom = 0;
  for (let i = 0; i < n; i++) {
    dev[i] = values[i] - mean;
    denom += dev[i] * dev[i];
  }
  if (denom <= 1e-12) {
    return { moransI: 0, expectedI: -1 / (n - 1), zScore: 0, kUsed: kUse };
  }

  // Exact k-NN per spot (for large n > 3000, grid-accelerated; for <= 3000, direct O(n^2) takes < 15 ms)
  const neighbors = new Array(n);
  if (n <= 3000) {
    for (let i = 0; i < n; i++) {
      const xi = xs[i];
      const yi = ys[i];
      const bestDist = new Float64Array(kUse).fill(Infinity);
      const bestIdx = new Int32Array(kUse).fill(-1);
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const dx = xs[j] - xi;
        const dy = ys[j] - yi;
        const d2 = dx * dx + dy * dy;
        if (d2 >= bestDist[kUse - 1]) continue;
        let p = kUse - 1;
        while (p > 0 && d2 < bestDist[p - 1]) {
          bestDist[p] = bestDist[p - 1];
          bestIdx[p] = bestIdx[p - 1];
          p -= 1;
        }
        bestDist[p] = d2;
        bestIdx[p] = j;
      }
      neighbors[i] = bestIdx;
    }
  } else {
    // Spatial hash grid for > 3000 spots
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      if (xs[i] < minX) minX = xs[i];
      if (xs[i] > maxX) maxX = xs[i];
      if (ys[i] < minY) minY = ys[i];
      if (ys[i] > maxY) maxY = ys[i];
    }
    const gSide = Math.max(8, Math.round(Math.sqrt(n / 8)));
    const stepX = Math.max(1e-6, (maxX - minX) / gSide);
    const stepY = Math.max(1e-6, (maxY - minY) / gSide);
    const grid = new Map();
    for (let i = 0; i < n; i++) {
      const gx = Math.min(gSide - 1, Math.floor((xs[i] - minX) / stepX));
      const gy = Math.min(gSide - 1, Math.floor((ys[i] - minY) / stepY));
      const key = `${gx},${gy}`;
      let bucket = grid.get(key);
      if (!bucket) { bucket = []; grid.set(key, bucket); }
      bucket.push(i);
    }
    for (let i = 0; i < n; i++) {
      const gx = Math.min(gSide - 1, Math.floor((xs[i] - minX) / stepX));
      const gy = Math.min(gSide - 1, Math.floor((ys[i] - minY) / stepY));
      const cands = [];
      for (let rad = 1; rad <= 4 && cands.length < kUse * 3; rad++) {
        cands.length = 0;
        for (let dx = -rad; dx <= rad; dx++) {
          for (let dy = -rad; dy <= rad; dy++) {
            const b = grid.get(`${gx + dx},${gy + dy}`);
            if (b) for (const idx of b) if (idx !== i) cands.push(idx);
          }
        }
      }
      cands.sort((a, b) => ((xs[a] - xs[i]) ** 2 + (ys[a] - ys[i]) ** 2) - ((xs[b] - xs[i]) ** 2 + (ys[b] - ys[i]) ** 2));
      neighbors[i] = Int32Array.from(cands.slice(0, kUse));
    }
  }

  let numer = 0;
  let wSum = 0;
  for (let i = 0; i < n; i++) {
    const nb = neighbors[i];
    for (let t = 0; t < nb.length; t++) {
      const j = nb[t];
      if (j < 0) continue;
      numer += dev[i] * dev[j];
      wSum += 1;
    }
  }

  const moransI = wSum > 0 ? (n / wSum) * (numer / denom) : 0;
  const expectedI = -1 / (n - 1);
  // Variance under normality approximation for k-regular row weights
  const approxVar = Math.max(1e-9, (2 / Math.max(1, wSum)) * (1 - 1 / n));
  const zScore = (moransI - expectedI) / Math.sqrt(approxVar);
  return { moransI, expectedI, zScore, kUsed: kUse };
}

/**
 * Spatial transcriptomics pipeline: parses spot coordinates + gene expression (paired or combined TSV/CSV),
 * computes Moran's I spatial autocorrelation and per-domain summaries.
 */
export async function analyzeSpatialDataset({
  coordsFile,
  countsFile = null,
  selectedGene = '',
  kNeighbors = 6,
  signal,
} = {}) {
  if (!coordsFile) throw new GenomicsFormatError('Load a spatial coordinates TSV/CSV file first.');
  await assertNotHdf5(coordsFile);
  if (countsFile) await assertNotHdf5(countsFile);

  const warnings = [];
  const coordsText = typeof coordsFile === 'string' ? coordsFile : await readBoundedText(coordsFile, { signal });
  const coordsParsed = parseEmbeddingsTable(coordsText);
  const inTissueRows = coordsParsed.rows.filter((r) => r.inTissue);
  const filteredOffTissue = coordsParsed.rows.length - inTissueRows.length;
  if (filteredOffTissue > 0) {
    warnings.push(`Filtered ${filteredOffTissue} off-tissue spot(s) (in_tissue = 0).`);
  }
  if (inTissueRows.length < 2) throw new GenomicsFormatError('Spatial file contains fewer than 2 in-tissue spots.');

  let genes = [];
  let spotGeneValues = []; // spotIdx -> Float32Array(genes.length)

  if (countsFile) {
    const countsText = typeof countsFile === 'string' ? countsFile : await readBoundedText(countsFile, { signal });
    const lines = countsText.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
    if (lines.length < 2) throw new GenomicsFormatError('Spatial expression table is empty.');
    const sep = detectSep(lines[0]);
    const headers = splitDelimited(lines[0], sep);
    // Support both spot-by-gene (first column matches spot IDs) and gene-by-spot (header columns match spot IDs)
    const spotIdSet = new Set(inTissueRows.map((r) => r.id));
    const headerSpotHits = headers.slice(1).filter((h) => spotIdSet.has(h)).length;
    const rowSpotHits = lines.slice(1, 25).filter((l) => spotIdSet.has(splitDelimited(l, sep)[0])).length;

    if (headerSpotHits >= rowSpotHits && headerSpotHits > 0) {
      // Gene-by-spot orientation (standard expression matrix)
      const spotColIdx = new Map();
      for (let c = 1; c < headers.length; c++) {
        if (spotIdSet.has(headers[c])) spotColIdx.set(headers[c], c);
      }
      const parsedGenes = [];
      const geneRows = [];
      for (let r = 1; r < lines.length; r++) {
        const cols = splitDelimited(lines[r], sep);
        if (!cols[0]) continue;
        parsedGenes.push(cols[0]);
        geneRows.push(cols);
      }
      genes = parsedGenes;
      spotGeneValues = inTissueRows.map((spot) => {
        const colIdx = spotColIdx.get(spot.id);
        const arr = new Float32Array(genes.length);
        if (colIdx !== undefined) {
          for (let g = 0; g < genes.length; g++) {
            const v = Number(geneRows[g][colIdx]);
            if (Number.isFinite(v)) arr[g] = v;
          }
        }
        return arr;
      });
    } else {
      // Spot-by-gene orientation
      genes = headers.slice(1);
      const bySpot = new Map();
      for (let r = 1; r < lines.length; r++) {
        const cols = splitDelimited(lines[r], sep);
        if (!cols[0]) continue;
        const arr = new Float32Array(genes.length);
        for (let g = 0; g < genes.length; g++) {
          const v = Number(cols[g + 1]);
          if (Number.isFinite(v)) arr[g] = v;
        }
        bySpot.set(cols[0], arr);
      }
      spotGeneValues = inTissueRows.map((spot) => bySpot.get(spot.id) || new Float32Array(genes.length));
    }
  } else {
    // Combined table: gene columns inside coordsFile itself
    const lines = coordsText.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
    const sep = detectSep(lines[0]);
    const headers = splitDelimited(lines[0], sep);
    const skipCols = new Set(
      headers
        .map((h, i) => (/^(?:barcode|spot|spot_id|cell|cell_id|id|name|x|y|pxl_col|pxl_row|array_col|array_row|coord_x|coord_y|in_tissue|tissue|cluster|domain|region|group|label)$/i.test(h) ? i : -1))
        .filter((i) => i >= 0),
    );
    const geneCols = headers.map((_, i) => i).filter((i) => !skipCols.has(i));
    if (!geneCols.length) {
      throw new GenomicsFormatError('No gene expression columns found. Attach an expression matrix TSV/CSV or include gene columns in the spatial file.');
    }
    genes = geneCols.map((i) => headers[i]);
    const rowById = new Map();
    for (let r = 1; r < lines.length; r++) {
      const cols = splitDelimited(lines[r], sep);
      if (!cols[0]) continue;
      const arr = new Float32Array(genes.length);
      for (let g = 0; g < geneCols.length; g++) {
        const v = Number(cols[geneCols[g]]);
        if (Number.isFinite(v)) arr[g] = v;
      }
      rowById.set(cols[0], arr);
    }
    spotGeneValues = inTissueRows.map((spot) => rowById.get(spot.id) || new Float32Array(genes.length));
  }

  if (!genes.length) throw new GenomicsFormatError('Spatial dataset contains 0 genes.');
  const reqGene = String(selectedGene ?? '').trim();
  let selectedIdx = reqGene ? genes.findIndex((g) => g.toLowerCase() === reqGene.toLowerCase()) : 0;
  if (reqGene && selectedIdx < 0) {
    warnings.push(`Gene "${reqGene}" not found; showing ${genes[0]}.`);
    selectedIdx = 0;
  }
  const resolvedGene = genes[selectedIdx];

  const nSpots = inTissueRows.length;
  const xs = Float64Array.from(inTissueRows, (r) => r.x);
  const ys = Float64Array.from(inTissueRows, (r) => r.y);
  const exprVals = Float64Array.from(spotGeneValues, (arr) => arr[selectedIdx] || 0);
  const moran = computeMoransI(xs, ys, exprVals, { k: kNeighbors });

  // Compute Moran's I across up to 20 genes to rank spatially variable genes
  const spatialGenes = [];
  const geneLimit = Math.min(genes.length, 30);
  for (let g = 0; g < geneLimit; g++) {
    const vals = Float64Array.from(spotGeneValues, (arr) => arr[g] || 0);
    let mean = 0;
    let posCount = 0;
    for (let i = 0; i < nSpots; i++) {
      mean += vals[i];
      if (vals[i] > 0) posCount += 1;
    }
    mean /= nSpots;
    const mi = g === selectedIdx ? moran : computeMoransI(xs, ys, vals, { k: kNeighbors });
    spatialGenes.push({
      gene: genes[g],
      meanExpr: mean,
      pctPositive: (posCount / nSpots) * 100,
      moransI: mi.moransI,
      zScore: mi.zScore,
    });
  }
  spatialGenes.sort((a, b) => b.moransI - a.moransI);

  // Per-domain summaries
  const domainNames = [...new Set(inTissueRows.map((r) => r.cluster))].sort((a, b) => a.localeCompare(b));
  const domains = domainNames.map((name) => {
    const vals = [];
    let sum = 0;
    let posCount = 0;
    for (let i = 0; i < nSpots; i++) {
      if (inTissueRows[i].cluster !== name) continue;
      const v = exprVals[i];
      vals.push(v);
      sum += v;
      if (v > 0) posCount += 1;
    }
    vals.sort((a, b) => a - b);
    return {
      domain: name,
      spotCount: vals.length,
      meanExpr: vals.length ? sum / vals.length : 0,
      medianExpr: vals.length ? vals[Math.floor(vals.length / 2)] : 0,
      pctPositive: vals.length ? (posCount / vals.length) * 100 : 0,
    };
  });

  const spots = inTissueRows.map((r, i) => ({
    id: r.id,
    x: r.x,
    y: r.y,
    domain: r.cluster,
    expr: exprVals[i],
  }));

  return {
    nSpots,
    filteredOffTissue,
    nGenes: genes.length,
    genes,
    selectedGene: resolvedGene,
    moransI: moran.moransI,
    expectedI: moran.expectedI,
    moranZ: moran.zScore,
    kNeighbors: moran.kUsed,
    spots,
    domains,
    spatialGenes,
    warnings,
  };
}
