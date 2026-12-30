/** BED, GFF3, bedGraph and genome-size head preview. */
import { streamLines } from '../io.js';
import { renderDataTable } from '../report.js';
import {
  PREVIEW_CHUNK_BYTES,
  PREVIEW_MAX_DECOMPRESSED_BYTES,
  isLimitError,
  isAbortError,
  truncateText,
  makePreviewResult,
  hasBinaryBytes,
  detectFileFormatLabel,
  formatContigSummary,
} from './shared.js';

function detectTrackFormatLocal(name = '', sampleText = '') {
  const lower = String(name).toLowerCase().replace(/\.gz$/, '');
  if (lower.endsWith('.bedgraph') || lower.endsWith('.bg')) return 'bedgraph';
  if (lower.endsWith('.bed') || lower.endsWith('.narrowpeak') || lower.endsWith('.broadpeak')) return 'bed';
  if (lower.endsWith('.gff3') || lower.endsWith('.gff') || lower.endsWith('.gtf')) return 'gff';
  if (lower.endsWith('.fa') || lower.endsWith('.fasta') || lower.endsWith('.fna')) return 'fasta';

  const lines = String(sampleText).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 20)) {
    if (line.startsWith('>')) return 'fasta';
    if (line.startsWith('##gff-version')) return 'gff';
    if (/^track\b[^\n]*type=bedGraph/i.test(line)) return 'bedgraph';
    if (line.startsWith('#') || line.startsWith('track ') || line.startsWith('browser ')) continue;
    const cols = line.split('\t');
    if (cols.length >= 9 && /^\d+$/.test(cols[3]) && /^\d+$/.test(cols[4])) return 'gff';
    if (cols.length === 4 && /^\d+$/.test(cols[1]) && /^\d+$/.test(cols[2]) && Number.isFinite(Number(cols[3]))) {
      return 'bedgraph';
    }
    if (cols.length >= 3 && /^\d+$/.test(cols[1]) && /^\d+$/.test(cols[2])) return 'bed';
    break;
  }
  return 'bed';
}

