import { GenomicsFormatError, GenomicsLimitError, readBoundedText } from './io.js';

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
 * Supports `integer`, `real`, and `pattern` formats (10x Genomics sparse count matrices), enforces
 * dimension bounds before allocation, and aggregates duplicate `(row, col)` coordinates by summing.
 */
export function parseMatrixMarket(text, {
  maxEntries = 5_000_000,
  maxRows = 100_000,
  maxCols = 100_000,
} = {}) {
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
  if (!/^\d+$/.test(dimParts[0]) || !/^\d+$/.test(dimParts[1]) || !/^\d+$/.test(dimParts[2])) {
    throw new GenomicsFormatError('MatrixMarket dimensions must be non-negative integers.');
  }
  const nRows = Number(dimParts[0]);
  const nCols = Number(dimParts[1]);
  const declaredNnz = Number(dimParts[2]);
  if (!Number.isSafeInteger(nRows) || !Number.isSafeInteger(nCols) || !Number.isSafeInteger(declaredNnz) || nRows <= 0 || nCols <= 0 || declaredNnz < 0) {
    throw new GenomicsFormatError('MatrixMarket dimensions must be positive integers.');
  }
  if (nRows > maxRows) {
    throw new GenomicsLimitError(`MatrixMarket row count (${nRows.toLocaleString()}) exceeds ${maxRows.toLocaleString()} limit.`);
  }
  if (nCols > maxCols) {
    throw new GenomicsLimitError(`MatrixMarket column count (${nCols.toLocaleString()}) exceeds ${maxCols.toLocaleString()} limit.`);
  }
  if (declaredNnz > maxEntries) {
    throw new GenomicsLimitError(`MatrixMarket non-zero count (${declaredNnz.toLocaleString()}) exceeds ${maxEntries.toLocaleString()} limit.`);
  }

  const rawRowIdx = new Int32Array(declaredNnz);
  const rawColIdx = new Int32Array(declaredNnz);
  const rawValues = new Float32Array(declaredNnz);
  const rowCounts = new Int32Array(nRows);
  let rawCount = 0;
  let extraLines = 0;
  const warnings = [];

  for (let i = dimsLineIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith('%')) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 2) continue;
    if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) continue;
    const r = Number(parts[0]) - 1;
    const c = Number(parts[1]) - 1;
    if (!Number.isSafeInteger(r) || !Number.isSafeInteger(c) || r < 0 || r >= nRows || c < 0 || c >= nCols) continue;
    if (fieldType !== 'pattern' && (parts.length < 3 || parts[2] === '')) continue;
    const v = fieldType === 'pattern' ? 1 : Number(parts[2]);
    if (!Number.isFinite(v)) continue;
    if (rawCount >= declaredNnz) {
      extraLines += 1;
      continue;
    }
    rawRowIdx[rawCount] = r;
    rawColIdx[rawCount] = c;
    rawValues[rawCount] = v;
    rowCounts[r] += 1;
    rawCount += 1;
  }

  if (rawCount < declaredNnz) {
    warnings.push(`MatrixMarket header declared ${declaredNnz.toLocaleString()} entries, but parsed ${rawCount.toLocaleString()}.`);
  } else if (extraLines > 0) {
    warnings.push(`MatrixMarket file contained ${extraLines.toLocaleString()} extra entry line(s) beyond declared nnz (${declaredNnz.toLocaleString()}).`);
  }

  // Bucket entries by row and aggregate any duplicate (row, col) coordinates by summing values
  const rowPtr = new Int32Array(nRows + 1);
  for (let r = 0; r < nRows; r++) rowPtr[r + 1] = rowPtr[r] + rowCounts[r];
  const bCols = new Int32Array(rawCount);
  const bVals = new Float32Array(rawCount);
  const cursor = new Int32Array(rowPtr.subarray(0, nRows));
  for (let k = 0; k < rawCount; k++) {
    const r = rawRowIdx[k];
    const pos = cursor[r]++;
    bCols[pos] = rawColIdx[k];
    bVals[pos] = rawValues[k];
  }

  const outRowIdx = new Int32Array(rawCount);
  const outColIdx = new Int32Array(rawCount);
  const outValues = new Float32Array(rawCount);
  let outCount = 0;
  let duplicateMerged = 0;

  for (let r = 0; r < nRows; r++) {
    const start = rowPtr[r];
    const end = rowPtr[r + 1];
    const len = end - start;
    if (len === 0) continue;
    if (len === 1) {
      outRowIdx[outCount] = r;
      outColIdx[outCount] = bCols[start];
      outValues[outCount] = bVals[start];
      outCount += 1;
      continue;
    }
    // Fast check: strictly increasing columns (zero duplicates)
    let strictlySorted = true;
    for (let p = start + 1; p < end; p++) {
      if (bCols[p] <= bCols[p - 1]) {
        strictlySorted = false;
        break;
      }
    }
    if (strictlySorted) {
      for (let p = start; p < end; p++) {
        outRowIdx[outCount] = r;
        outColIdx[outCount] = bCols[p];
        outValues[outCount] = bVals[p];
        outCount += 1;
      }
    } else {
      const order = new Int32Array(len);
      for (let i = 0; i < len; i++) order[i] = start + i;
      order.sort((a, b) => bCols[a] - bCols[b]);
      let curCol = bCols[order[0]];
      let curVal = bVals[order[0]];
      for (let i = 1; i < len; i++) {
        const idx = order[i];
        if (bCols[idx] === curCol) {
          curVal += bVals[idx];
          duplicateMerged += 1;
        } else {
          outRowIdx[outCount] = r;
          outColIdx[outCount] = curCol;
          outValues[outCount] = curVal;
          outCount += 1;
          curCol = bCols[idx];
          curVal = bVals[idx];
        }
      }
      outRowIdx[outCount] = r;
      outColIdx[outCount] = curCol;
      outValues[outCount] = curVal;
      outCount += 1;
    }
  }

  if (duplicateMerged > 0) {
    warnings.push(`Aggregated ${duplicateMerged.toLocaleString()} duplicate (row, col) MatrixMarket coordinate(s) by summing.`);
  }

  return {
    nRows,
    nCols,
    nnz: outCount,
    declaredNnz,
    rawEntries: rawCount,
    duplicateMerged,
    rowIdx: outCount === rawCount ? outRowIdx : outRowIdx.subarray(0, outCount),
    colIdx: outCount === rawCount ? outColIdx : outColIdx.subarray(0, outCount),
    values: outCount === rawCount ? outValues : outValues.subarray(0, outCount),
    warnings,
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

function parseEmbeddingsTable(text, { rejectDuplicateIds = false, missingCluster = 'Cluster_1' } = {}) {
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
    if (byId.has(id)) {
      if (rejectDuplicateIds) {
        throw new GenomicsFormatError(`Duplicate spot/cell ID "${id}" found in coordinate table.`);
      }
      continue;
    }
    const inTissue = tissueIdx >= 0 ? Number(cols[tissueIdx]) !== 0 : true;
    const cluster = clusterIdx >= 0 && cols[clusterIdx] ? cols[clusterIdx] : missingCluster;
    const rec = { id, x, y, cluster, inTissue };
    byId.set(id, rec);
    rows.push(rec);
  }
  return {
    headers,
    idIdx,
    xIdx,
    yIdx,
    clusterIdx,
    tissueIdx,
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
  let expressionUnits = 'log1p CP10K';
  let genePtr;
  let geneCellIdx;
  let geneNormVal;
  let nnz = 0;

  if (mtxFile) {
    const mtxText = await readBoundedText(mtxFile, { maxDecompressedBytes: 64 * 1024 * 1024, signal });
    const mtx = parseMatrixMarket(mtxText, { maxCols: Math.max(100_000, maxCells) });
    warnings.push(...mtx.warnings);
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

    // Determine whether MatrixMarket values are non-negative counts vs pre-normalized/negative values
    let hasNegativeOrFractional = false;
    for (let k = 0; k < mtx.nnz; k++) {
      const v = mtx.values[k];
      if (v < 0 || Math.abs(v - Math.round(v)) > 1e-4) {
        hasNegativeOrFractional = true;
        break;
      }
    }
    const needsNorm = !hasNegativeOrFractional;
    expressionUnits = needsNorm ? 'log1p CP10K' : 'Input values';

    totalUmi = new Float64Array(nCells);
    detectedGenes = new Int32Array(nCells);
    const mitoUmi = new Float64Array(nCells);
    const isMito = genes.map((g) => /^MT-/i.test(g));
    const rowCounts = new Int32Array(nGenes);

    for (let k = 0; k < mtx.nnz; k++) {
      const c = mtx.colIdx[k];
      const r = mtx.rowIdx[k];
      const v = mtx.values[k];
      if (c >= nCells) continue;
      if (needsNorm && v <= 0) continue;
      if (!needsNorm && v === 0) continue;
      if (v > 0) {
        totalUmi[c] += v;
        detectedGenes[c] += 1;
        if (isMito[r]) mitoUmi[c] += v;
      }
      rowCounts[r] += 1;
    }
    mitoPct = new Float32Array(nCells);
    for (let c = 0; c < nCells; c++) {
      mitoPct[c] = totalUmi[c] > 0 ? (mitoUmi[c] / totalUmi[c]) * 100 : 0;
    }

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
      if (c >= nCells) continue;
      if (needsNorm && v <= 0) continue;
      if (!needsNorm && v === 0) continue;
      const pos = cursor[r]++;
      geneCellIdx[pos] = c;
      geneNormVal[pos] = needsNorm && totalUmi[c] > 0 ? Math.log1p((v / totalUmi[c]) * 10_000) : v;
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
    const isMito = genes.map((g) => /^MT-/i.test(g));

    const parsedRows = [];
    let maxRaw = 0;
    let hasNegativeOrFractional = false;
    for (let r = 1; r < lines.length && parsedRows.length < maxCells; r++) {
      const cols = splitDelimited(lines[r], sep);
      const id = cols[idIdx];
      const x = Number(cols[xIdx]);
      const y = Number(cols[yIdx]);
      if (!id || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      const vals = new Float32Array(geneCols.length);
      let sum = 0;
      let mitoSum = 0;
      let det = 0;
      for (let g = 0; g < geneCols.length; g++) {
        const v = Number(cols[geneCols[g]]);
        if (Number.isFinite(v) && v !== 0) {
          vals[g] = v;
          if (v > maxRaw) maxRaw = v;
          if (v < 0 || Math.abs(v - Math.round(v)) > 1e-4) hasNegativeOrFractional = true;
          if (v > 0) {
            sum += v;
            det += 1;
            if (isMito[g]) mitoSum += v;
          }
        }
      }
      parsedRows.push({
        id,
        x,
        y,
        cluster: clIdx >= 0 && cols[clIdx] ? cols[clIdx] : 'Cluster_1',
        vals,
        sum,
        mitoPct: sum > 0 ? (mitoSum / sum) * 100 : 0,
        det,
      });
    }
    const nCells = parsedRows.length;
    const nGenes = genes.length;
    barcodes = parsedRows.map((r) => r.id);
    coordsX = Float32Array.from(parsedRows, (r) => r.x);
    coordsY = Float32Array.from(parsedRows, (r) => r.y);
    clusterLabels = parsedRows.map((r) => r.cluster);
    totalUmi = Float64Array.from(parsedRows, (r) => r.sum);
    detectedGenes = Int32Array.from(parsedRows, (r) => r.det);
    mitoPct = Float32Array.from(parsedRows, (r) => r.mitoPct);

    // Normalize only when values look like raw non-negative integer counts (>20); otherwise preserve input scale
    const needsNorm = !hasNegativeOrFractional && maxRaw > 20;
    expressionUnits = needsNorm ? 'log1p CP10K' : 'Input values';
    const rowCounts = new Int32Array(nGenes);
    for (let c = 0; c < nCells; c++) {
      for (let g = 0; g < nGenes; g++) {
        const v = parsedRows[c].vals[g];
        if (needsNorm ? v > 0 : v !== 0) rowCounts[g] += 1;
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
        if (needsNorm ? v <= 0 : v === 0) continue;
        const pos = cursor[g]++;
        geneCellIdx[pos] = c;
        geneNormVal[pos] = needsNorm && totalUmi[c] > 0 ? Math.log1p((v / totalUmi[c]) * 10_000) : v;
      }
    }
  }

  const nCells = barcodes.length;
  const nGenes = genes.length;
  if (nCells === 0 || nGenes === 0) throw new GenomicsFormatError('Single-cell dataset contains 0 cells or 0 genes.');

  const clusterOrder = [...new Set(clusterLabels)].sort((a, b) => a.localeCompare(b));
  const nClusters = clusterOrder.length;
  if (nGenes * nClusters > 20_000_000) {
    throw new GenomicsLimitError(
      `Marker matrix size (${nGenes.toLocaleString()} genes × ${nClusters.toLocaleString()} clusters) exceeds 20,000,000-cell safety limit.`,
    );
  }

  const clusterIndexMap = new Map(clusterOrder.map((name, idx) => [name, idx]));
  const cellClusterIdx = new Int32Array(nCells);
  const clusterSizes = new Int32Array(nClusters);
  const clusterUmiSums = new Float64Array(nClusters);
  const clusterDetSums = new Float64Array(nClusters);
  const clusterMitoSums = new Float64Array(nClusters);

  for (let c = 0; c < nCells; c++) {
    const ci = clusterIndexMap.get(clusterLabels[c]);
    cellClusterIdx[c] = ci;
    clusterSizes[ci] += 1;
    clusterUmiSums[ci] += totalUmi[c];
    clusterDetSums[ci] += detectedGenes[c];
    clusterMitoSums[ci] += mitoPct[c];
  }

  // Compute per-cluster gene sums, sums of squares, and % expressing in one O(nnz) pass
  const sumByGeneCluster = new Float64Array(nGenes * nClusters);
  const sumSqByGeneCluster = new Float64Array(nGenes * nClusters);
  const exprCountByGeneCluster = new Int32Array(nGenes * nClusters);
  const totalSumByGene = new Float64Array(nGenes);
  const totalSumSqByGene = new Float64Array(nGenes);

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
      if (v > 0) exprCountByGeneCluster[rowOff + ci] += 1;
      totalSumByGene[g] += v;
      totalSumSqByGene[g] += v * v;
    }
  }

  // Top markers per cluster ranked by (mean_in - mean_out) * pct_in with exact two-sample Welch's t-statistic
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
      const sumSqIn = sumSqByGeneCluster[idx];
      const meanIn = nIn > 0 ? sumIn / nIn : 0;
      const pctIn = nIn > 0 ? Math.min(100, (exprCountByGeneCluster[idx] / nIn) * 100) : 0;
      const sumOut = totalSumByGene[g] - sumIn;
      const sumSqOut = totalSumSqByGene[g] - sumSqIn;
      const meanOut = nOut > 0 ? sumOut / nOut : 0;
      const diff = meanIn - meanOut;

      let tStat = null;
      if (nIn >= 2 && nOut >= 2) {
        const varIn = Math.max(0, (sumSqIn - nIn * meanIn * meanIn) / (nIn - 1));
        const varOut = Math.max(0, (sumSqOut - nOut * meanOut * meanOut) / (nOut - 1));
        const se = Math.sqrt(varIn / nIn + varOut / nOut);
        if (se > 0) tStat = diff / se;
        else if (diff === 0) tStat = 0;
        else tStat = null;
      }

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
    scored.sort((a, b) => (b.score - a.score) || ((b.tStat ?? -Infinity) - (a.tStat ?? -Infinity)));
    for (const m of scored.slice(0, 5)) {
      markers.push(m);
      if (topDotplotGenes.length < 16 && !seenDot.has(m.geneIndex)) {
        seenDot.add(m.geneIndex);
        topDotplotGenes.push(m.geneIndex);
      }
    }
  }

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
      clusterSizes[ci] > 0 ? Math.min(100, (exprCountByGeneCluster[g * nClusters + ci] / clusterSizes[ci]) * 100) : 0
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
    expressionUnits,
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
 * Build an exact undirected symmetric binary k-nearest-neighbor graph in 2D Euclidean space.
 * Edge `(i, j)` exists whenever `j` is among `i`'s k-NN OR `i` is among `j`'s k-NN.
 * Precomputes Cliff-Ord weight invariants (`S0`, `S1 = 2*S0`, `S2 = 4*sum(d_i^2)`) so the graph
 * can be reused across hundreds of genes in O(E) per gene.
 */
