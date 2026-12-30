/** Multiple sequence alignment preview. */
import { streamLines } from '../io.js';
import { escapeHtml, renderDataTable } from '../report.js';
import {
  PREVIEW_CHUNK_BYTES,
  PREVIEW_MAX_DECOMPRESSED_BYTES,
  isLimitError,
  isAbortError,
  formatBytes,
  truncateText,
  clampHint,
  makePreviewResult,
  hasBinaryBytes,
} from './shared.js';

/**
 * Pure HTML summary builder for `previewMsaFile` / `analyzeMsaFile` output.
 */
export function renderMsaPreviewResult(
  msaResult,
  file = null,
  { actionLabel = 'Run', missingNote = '', extraCards = [] } = {},
) {
  const formatLabel = msaResult.format === 'clustal' ? 'Clustal MSA' : 'Aligned FASTA';
  const alphabetLabel = String(msaResult.alphabet || 'auto').toUpperCase();
  const meanConsPct = ((msaResult.meanConservation ?? 0) * 100).toFixed(1);
  const invariantSites = msaResult.invariantSites ?? 0;

  const baseCards = [
    { label: 'File', value: file?.name || 'alignment.afa' },
    { label: 'Format', value: `${formatLabel} (${alphabetLabel})` },
    { label: 'Sequences', value: msaResult.sequenceCount.toLocaleString() },
    { label: 'Columns', value: msaResult.columnCount.toLocaleString() },
    { label: 'Mean conservation', value: `${meanConsPct}%` },
    { label: 'Invariant sites', value: invariantSites.toLocaleString() },
  ];

  const sections = [];
  if (Array.isArray(msaResult.warnings) && msaResult.warnings.length) {
    for (const w of msaResult.warnings.slice(0, 2)) {
      sections.push(`<p class="nd-hint">${escapeHtml(clampHint(`Notice: ${w}`))}</p>`);
    }
  }
  const shown = (msaResult.sequences || []).slice(0, 12);
  if (shown.length) {
    sections.push(
      `<h3>Alignment Preview (first ${shown.length} of ${msaResult.sequenceCount})</h3>`
      + renderDataTable(
        ['Sequence ID', 'Columns', 'Alignment preview'],
        shown.map((s) => [truncateText(s.id, 28), String(s.seq.length), truncateText(s.seq, 48)]),
        { numericColumns: new Set([1]) },
      ),
    );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${file?.name || 'alignment'} · ${msaResult.sequenceCount} seqs × ${msaResult.columnCount} cols (${alphabetLabel})`,
    secondaryText: `Mean conservation ${meanConsPct}% · ${invariantSites} invariant${file ? ` · ${formatBytes(file.size)}` : ''}`,
    format: formatLabel,
    summary: {
      sequenceCount: msaResult.sequenceCount,
      columnCount: msaResult.columnCount,
      alphabet: msaResult.alphabet,
      format: formatLabel,
      identityComputed: msaResult.identityComputed ?? true,
    },
  });
}

export async function previewMsa(file, { actionLabel, missingNote, extraCards, signal }) {
  const lines = [];
  try {
    for await (const raw of streamLines(file, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      signal,
    })) {
      if (hasBinaryBytes(raw)) return null;
      if (raw.trim()) lines.push(raw);
      if (lines.length >= 60) break;
    }
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (!isLimitError(error)) throw error;
  }
  if (!lines.length) return null;

  const isClustal = /^CLUSTAL\b|^MUSCLE\b/i.test(lines[0].trim());
  const isFasta = lines[0].trim().startsWith('>');
  if (!isClustal && !isFasta) return null;

  const seqs = [];
  if (isFasta) {
    let cur = null;
    for (const raw of lines) {
      const t = raw.trim();
      if (t.startsWith('>')) {
        if (cur) seqs.push(cur);
        if (seqs.length >= 12) {
          cur = null;
          break;
        }
        cur = { id: t.slice(1).trim().split(/\s+/)[0] || `seq_${seqs.length + 1}`, seq: '' };
      } else if (cur) {
        cur.seq += t.replace(/\s+/g, '').toUpperCase();
      }
    }
    if (cur && seqs.length < 12) seqs.push(cur);
  } else {
    const map = new Map();
    for (let i = 1; i < lines.length; i++) {
      const raw = lines[i];
      if (/^\s/.test(raw) && /^[\s*:.]+$/.test(raw)) continue;
      const m = raw.match(/^(\S+)\s+([A-Za-z.\-*]+)(?:\s+\d+)?\s*$/);
      if (!m) continue;
      if (!map.has(m[1])) {
        if (map.size >= 12) continue;
        map.set(m[1], '');
      }
      map.set(m[1], map.get(m[1]) + m[2].toUpperCase());
    }
    for (const [id, seq] of map.entries()) seqs.push({ id, seq });
  }

  if (!seqs.length) return null;
  const format = isClustal ? 'Clustal MSA' : 'Aligned FASTA';
  const baseCards = [
    { label: 'File', value: file.name || 'alignment.afa' },
    { label: 'Format', value: format },
    { label: 'Sampled seqs', value: String(seqs.length) },
    { label: 'Sampled cols', value: String(seqs[0].seq.length) },
    { label: 'Size', value: formatBytes(file.size) },
  ];
  const bodyHtml = `<h3>Alignment Head (first ${seqs.length} sequences)</h3>`
    + renderDataTable(
      ['Sequence ID', 'Sampled len', 'Alignment preview'],
      seqs.map((s) => [truncateText(s.id, 28), String(s.seq.length), truncateText(s.seq, 48)]),
      { numericColumns: new Set([1]) },
    );

  return makePreviewResult({
    baseCards,
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${file.name} · ${format} · ${seqs.length} sequences sampled`,
    secondaryText: formatBytes(file.size),
    format,
    summary: { sampledSequences: seqs.length, format },
  });
}
