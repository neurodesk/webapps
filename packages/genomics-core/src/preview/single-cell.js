/** Single-cell bundle preview. */
import { streamLines } from '../io.js';
import { escapeHtml, renderDataTable } from '../report.js';
import {
  PREVIEW_CHUNK_BYTES,
  PREVIEW_MAX_DECOMPRESSED_BYTES,
  isLimitError,
  isAbortError,
  formatBytes,
  truncateText,
  makePreviewResult,
  hasBinaryBytes,
} from './shared.js';
import { previewDelimitedFile } from './delimited.js';

function classifySingleCellRole(name = '') {
  const lower = String(name).toLowerCase();
  if (/\.mtx(?:\.gz)?$/.test(lower)) return 'matrix';
  if (/barcode/.test(lower)) return 'barcodes';
  if (/feature|gene/.test(lower)) return 'features';
  if (/cluster|meta|annot/.test(lower)) return 'clusters';
  if (/embed|umap|tsne|pca/.test(lower)) return 'embedding';
  if (/\.h5ad?$|\.hdf5$/.test(lower)) return 'hdf5';
  if (/\.(?:tsv|csv|txt)(?:\.gz)?$/.test(lower)) return 'table';
  return 'other';
}

const SC_ROLE_LABELS = {
  matrix: 'MatrixMarket counts',
  barcodes: 'Barcodes',
  features: 'Features / genes',
  clusters: 'Clusters / metadata',
  embedding: 'Embedding',
  table: 'Table (TSV/CSV)',
  hdf5: 'HDF5 (unsupported)',
  other: 'Auxiliary file',
};

async function readMatrixMarketHeader(file, { signal } = {}) {
  let sawBanner = false;
  let fieldType = 'real';
  try {
    for await (const line of streamLines(file, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      signal,
    })) {
      if (hasBinaryBytes(line)) return null;
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith('%%MatrixMarket')) {
        sawBanner = true;
        const parts = t.toLowerCase().split(/\s+/);
        fieldType = parts[3] || 'real';
        continue;
      }
      if (t.startsWith('%')) continue;
      if (!sawBanner) return null;
      const dims = t.split(/\s+/);
      if (dims.length < 3 || !/^\d+$/.test(dims[0]) || !/^\d+$/.test(dims[1]) || !/^\d+$/.test(dims[2])) return null;
      return {
        nGenes: Number(dims[0]),
        nCells: Number(dims[1]),
        nnz: Number(dims[2]),
        fieldType,
      };
    }
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (isLimitError(error)) return null;
    throw error;
  }
  return null;
}

async function readHeadList(file, { maxItems = 10, signal } = {}) {
  const items = [];
  try {
    for await (const line of streamLines(file, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      signal,
    })) {
      if (hasBinaryBytes(line)) return [];
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      items.push(t.split('\t').map((c) => c.trim()));
      if (items.length >= maxItems) break;
    }
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (!isLimitError(error)) throw error;
  }
  return items;
}

