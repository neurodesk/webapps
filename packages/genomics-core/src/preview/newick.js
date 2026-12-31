/** Newick tree and tip metadata preview. */
import { readBoundedText } from '../io.js';
import { escapeHtml, renderDataTable } from '../report.js';
import {
  MAX_VIEWER_PREVIEW_BYTES,
  isLimitError,
  isAbortError,
  formatBytes,
  truncateText,
  makePreviewResult,
  hasBinaryBytes,
  detectNumericColumns,
} from './shared.js';
import { previewDelimitedFile } from './delimited.js';

/**
 * Pure HTML summary builder for either `parseNewick` or `analyzeTree` output plus optional tip metadata.
 */
export function renderNewickPreviewResult(
  parsedOrResult,
  treeFile = null,
  metaPreview = null,
  metaFile = null,
  { actionLabel = 'Run', missingNote = '', extraCards = [] } = {},
) {
  const totalBytes = (Number(treeFile?.size) || 0) + (Number(metaFile?.size) || 0);
  const tipNames = Array.isArray(parsedOrResult?.tips)
    ? parsedOrResult.tips.map((t) => (typeof t === 'string' ? t : String(t?.name ?? '')))
    : [];
  const tipCount = parsedOrResult?.tipCount ?? tipNames.length;
  const nodeCount = parsedOrResult?.nodeCount ?? 0;
  const hasBranchLengths = Boolean(parsedOrResult?.hasBranchLengths);

  const baseCards = [
    { label: 'Tree file', value: treeFile ? treeFile.name : 'Not attached' },
    { label: 'Tips (taxa)', value: parsedOrResult ? tipCount.toLocaleString() : '—' },
    { label: 'Total nodes', value: parsedOrResult ? nodeCount.toLocaleString() : '—' },
    { label: 'Branch lengths', value: parsedOrResult ? (hasBranchLengths ? 'Present' : 'Cladogram') : '—' },
    { label: 'Metadata', value: metaFile ? metaFile.name : (parsedOrResult?.metadata ? `${parsedOrResult.metadata.matchedCount}/${tipCount} matched` : 'Optional') },
    { label: 'Size', value: formatBytes(totalBytes) },
  ];

  const sections = [];
  if (parsedOrResult) {
    const shownTips = tipNames.slice(0, 12);
    sections.push(
      `<h3>Sample Taxa (${shownTips.length} of ${tipCount})</h3>`
      + renderDataTable(['#', 'Taxon'], shownTips.map((name, i) => [String(i + 1), name || '(unnamed)']), { numericColumns: new Set([0]) }),
    );
  }
  if (metaPreview) {
    sections.push(
      `<h3>Tip Metadata Preview (${escapeHtml(metaFile?.name || 'metadata')})</h3>`
      + renderDataTable(metaPreview.displayHeaders, metaPreview.rows, { numericColumns: metaPreview.numericColumns }),
    );
  } else if (parsedOrResult?.metadata?.columns?.length && Array.isArray(parsedOrResult?.tips)) {
    const metaCols = parsedOrResult.metadata.columns.slice(0, 7);
    const matchedTips = parsedOrResult.tips.filter(
      (t) => t && typeof t === 'object' && t.attributes && Object.keys(t.attributes).length > 0,
    );
    const shownMetaTips = (matchedTips.length ? matchedTips : parsedOrResult.tips).slice(0, 10);
    if (shownMetaTips.length && metaCols.length) {
      const headers = ['Taxon', ...metaCols];
      const rows = shownMetaTips.map((t) => [
        truncateText(typeof t === 'string' ? t : String(t?.name ?? ''), 32),
        ...metaCols.map((col) => truncateText(String(t?.attributes?.[col] ?? '—'), 36)),
      ]);
      const numericColumns = detectNumericColumns(rows, headers.length);
      sections.push(
        `<h3>Tip Metadata Preview (${escapeHtml(metaFile?.name || 'metadata')})</h3>`
        + renderDataTable(headers, rows, { numericColumns }),
      );
    }
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: parsedOrResult
      ? `${treeFile?.name || 'tree.nwk'} · ${tipCount} taxa`
      : `${metaFile?.name || 'metadata'} · metadata staged`,
    secondaryText: parsedOrResult
      ? `${hasBranchLengths ? 'Branch lengths present' : 'Cladogram'}${metaFile ? ` · Meta: ${metaFile.name}` : ''}`
      : formatBytes(totalBytes),
    format: 'Newick',
    summary: {
      tipCount: parsedOrResult ? tipCount : 0,
      nodeCount: parsedOrResult ? nodeCount : 0,
      hasBranchLengths,
      hasMetadata: Boolean(metaFile || parsedOrResult?.metadata),
    },
  });
}