export function buildSymmetricKnnGraph(xs, ys, { k = 6 } = {}) {
  const n = xs.length;
  if (n < 2) {
    return { n, kUsed: 0, adj: [], s0: 0, s1: 0, s2: 0 };
  }
  const kUse = Math.min(Math.max(1, Math.round(k)), n - 1);
  const directed = new Array(n);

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
      directed[i] = bestIdx;
    }
  } else {
    // Exact expanding-ring spatial hash grid (stops only when ring lower bound >= kth neighbor distance)
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      if (xs[i] < minX) minX = xs[i];
      if (xs[i] > maxX) maxX = xs[i];
      if (ys[i] < minY) minY = ys[i];
      if (ys[i] > maxY) maxY = ys[i];
    }
    const gSide = Math.max(8, Math.round(Math.sqrt(n / 8)));
    const span = Math.max(1e-6, maxX - minX, maxY - minY);
    const step = span / gSide;
    const maxGx = Math.floor((maxX - minX) / step);
    const maxGy = Math.floor((maxY - minY) / step);
    const maxRad = Math.max(maxGx, maxGy) + 1;
    const grid = new Map();
    const cellX = new Int32Array(n);
    const cellY = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const gx = Math.floor((xs[i] - minX) / step);
      const gy = Math.floor((ys[i] - minY) / step);
      cellX[i] = gx;
      cellY[i] = gy;
      const key = gx * 65536 + gy;
      let bucket = grid.get(key);
      if (!bucket) { bucket = []; grid.set(key, bucket); }
      bucket.push(i);
    }

    for (let i = 0; i < n; i++) {
      const xi = xs[i];
      const yi = ys[i];
      const gx = cellX[i];
      const gy = cellY[i];
      const bestDist = new Float64Array(kUse).fill(Infinity);
      const bestIdx = new Int32Array(kUse).fill(-1);
      let found = 0;

      const considerBucket = (bx, by) => {
        if (bx < 0 || bx > maxGx || by < 0 || by > maxGy) return;
        const b = grid.get(bx * 65536 + by);
        if (!b) return;
        for (let bi = 0; bi < b.length; bi++) {
          const j = b[bi];
          if (j === i) continue;
          const dx = xs[j] - xi;
          const dy = ys[j] - yi;
          const d2 = dx * dx + dy * dy;
          if (found < kUse || d2 < bestDist[kUse - 1]) {
            let p = kUse - 1;
            while (p > 0 && d2 < bestDist[p - 1]) {
              bestDist[p] = bestDist[p - 1];
              bestIdx[p] = bestIdx[p - 1];
              p -= 1;
            }
            bestDist[p] = d2;
            bestIdx[p] = j;
            if (found < kUse) found += 1;
          }
        }
      };

      considerBucket(gx, gy);
      for (let rad = 1; rad <= maxRad; rad++) {
        // Exact Euclidean lower bound from (xi, yi) to any cell outside ring rad-1:
        // At least (rad - 1) full cells separate (gx, gy) from ring rad
        const minOutsideDist = Math.max(0, (rad - 1) * step);
        if (found >= kUse && minOutsideDist * minOutsideDist >= bestDist[kUse - 1]) break;
        for (let dx = -rad; dx <= rad; dx++) {
          considerBucket(gx + dx, gy - rad);
          considerBucket(gx + dx, gy + rad);
        }
        for (let dy = -rad + 1; dy <= rad - 1; dy++) {
          considerBucket(gx - rad, gy + dy);
          considerBucket(gx + rad, gy + dy);
        }
      }
      directed[i] = bestIdx;
    }
  }

  // Symmetrize into undirected binary union graph
  const adjSets = Array.from({ length: n }, () => new Set());
  for (let i = 0; i < n; i++) {
    const nb = directed[i];
    for (let t = 0; t < nb.length; t++) {
      const j = nb[t];
      if (j >= 0 && j !== i) {
        adjSets[i].add(j);
        adjSets[j].add(i);
      }
    }
  }

  const adj = new Array(n);
  let s0 = 0;
  let sumDegSq = 0;
  for (let i = 0; i < n; i++) {
    const arr = Int32Array.from(adjSets[i]);
    adj[i] = arr;
    s0 += arr.length;
    sumDegSq += arr.length * arr.length;
  }
  const s1 = 2 * s0;
  const s2 = 4 * sumDegSq;
  return { n, kUsed: kUse, adj, s0, s1, s2 };
}

