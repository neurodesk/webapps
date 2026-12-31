/** PAF alignment block preview. */
import { streamLines } from '../io.js';
import { renderDataTable } from '../report.js';
import {
  PREVIEW_CHUNK_BYTES,
  PREVIEW_MAX_DECOMPRESSED_BYTES,
  isLimitError,
  isAbortError,
  formatBytes,
  truncateText,
  makePreviewResult,
  hasBinaryBytes,
  isGzipName,
} from './shared.js';

export async function previewPaf(file, { actionLabel, missingNote, extraCards, signal }) {
  const blocks = [];
  const queryContigs = new Set();
  const targetContigs = new Set();
  let hasMore = false;
  let hitBudget = false;

  try {
    for await (const raw of streamLines(file, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      onTruncated: () => { hitBudget = true; },
      signal,
    })) {
      if (hasBinaryBytes(raw)) return null;
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const cols = line.split('\t');
      if (cols.length < 12) continue;
      const qStart = Number.parseInt(cols[2], 10);
      const qEnd = Number.parseInt(cols[3], 10);
      const strand = cols[4];
      const tStart = Number.parseInt(cols[7], 10);
      const tEnd = Number.parseInt(cols[8], 10);
      const nMatch = Number.parseInt(cols[9], 10);
      const blockLen = Number.parseInt(cols[10], 10);
      const mapq = Number.parseInt(cols[11], 10);
      if (
        (strand !== '+' && strand !== '-')
        || !Number.isInteger(qStart) || !Number.isInteger(qEnd)
        || !Number.isInteger(tStart) || !Number.isInteger(tEnd)
        || !Number.isInteger(nMatch) || !Number.isInteger(blockLen) || blockLen <= 0
        || !Number.isInteger(mapq) || mapq < 0 || mapq > 255
      ) {
        continue;
      }
      if (blocks.length >= 12) {
        hasMore = true;
        break;
      }
      queryContigs.add(cols[0]);
      targetContigs.add(cols[5]);
      blocks.push([
        truncateText(cols[0], 24),
        `${qStart.toLocaleString()}–${qEnd.toLocaleString()}`,
        strand,
        truncateText(cols[5], 24),
        `${tStart.toLocaleString()}–${tEnd.toLocaleString()}`,
        `${nMatch.toLocaleString()} / ${blockLen.toLocaleString()}`,
        mapq === 255 ? 'Unavailable' : String(mapq),
      ]);
    }
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (isLimitError(error)) {
      hitBudget = true;
    } else {
      throw error;
    }
  }

  if (hitBudget && blocks.length > 0) hasMore = true;
  if (!blocks.length) return null;
  const gzTag = isGzipName(file.name) ? ' (.gz)' : '';
  const baseCards = [
    { label: 'File', value: file.name || 'alignments.paf' },
    { label: 'Format', value: `PAF${gzTag}` },
    { label: 'Size', value: formatBytes(file.size) },
    { label: 'Sampled blocks', value: `${blocks.length}${hasMore ? '+' : ''}` },
    { label: 'Query contigs', value: String(queryContigs.size) },
    { label: 'Target contigs', value: String(targetContigs.size) },
  ];
  const bodyHtml = `<h3>Preview Alignment Blocks (first ${blocks.length})</h3>`
    + renderDataTable(
      ['Query', 'Q range', 'Strand', 'Target', 'T range', 'Matches / Block', 'MAPQ'],
      blocks,
      { numericColumns: new Set([5, 6]) },
    );

  return makePreviewResult({
    baseCards,
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${file.name} · ${blocks.length}${hasMore ? '+' : ''} alignment blocks previewed`,
    secondaryText: `${targetContigs.size} target × ${queryContigs.size} query contigs seen · ${formatBytes(file.size)}`,
    format: 'PAF',
    summary: {
      sampledBlocks: blocks.length,
      queryContigs: queryContigs.size,
      targetContigs: targetContigs.size,
    },
  });
}