/**
 * Pure HTML summary builder for a Newick tree that exceeds interactive preview size or node caps.
 */
export function renderOversizedTreePreviewResult(
  treeFile = null,
  metaFile = null,
  { reason = '', metaPreview = null, actionLabel = 'Run', missingNote = '', extraCards = [] } = {},
) {
  const totalBytes = (Number(treeFile?.size) || 0) + (Number(metaFile?.size) || 0);
  const statusLabel = reason || 'Large tree (render on Run)';
  const baseCards = [
    { label: 'Tree file', value: treeFile ? treeFile.name : 'Not attached' },
    { label: 'Preview', value: statusLabel },
    { label: 'Metadata', value: metaFile ? metaFile.name : 'Optional' },
    { label: 'Size', value: formatBytes(totalBytes) },
  ];
  const sections = [];
  if (metaPreview) {
    sections.push(
      `<h3>Tip Metadata Preview (${escapeHtml(metaFile?.name || 'metadata')})</h3>`
      + renderDataTable(metaPreview.displayHeaders, metaPreview.rows, { numericColumns: metaPreview.numericColumns }),
    );
  }
  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${treeFile?.name || 'tree.nwk'} · ${statusLabel}`,
    secondaryText: [metaFile ? `Meta: ${metaFile.name}` : null, formatBytes(totalBytes)].filter(Boolean).join(' · '),
    format: 'Newick',
    summary: {
      tipCount: 0,
      nodeCount: 0,
      oversized: true,
      reason: statusLabel,
      hasMetadata: Boolean(metaFile),
    },
  });
}

export async function previewNewick(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
  const treeFile = primaryFiles[0] ?? null;
  const metaFile = secondaryFiles[0] ?? null;
  const maxNodes = Number.isFinite(parsers.maxNodes) ? parsers.maxNodes : 5000;

  let parsed = null;
  let treeLimitReason = '';
  if (treeFile && typeof parsers.parseNewick === 'function') {
    if ((Number(treeFile.size) || 0) > MAX_VIEWER_PREVIEW_BYTES) {
      treeLimitReason = `Large tree (> ${formatBytes(MAX_VIEWER_PREVIEW_BYTES)}) — inspect on Run`;
    } else {
      try {
        const text = await readBoundedText(treeFile, { maxDecompressedBytes: MAX_VIEWER_PREVIEW_BYTES, signal });
        if (!hasBinaryBytes(text)) {
          parsed = parsers.parseNewick(text, { maxNodes });
        }
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        const isNodeLimit = /exceeds .* nodes/i.test(String(error?.message || ''));
        if (isNodeLimit) {
          treeLimitReason = `Large tree (> ${maxNodes.toLocaleString()} nodes) — inspect on Run`;
        } else if (isLimitError(error)) {
          treeLimitReason = `Large tree (> ${formatBytes(MAX_VIEWER_PREVIEW_BYTES)}) — inspect on Run`;
        } else {
          throw error;
        }
      }
    }
  }
  const metaPreview = metaFile ? await previewDelimitedFile(metaFile, { maxRows: 10, maxCols: 8, signal }) : null;
  if (!parsed && treeLimitReason) {
    return renderOversizedTreePreviewResult(treeFile, metaFile, {
      reason: treeLimitReason,
      metaPreview,
      actionLabel,
      missingNote,
      extraCards,
    });
  }
  if (!parsed && !metaPreview) return null;

  return renderNewickPreviewResult(parsed, treeFile, metaPreview, metaFile, {
    actionLabel,
    missingNote,
    extraCards,
  });
}