/**
 * Compute global Moran's I spatial autocorrelation and exact Cliff-Ord (1981) randomization
 * expectation, variance, and z-score over an undirected symmetric binary k-NN graph.
 * Scale-invariant across arbitrary expression magnitudes; returns `zScore: null` when `n < 4`
 * or variance is undefined (e.g., constant gene).
 */
export function computeMoransI(xs, ys, values, { k = 6, graph = null } = {}) {
  const n = values.length;
  if (n < 2) return { moransI: null, expectedI: null, zScore: null, kUsed: 0 };

  const g = graph || buildSymmetricKnnGraph(xs, ys, { k });
  const expectedI = -1 / (n - 1);

  // Detect exact constant vectors before mean subtraction so IEEE-754 rounding residuals (e.g., 6 × 0.1)
  // never produce spurious non-zero Moran's I after maxAbsDev normalization.
  let allEqual = true;
  const firstVal = values[0];
  for (let i = 1; i < n; i++) {
    if (values[i] !== firstVal) {
      allEqual = false;
      break;
    }
  }
  if (allEqual || g.s0 <= 0) {
    return { moransI: 0, expectedI, zScore: null, kUsed: g.kUsed };
  }

  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i];
  mean /= n;

  const dev = new Float64Array(n);
  let maxAbsDev = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    dev[i] = d;
    const a = Math.abs(d);
    if (a > maxAbsDev) maxAbsDev = a;
  }
  if (maxAbsDev === 0 || !Number.isFinite(maxAbsDev)) {
    return { moransI: 0, expectedI, zScore: null, kUsed: g.kUsed };
  }

  // Normalize deviations by maxAbsDev for exact scale invariance without underflow/overflow
  const invScale = 1 / maxAbsDev;
  let denom = 0;
  let sum4 = 0;
  for (let i = 0; i < n; i++) {
    const u = dev[i] * invScale;
    dev[i] = u;
    const u2 = u * u;
    denom += u2;
    sum4 += u2 * u2;
  }
  if (denom <= 0 || !Number.isFinite(denom)) {
    return { moransI: 0, expectedI, zScore: null, kUsed: g.kUsed };
  }

  let numer = 0;
  for (let i = 0; i < n; i++) {
    const nb = g.adj[i];
    const ui = dev[i];
    for (let t = 0; t < nb.length; t++) {
      numer += ui * dev[nb[t]];
    }
  }

  const s0 = g.s0;
  const s1 = g.s1;
  const s2 = g.s2;
  const moransI = (n / s0) * (numer / denom);

  // Exact Cliff-Ord randomization variance requires n >= 4 (denominator has (n-1)(n-2)(n-3))
  let zScore = null;
  if (n >= 4) {
    const b2 = (n * sum4) / (denom * denom);
    const s0Sq = s0 * s0;
    const num1 = n * ((n * n - 3 * n + 3) * s1 - n * s2 + 3 * s0Sq);
    const num2 = b2 * ((n * n - n) * s1 - 2 * n * s2 + 6 * s0Sq);
    const den = (n - 1) * (n - 2) * (n - 3) * s0Sq;
    const eI2 = den > 0 ? (num1 - num2) / den : expectedI * expectedI;
    const varI = eI2 - expectedI * expectedI;
    if (varI > 1e-15) {
      zScore = (moransI - expectedI) / Math.sqrt(varI);
    }
  }

  return { moransI, expectedI, zScore, kUsed: g.kUsed };
}

