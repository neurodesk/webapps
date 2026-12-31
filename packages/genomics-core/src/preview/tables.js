/** Table, counts/design and spatial matrix previews. */
import { renderDataTable } from '../report.js';
import { formatBytes, makePreviewResult, isGzipName } from './shared.js';
import { previewDelimitedFile } from './delimited.js';

export async function previewTable(file, { actionLabel, missingNote, extraCards, skipHashComments = true, signal }) {
  const parsed = await previewDelimitedFile(file, { maxRows: 12, maxCols: 12, skipHashComments, signal });
  if (!parsed) return null;
  const gzTag = isGzipName(file.name) ? ' (.gz)' : '';
  const colNote = parsed.hiddenCols > 0 ? ` (+${parsed.hiddenCols} more)` : '';
  const totalColsLabel = parsed.totalColsTruncated
    ? `≥ ${parsed.totalCols.toLocaleString()}`
    : String(parsed.totalCols);
  const baseCards = [
    { label: 'File', value: file.name || 'table.tsv' },
    { label: 'Format', value: `${parsed.formatLabel}${gzTag}` },
    { label: 'Columns', value: `${totalColsLabel}${colNote}` },
    { label: 'Preview rows', value: `${parsed.rows.length}${parsed.hasMore ? '+' : ''}` },
    { label: 'Size', value: formatBytes(file.size) },
  ];
  const bodyHtml = `<h3>Table Preview (first ${parsed.rows.length} rows${colNote})</h3>`
    + renderDataTable(parsed.displayHeaders, parsed.rows, { numericColumns: parsed.numericColumns });

  return makePreviewResult({
    baseCards,
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${file.name} · ${totalColsLabel} columns · ${parsed.rows.length}${parsed.hasMore ? '+' : ''} rows previewed`,
    secondaryText: `${parsed.formatLabel}${gzTag} · ${formatBytes(file.size)}`,
    format: parsed.formatLabel,
    summary: {
      columns: parsed.totalCols,
      totalColsTruncated: parsed.totalColsTruncated,
      previewRows: parsed.rows.length,
      delimiter: parsed.delimiter,
      hiddenCols: parsed.hiddenCols,
    },
  });
}

export async function previewCountsDesign(
  primaryFiles,
  secondaryFiles,
  { actionLabel, missingNote, extraCards, skipHashComments = true, signal },
) {
  const countsFile = primaryFiles[0] ?? null;
  const designFile = secondaryFiles[0] ?? null;
  const totalBytes = [...primaryFiles, ...secondaryFiles].reduce((s, f) => s + (Number(f.size) || 0), 0);
  const counts = countsFile
    ? await previewDelimitedFile(countsFile, { maxRows: 10, maxCols: 8, skipHashComments, signal })
    : null;
  const design = designFile
    ? await previewDelimitedFile(designFile, { maxRows: 12, maxCols: 10, skipHashComments, signal })
    : null;
  if (!counts && !design) return null;

  const colValue = counts
    ? `${counts.totalCols} (${Math.max(0, counts.totalCols - 1)} samples)`
    : `${design.totalCols}`;
  const baseCards = [
    { label: 'Counts file', value: countsFile ? countsFile.name : 'Not attached' },
    { label: 'Design / metadata', value: designFile ? designFile.name : 'Optional / not attached' },
    { label: 'Columns', value: colValue },
    { label: 'Size', value: formatBytes(totalBytes) },
  ];

  const sections = [];
  if (counts) {
    const extraNote = counts.hiddenCols > 0 ? ` (+${counts.hiddenCols} more cols)` : '';
    sections.push(
      `<h3>Counts Matrix Preview (first ${counts.rows.length} rows × ${counts.displayHeaders.length} of ${counts.totalCols} cols${extraNote})</h3>`
      + renderDataTable(counts.displayHeaders, counts.rows, { numericColumns: counts.numericColumns }),
    );
  }
  if (design) {
    const extraNote = design.hiddenCols > 0 ? ` (+${design.hiddenCols} more cols)` : '';
    sections.push(
      `<h3>Design / Metadata Preview (first ${design.rows.length} rows${extraNote})</h3>`
      + renderDataTable(design.displayHeaders, design.rows, { numericColumns: design.numericColumns }),
    );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: countsFile
      ? `${countsFile.name} · ${counts ? `${counts.totalCols} cols` : formatBytes(countsFile.size)}`
      : `${designFile.name} · design staged`,
    secondaryText: designFile
      ? `Design: ${designFile.name} · ${formatBytes(totalBytes)}`
      : formatBytes(totalBytes),
    format: 'Matrix',
    summary: {
      countsCols: counts?.totalCols ?? 0,
      designRows: design?.rows.length ?? 0,
      hasCounts: Boolean(countsFile),
      hasDesign: Boolean(designFile),
    },
  });
}

export async function previewSpatial(
  primaryFiles,
  secondaryFiles,
  { actionLabel, missingNote, extraCards, skipHashComments = true, signal },
) {
  const coordFile = primaryFiles[0] ?? null;
  const exprFile = secondaryFiles[0] ?? null;
  const totalBytes = [...primaryFiles, ...secondaryFiles].reduce((s, f) => s + (Number(f.size) || 0), 0);
  const coords = coordFile
    ? await previewDelimitedFile(coordFile, { maxRows: 10, maxCols: 10, skipHashComments, signal })
    : null;
  const expr = exprFile
    ? await previewDelimitedFile(exprFile, { maxRows: 8, maxCols: 8, skipHashComments, signal })
    : null;
  if (!coords && !expr) return null;

  const baseCards = [
    { label: 'Coordinates', value: coordFile ? coordFile.name : 'Not attached' },
    { label: 'Expression', value: exprFile ? exprFile.name : 'Optional' },
    { label: 'Total size', value: formatBytes(totalBytes) },
  ];
  const sections = [];
  if (coords) {
    const extraNote = coords.hiddenCols > 0 ? ` (+${coords.hiddenCols} more cols)` : '';
    sections.push(
      `<h3>Spot Coordinates Preview (first ${coords.rows.length} rows${extraNote})</h3>`
      + renderDataTable(coords.displayHeaders, coords.rows, { numericColumns: coords.numericColumns }),
    );
  }
  if (expr) {
    const extraNote = expr.hiddenCols > 0 ? ` (+${expr.hiddenCols} more cols)` : '';
    sections.push(
      `<h3>Expression Matrix Preview (first ${expr.rows.length} rows × ${expr.displayHeaders.length} of ${expr.totalCols} cols${extraNote})</h3>`
      + renderDataTable(expr.displayHeaders, expr.rows, { numericColumns: expr.numericColumns }),
    );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: coordFile ? `${coordFile.name} · ${coords ? `${coords.totalCols} cols` : 'staged'}` : exprFile.name,
    secondaryText: exprFile ? `Expression: ${exprFile.name} · ${formatBytes(totalBytes)}` : formatBytes(totalBytes),
    format: 'Spatial',
    summary: {
      coordCols: coords?.totalCols ?? 0,
      exprCols: expr?.totalCols ?? 0,
      totalBytes,
    },
  });
}