export async function readIntervalHead(file, { maxRows = 10, allowEmptyOnBudget = false, signal } = {}) {
  const sampleLines = [];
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
      const t = raw.trim();
      if (!t || t.startsWith('#') || t.startsWith('track ') || t.startsWith('track\t') || t.startsWith('browser ')) {
        continue;
      }
      if (sampleLines.length >= maxRows) {
        hasMore = true;
        break;
      }
      sampleLines.push(t);
    }
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (isLimitError(error)) {
      hitBudget = true;
    } else {
      throw error;
    }
  }

  if (hitBudget) hasMore = true;
  if (!sampleLines.length) {
    if (allowEmptyOnBudget && hitBudget) {
      return {
        format: detectFileFormatLabel(file.name),
        headers: [],
        rows: [],
        oneBasedStarts: [],
        numericColumns: new Set(),
        contigs: new Set(),
        hasMore: true,
        hitBudget: true,
      };
    }
    return null;
  }

  const detected = detectTrackFormatLocal(file.name, sampleLines.join('\n'));
  const firstCols = sampleLines[0].includes('\t') ? sampleLines[0].split('\t') : sampleLines[0].split(/\s+/);
  const isGenomeSizes = firstCols.length === 2 && /^\d+$/.test(firstCols[1]);
  const contigs = new Set();

  if (isGenomeSizes) {
    const rows = [];
    for (const line of sampleLines) {
      const cols = line.split(/\s+/);
      if (cols.length >= 2 && /^\d+$/.test(cols[1])) {
        contigs.add(cols[0]);
        rows.push([cols[0], Number.parseInt(cols[1], 10).toLocaleString()]);
      }
    }
    if (!rows.length) return null;
    return {
      format: 'Genome sizes',
      headers: ['Contig', 'Length (bp)'],
      rows,
      oneBasedStarts: rows.map(() => 1),
      numericColumns: new Set([1]),
      contigs,
      hasMore,
      hitBudget,
    };
  }

  if (detected === 'gff') {
    const rows = [];
    const oneBasedStarts = [];
    for (const line of sampleLines) {
      const cols = line.split('\t');
      if (cols.length < 9) continue;
      const start = Number.parseInt(cols[3], 10);
      const end = Number.parseInt(cols[4], 10);
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
      contigs.add(cols[0]);
      oneBasedStarts.push(start);
      rows.push([cols[0], cols[2], start.toLocaleString(), end.toLocaleString(), cols[6] || '.', truncateText(cols[8], 40)]);
    }
    if (!rows.length) return null;
    return {
      format: 'GFF3',
      headers: ['Chrom', 'Type', 'Start', 'End', 'Strand', 'Attributes'],
      rows,
      oneBasedStarts,
      numericColumns: new Set([2, 3]),
      contigs,
      hasMore,
      hitBudget,
    };
  }

  if (detected === 'bedgraph') {
    const rows = [];
    const oneBasedStarts = [];
    for (const line of sampleLines) {
      const cols = line.split(/\s+/);
      if (cols.length < 4) continue;
      const start = Number.parseInt(cols[1], 10);
      const end = Number.parseInt(cols[2], 10);
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
      contigs.add(cols[0]);
      oneBasedStarts.push(start + 1);
      rows.push([cols[0], start.toLocaleString(), end.toLocaleString(), cols[3]]);
    }
    if (!rows.length) return null;
    return {
      format: 'bedGraph',
      headers: ['Chrom', 'Start', 'End', 'Value'],
      rows,
      oneBasedStarts,
      numericColumns: new Set([1, 2, 3]),
      contigs,
      hasMore,
      hitBudget,
    };
  }

  const rows = [];
  const oneBasedStarts = [];
  for (const line of sampleLines) {
    const cols = line.includes('\t') ? line.split('\t') : line.split(/\s+/);
    if (cols.length < 3) continue;
    const start = Number.parseInt(cols[1], 10);
    const end = Number.parseInt(cols[2], 10);
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
    contigs.add(cols[0]);
    oneBasedStarts.push(start + 1);
    rows.push([
      cols[0],
      start.toLocaleString(),
      end.toLocaleString(),
      truncateText(cols[3] && cols[3] !== '.' ? cols[3] : '—', 28),
      cols[4] ?? '—',
      cols[5] ?? '.',
    ]);
  }
  if (!rows.length) return null;
  return {
    format: 'BED',
    headers: ['Chrom', 'Start', 'End', 'Name', 'Score', 'Strand'],
    rows,
    oneBasedStarts,
    numericColumns: new Set([1, 2, 4]),
    contigs,
    hasMore,
    hitBudget,
  };
}

export async function previewIntervals(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, signal }) {
  const fileA = primaryFiles[0] ?? null;
  const fileB = secondaryFiles[0] ?? null;
  const trackA = fileA ? await readIntervalHead(fileA, { maxRows: 10, signal }) : null;
  const trackB = fileB ? await readIntervalHead(fileB, { maxRows: 8, signal }) : null;
  if (!trackA && !trackB) return null;

  const contigs = new Set([...(trackA?.contigs || []), ...(trackB?.contigs || [])]);
  const formats = [...new Set([trackA?.format, trackB?.format].filter(Boolean))].join(' + ');
  const baseCards = [
    { label: 'Track A', value: fileA ? fileA.name : 'Not attached' },
    { label: 'Track B', value: fileB ? fileB.name : 'Optional' },
    { label: 'Format', value: formats || 'BED' },
    { label: 'Contigs seen', value: formatContigSummary(contigs) },
  ];
  const sections = [];
  if (trackA) {
    sections.push(
      `<h3>Track A Preview (first ${trackA.rows.length} intervals)</h3>`
      + renderDataTable(trackA.headers, trackA.rows, { numericColumns: trackA.numericColumns }),
    );
  }
  if (trackB) {
    sections.push(
      `<h3>Track B Preview (first ${trackB.rows.length} rows)</h3>`
      + renderDataTable(trackB.headers, trackB.rows, { numericColumns: trackB.numericColumns }),
    );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${fileA ? fileA.name : fileB.name} · ${formats}`,
    secondaryText: `Contigs: ${formatContigSummary(contigs)}`,
    format: formats || 'BED',
    summary: {
      contigsSeen: [...contigs],
      trackARows: trackA?.rows.length ?? 0,
      trackBRows: trackB?.rows.length ?? 0,
    },
  });
}