export async function previewSingleCell(allFiles, { actionLabel, missingNote, extraCards, signal }) {
  if (!allFiles.length) return null;
  const totalBytes = allFiles.reduce((s, f) => s + (Number(f.size) || 0), 0);
  const classified = allFiles.map((file) => ({
    file,
    role: classifySingleCellRole(file.name),
  }));

  const mtxEntry = classified.find((e) => e.role === 'matrix');
  const featuresEntry = classified.find((e) => e.role === 'features');
  const barcodesEntry = classified.find((e) => e.role === 'barcodes');
  const tableEntry = classified.find((e) => e.role === 'embedding' || e.role === 'clusters' || e.role === 'table')
    || (!mtxEntry && allFiles.length === 1 && /\.(?:tsv|csv|txt)(?:\.gz)?$/i.test(allFiles[0].name || '') ? classified[0] : null);

  const mtxDims = mtxEntry ? await readMatrixMarketHeader(mtxEntry.file, { signal }).catch(() => null) : null;
  const tablePreview = !mtxDims && tableEntry
    ? await previewDelimitedFile(tableEntry.file, { maxRows: 10, maxCols: 10, signal }).catch(() => null)
    : null;
  const useTableInsteadOfFeatures = Boolean(tablePreview && featuresEntry && featuresEntry === tableEntry);
  const sampleFeatures = featuresEntry && !useTableInsteadOfFeatures
    ? await readHeadList(featuresEntry.file, { maxItems: 10, signal }).catch(() => [])
    : [];
  const sampleBarcodes = barcodesEntry && (!tablePreview || barcodesEntry !== tableEntry)
    ? await readHeadList(barcodesEntry.file, { maxItems: 10, signal }).catch(() => [])
    : [];

  let dimCard = { label: 'Genes × Cells', value: '—' };
  let sampledCells = null;
  let geneColumns = null;
  let geneColsDisplay = null;
  if (mtxDims) {
    dimCard = { label: 'Genes × Cells', value: `${mtxDims.nGenes.toLocaleString()} × ${mtxDims.nCells.toLocaleString()}` };
  } else if (tablePreview) {
    const headers = tablePreview.headers;
    const idIdx = Math.max(0, headers.findIndex((h) => /^(?:barcode|cell|cell_id|id|name)$/i.test(h)));
    const xIdx = headers.findIndex((h) => /^(?:umap_?1|umap_x|tsne_?1|pc_?1|x)$/i.test(h));
    const yIdx = headers.findIndex((h) => /^(?:umap_?2|umap_y|tsne_?2|pc_?2|y)$/i.test(h));
    const clIdx = headers.findIndex((h) => /^(?:cluster|cell_?type|annotation|group|leiden|louvain|label)$/i.test(h));
    if (xIdx >= 0 && yIdx >= 0) {
      const reserved = new Set([idIdx, xIdx, yIdx, clIdx].filter((i) => i >= 0));
      geneColumns = Math.max(0, headers.length - reserved.size);
      sampledCells = tablePreview.rows.length;
      geneColsDisplay = tablePreview.totalColsTruncated
        ? `≥ ${geneColumns.toLocaleString()}`
        : geneColumns.toLocaleString();
      dimCard = {
        label: 'Genes × Sampled cells',
        value: `${geneColsDisplay} × ${sampledCells}${tablePreview.hasMore ? '+' : ''}`,
      };
    } else {
      const totalColsDisplay = tablePreview.totalColsTruncated
        ? `≥ ${tablePreview.totalCols.toLocaleString()}`
        : String(tablePreview.totalCols);
      dimCard = {
        label: 'Sampled rows × cols',
        value: `${tablePreview.rows.length}${tablePreview.hasMore ? '+' : ''} × ${totalColsDisplay}`,
      };
    }
  }

  const baseCards = [
    { label: 'Files staged', value: String(allFiles.length) },
    dimCard,
    { label: 'Non-zero entries', value: mtxDims ? mtxDims.nnz.toLocaleString() : '—' },
    { label: 'Total size', value: formatBytes(totalBytes) },
  ];

  const bundleTable = renderDataTable(
    ['File', 'Role', 'Size'],
    classified.map((e) => {
      const effectiveRole = (e === tableEntry && geneColumns !== null && e.role !== 'embedding')
        ? 'table'
        : e.role;
      return [e.file.name, SC_ROLE_LABELS[effectiveRole] || 'File', formatBytes(e.file.size)];
    }),
    { numericColumns: new Set([2]) },
  );

  const sections = [`<h3>Single-Cell Bundle Files</h3>${bundleTable}`];
  if (sampleFeatures.length || sampleBarcodes.length) {
    const rowCount = Math.max(sampleFeatures.length, sampleBarcodes.length);
    const pairRows = [];
    for (let i = 0; i < rowCount; i++) {
      const f = sampleFeatures[i];
      const b = sampleBarcodes[i];
      pairRows.push([
        String(i + 1),
        f ? truncateText(f[1] || f[0], 32) : '—',
        b ? truncateText(b[0], 32) : '—',
      ]);
    }
    sections.push(
      `<h3>Sample Features &amp; Barcodes (first ${rowCount})</h3>`
      + renderDataTable(['#', 'Feature / gene', 'Cell barcode'], pairRows, { numericColumns: new Set([0]) }),
    );
  } else if (tablePreview) {
    sections.push(
      `<h3>Table Preview (${escapeHtml(tableEntry.file.name)})</h3>`
      + renderDataTable(tablePreview.displayHeaders, tablePreview.rows, { numericColumns: tablePreview.numericColumns }),
    );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: mtxDims
      ? `${mtxDims.nGenes.toLocaleString()} genes × ${mtxDims.nCells.toLocaleString()} cells staged`
      : geneColumns !== null
        ? `${geneColsDisplay} genes × ${sampledCells}${tablePreview?.hasMore ? '+' : ''} sampled cells`
        : `${allFiles.length} single-cell file(s) staged`,
    secondaryText: mtxDims
      ? `${mtxDims.nnz.toLocaleString()} non-zero entries · ${formatBytes(totalBytes)}`
      : formatBytes(totalBytes),
    format: mtxDims ? '10x MatrixMarket' : 'Single-cell',
    summary: {
      fileCount: allFiles.length,
      nGenes: mtxDims?.nGenes ?? null,
      nCells: mtxDims?.nCells ?? null,
      nnz: mtxDims?.nnz ?? null,
      sampledCells,
      geneColumns,
      totalColsTruncated: Boolean(tablePreview?.totalColsTruncated),
      totalBytes,
    },
  });
}