/**
 * Spatial transcriptomics pipeline: parses spot coordinates + gene expression (paired or combined TSV/CSV),
 * rejects duplicate spot IDs and zero-match joins, computes exact symmetric Cliff-Ord Moran's I across
 * genes, and summarizes expression per tissue domain.
 */
export async function analyzeSpatialDataset({
  coordsFile,
  countsFile = null,
  selectedGene = '',
  kNeighbors = 6,
  maxRankedGenes = 500,
  signal,
} = {}) {
  if (!coordsFile) throw new GenomicsFormatError('Load a spatial coordinates TSV/CSV file first.');
  await assertNotHdf5(coordsFile);
  if (countsFile) await assertNotHdf5(countsFile);

  const warnings = [];
  const coordsText = typeof coordsFile === 'string' ? coordsFile : await readBoundedText(coordsFile, { signal });
  const coordsParsed = parseEmbeddingsTable(coordsText, { rejectDuplicateIds: true, missingCluster: 'Unassigned' });
  let inTissueRows = coordsParsed.rows.filter((r) => r.inTissue);
  const filteredOffTissue = coordsParsed.rows.length - inTissueRows.length;
  if (filteredOffTissue > 0) {
    warnings.push(`Filtered ${filteredOffTissue} off-tissue spot(s) (in_tissue = 0).`);
  }
  if (inTissueRows.length < 2) throw new GenomicsFormatError('Spatial file contains fewer than 2 in-tissue spots.');

  let genes = [];
  let spotGeneValues = []; // matchedSpotIdx -> Float32Array(genes.length)

  if (countsFile) {
    const countsText = typeof countsFile === 'string' ? countsFile : await readBoundedText(countsFile, { signal });
    const lines = countsText.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
    if (lines.length < 2) throw new GenomicsFormatError('Spatial expression table is empty.');
    const sep = detectSep(lines[0]);
    const headers = splitDelimited(lines[0], sep);
    const spotIdSet = new Set(inTissueRows.map((r) => r.id));
    const headerSpotHits = headers.slice(1).filter((h) => spotIdSet.has(h)).length;
    const rowSpotHits = lines.slice(1, 25).filter((l) => spotIdSet.has(splitDelimited(l, sep)[0])).length;

    if (headerSpotHits >= rowSpotHits && headerSpotHits > 0) {
      // Gene-by-spot orientation
      const seenCols = new Set();
      const spotColIdx = new Map();
      for (let c = 1; c < headers.length; c++) {
        const h = headers[c];
        if (!h) continue;
        if (seenCols.has(h)) {
          throw new GenomicsFormatError(`Duplicate spot ID "${h}" in spatial expression header.`);
        }
        seenCols.add(h);
        if (spotIdSet.has(h)) spotColIdx.set(h, c);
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

      const matchedRows = [];
      const matchedVals = [];
      for (const spot of inTissueRows) {
        const colIdx = spotColIdx.get(spot.id);
        if (colIdx === undefined) continue;
        const arr = new Float32Array(genes.length);
        for (let g = 0; g < genes.length; g++) {
          const v = Number(geneRows[g][colIdx]);
          if (Number.isFinite(v)) arr[g] = v;
        }
        matchedRows.push(spot);
        matchedVals.push(arr);
      }
      if (matchedRows.length === 0) {
        throw new GenomicsFormatError('No spot IDs matched between the spatial coordinates file and expression matrix.');
      }
      if (matchedRows.length < inTissueRows.length) {
        warnings.push(
          `Matched ${matchedRows.length} of ${inTissueRows.length} in-tissue spots with expression data; excluded ${inTissueRows.length - matchedRows.length} unmatched spot(s).`,
        );
      }
      inTissueRows = matchedRows;
      spotGeneValues = matchedVals;
    } else {
      // Spot-by-gene orientation
      genes = headers.slice(1);
      const bySpot = new Map();
      for (let r = 1; r < lines.length; r++) {
        const cols = splitDelimited(lines[r], sep);
        const sid = cols[0];
        if (!sid) continue;
        if (bySpot.has(sid)) {
          throw new GenomicsFormatError(`Duplicate spot ID "${sid}" in spatial expression table.`);
        }
        const arr = new Float32Array(genes.length);
        for (let g = 0; g < genes.length; g++) {
          const v = Number(cols[g + 1]);
          if (Number.isFinite(v)) arr[g] = v;
        }
        bySpot.set(sid, arr);
      }
      const matchedRows = [];
      const matchedVals = [];
      for (const spot of inTissueRows) {
        const vals = bySpot.get(spot.id);
        if (!vals) continue;
        matchedRows.push(spot);
        matchedVals.push(vals);
      }
      if (matchedRows.length === 0) {
        throw new GenomicsFormatError('No spot IDs matched between the spatial coordinates file and expression matrix.');
      }
      if (matchedRows.length < inTissueRows.length) {
        warnings.push(
          `Matched ${matchedRows.length} of ${inTissueRows.length} in-tissue spots with expression data; excluded ${inTissueRows.length - matchedRows.length} unmatched spot(s).`,
        );
      }
      inTissueRows = matchedRows;
      spotGeneValues = matchedVals;
    }
    if (inTissueRows.length < 2) {
      throw new GenomicsFormatError('Fewer than 2 in-tissue spots matched the expression matrix.');
    }
  } else {
    // Combined table: gene columns inside coordsFile itself
    const lines = coordsText.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
    const sep = detectSep(lines[0]);
    const headers = splitDelimited(lines[0], sep);
    const skipCols = new Set([
      coordsParsed.idIdx,
      coordsParsed.xIdx,
      coordsParsed.yIdx,
      coordsParsed.clusterIdx,
      coordsParsed.tissueIdx,
    ].filter((i) => i >= 0));
    headers.forEach((h, i) => {
      if (/^(?:barcode|spot|spot_id|cell|cell_id|id|name|x|y|pxl_col|pxl_row|array_col|array_row|coord_x|coord_y|in_tissue|tissue|cluster|domain|region|group|label)$/i.test(h)) {
        skipCols.add(i);
      }
    });
    const geneCols = headers.map((_, i) => i).filter((i) => !skipCols.has(i));
    if (!geneCols.length) {
      throw new GenomicsFormatError('No gene expression columns found. Attach an expression matrix TSV/CSV or include gene columns in the spatial file.');
    }
    genes = geneCols.map((i) => headers[i]);
    const rowById = new Map();
    for (let r = 1; r < lines.length; r++) {
      const cols = splitDelimited(lines[r], sep);
      const sid = cols[coordsParsed.idIdx];
      if (!sid) continue;
      const arr = new Float32Array(genes.length);
      for (let g = 0; g < geneCols.length; g++) {
        const v = Number(cols[geneCols[g]]);
        if (Number.isFinite(v)) arr[g] = v;
      }
      rowById.set(sid, arr);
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
  const graph = buildSymmetricKnnGraph(xs, ys, { k: kNeighbors });

  const exprVals = Float64Array.from(spotGeneValues, (arr) => arr[selectedIdx] || 0);
  const moran = computeMoransI(xs, ys, exprVals, { k: kNeighbors, graph });

  // Reuse single symmetric k-NN graph to rank up to maxRankedGenes (default 500) genes
  const spatialGenes = [];
  const geneLimit = Math.min(genes.length, maxRankedGenes);
  if (genes.length > maxRankedGenes) {
    warnings.push(`Ranked Moran's I for the first ${maxRankedGenes.toLocaleString()} of ${genes.length.toLocaleString()} genes.`);
  }
  const indicesToScore = new Set();
  for (let g = 0; g < geneLimit; g++) indicesToScore.add(g);
  indicesToScore.add(selectedIdx);

  const valsBuf = new Float64Array(nSpots);
  for (const g of indicesToScore) {
    let mean = 0;
    let posCount = 0;
    for (let i = 0; i < nSpots; i++) {
      const v = spotGeneValues[i][g] || 0;
      valsBuf[i] = v;
      mean += v;
      if (v > 0) posCount += 1;
    }
    mean /= nSpots;
    const mi = g === selectedIdx ? moran : computeMoransI(xs, ys, valsBuf, { k: kNeighbors, graph });
    spatialGenes.push({
      gene: genes[g],
      meanExpr: mean,
      pctPositive: (posCount / nSpots) * 100,
      moransI: mi.moransI,
      zScore: mi.zScore,
    });
  }
  spatialGenes.sort((a, b) => b.moransI - a.moransI);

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
