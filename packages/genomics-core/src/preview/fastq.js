/** FASTQ read head preview. */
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

export async function previewFastq(file, { actionLabel, missingNote, extraCards, signal }) {
  const records = [];
  let hasMore = false;
  let hitBudget = false;
  let lineIdx = 0;
  let buf = [];

  try {
    for await (const line of streamLines(file, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      onTruncated: () => { hitBudget = true; },
      signal,
    })) {
      if (hasBinaryBytes(line)) return null;
      if (lineIdx === 0 && !line.trim()) continue;
      lineIdx += 1;
      buf.push(line);
      if (buf.length === 4) {
        const [h, seq, plus, qual] = buf;
        buf = [];
        if (!h.startsWith('@') || !plus.startsWith('+') || !seq.length || seq.length !== qual.length) {
          if (records.length === 0) return null;
          break;
        }
        if (records.length >= 12) {
          hasMore = true;
          break;
        }
        records.push({
          id: h.slice(1).trim().split(/\s+/)[0] || `read_${records.length + 1}`,
          seq,
          qual,
        });
      }
    }
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (isLimitError(error)) {
      hitBudget = true;
    } else {
      throw error;
    }
  }

  if (hitBudget && records.length > 0) hasMore = true;
  if (!records.length) return null;

  let minLen = Infinity;
  let maxLen = 0;
  let totalBases = 0;
  let totalGc = 0;
  let minAscii = Infinity;
  let maxAscii = 0;

  const rows = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const len = rec.seq.length;
    if (len < minLen) minLen = len;
    if (len > maxLen) maxLen = len;
    totalBases += len;
    let gc = 0;
    for (let k = 0; k < len; k++) {
      const c = rec.seq.charCodeAt(k);
      if (c === 67 || c === 71 || c === 99 || c === 103) gc += 1;
      const q = rec.qual.charCodeAt(k);
      if (q < minAscii) minAscii = q;
      if (q > maxAscii) maxAscii = q;
    }
    totalGc += gc;
    if (i < 10) {
      rows.push([
        truncateText(rec.id, 32),
        len.toLocaleString(),
        ((gc / len) * 100).toFixed(1),
        truncateText(rec.seq, 48),
      ]);
    }
  }

  const meanGc = totalBases > 0 ? (totalGc / totalBases) * 100 : 0;
  const phredHint = minAscii < 59
    ? 'Phred+33'
    : (minAscii >= 64 && maxAscii > 80 ? 'Phred+64' : 'Phred+33 (likely)');
  const lenRange = minLen === maxLen ? `${minLen} bp` : `${minLen}–${maxLen} bp`;
  const gzTag = isGzipName(file.name) ? ' (.gz)' : '';

  const baseCards = [
    { label: 'File', value: file.name || 'reads.fastq' },
    { label: 'Format', value: `FASTQ${gzTag} · ${phredHint}` },
    { label: 'Size', value: formatBytes(file.size) },
    { label: 'Sampled reads', value: `${records.length}${hasMore ? '+' : ''}` },
    { label: 'Length range', value: lenRange },
    { label: 'Sampled GC', value: `${meanGc.toFixed(1)}%` },
  ];
  const bodyHtml = `<h3>Sampled Reads (first ${rows.length})</h3>`
    + renderDataTable(['Read ID', 'Length (bp)', 'GC %', 'Sequence preview'], rows, { numericColumns: new Set([1, 2]) });

  return makePreviewResult({
    baseCards,
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${file.name} · ${records.length}${hasMore ? '+' : ''} sampled reads · ${lenRange}`,
    secondaryText: `GC ${meanGc.toFixed(1)}% · ${phredHint} · ${formatBytes(file.size)}`,
    format: 'FASTQ',
    summary: {
      sampledReads: records.length,
      minLength: minLen,
      maxLength: maxLen,
      meanGcPercent: Number(meanGc.toFixed(2)),
      phredHint,
    },
  });
}
