/** Constants, formatting and result helpers shared by the input previewers. */
import { GenomicsLimitError } from '../io.js';
import { escapeHtml, renderStatCards } from '../report.js';

export const MAX_VIEWER_PREVIEW_BYTES = 2 * 1024 * 1024;

export const PREVIEW_CHUNK_BYTES = 32768;

export const PREVIEW_MAX_DECOMPRESSED_BYTES = 512 * 1024;

export const INDEXED_PREVIEW_BUDGET_BYTES = 512 * 1024;

export const INDEXED_PREVIEW_MAX_REFS = 5000;

const MAX_HINT_CHARS = 90;

export const DEFAULT_MAX_AB1_BYTES = 8 * 1024 * 1024;

export function isLimitError(error) {
  return Boolean(error instanceof GenomicsLimitError || error?.name === 'GenomicsLimitError');
}

export function normalizeFileList(input) {
  if (!input) return [];
  const arr = Array.isArray(input) ? input : [input];
  return arr.filter(Boolean);
}

export function isAbortError(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError');
}

export function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function truncateText(text, maxLen = 48) {
  const s = String(text ?? '');
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function clampHint(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_HINT_CHARS) return clean;
  return `${clean.slice(0, MAX_HINT_CHARS - 1)}…`;
}

function buildHintText(actionLabel = 'Run', missingNote = '') {
  if (missingNote && String(missingNote).trim()) {
    return clampHint(missingNote);
  }
  const full = `Previewing staged input — click ${actionLabel} for full analysis.`;
  if (full.length <= MAX_HINT_CHARS) return full;
  const compact = `Staged preview — click ${actionLabel} for full analysis.`;
  return clampHint(compact);
}

export function renderHintHtml(actionLabel = 'Run', missingNote = '') {
  return `<p class="nd-hint">${escapeHtml(buildHintText(actionLabel, missingNote))}</p>`;
}

export function makePreviewResult({
  baseCards = [],
  bodyHtml = '',
  actionLabel = 'Run',
  missingNote = '',
  extraCards = [],
  primaryText = '',
  secondaryText = '',
  format = 'staged',
  summary = {},
}) {
  const renderHtml = (nextExtraCards = []) => {
    const cards = Array.isArray(nextExtraCards) && nextExtraCards.length
      ? [...baseCards, ...nextExtraCards]
      : baseCards;
    return `${renderStatCards(cards)}${bodyHtml}${renderHintHtml(actionLabel, missingNote)}`;
  };
  return {
    html: renderHtml(extraCards),
    renderHtml,
    primaryText,
    secondaryText,
    format,
    summary,
  };
}

export function hasBinaryBytes(text) {
  if (!text) return false;
  let ctrl = 0;
  const len = Math.min(text.length, 512);
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) return true;
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) ctrl += 1;
  }
  return len > 0 && ctrl / len > 0.1;
}

export function isGzipName(name = '') {
  return /\.(?:gz|bgz)$/i.test(String(name));
}

function parseNullableNumber(value) {
  if (value === undefined || value === null) return null;
  const t = String(value).trim();
  if (!t || /^(na|nan|null|\.|inf|-inf)$/i.test(t)) return null;
  const num = Number(t);
  return Number.isFinite(num) ? num : null;
}

export function gcPercentOf(sequence) {
  if (!sequence || !sequence.length) return 0;
  let gc = 0;
  for (let i = 0; i < sequence.length; i++) {
    const c = sequence.charCodeAt(i);
    if (c === 67 || c === 71 || c === 99 || c === 103) gc += 1;
  }
  return (gc / sequence.length) * 100;
}

export function detectFileFormatLabel(name = '') {
  const lower = String(name).toLowerCase();
  if (/\.(?:bw|bigwig)$/.test(lower)) return 'BigWig';
  if (/\.bam$/.test(lower)) return 'BAM';
  if (/\.bai$/.test(lower)) return 'BAI';
  if (/\.tbi$/.test(lower)) return 'Tabix index';
  if (/\.vcf\.(?:gz|bgz)$/.test(lower)) return 'Tabix VCF';
  if (/\.vcf$/.test(lower)) return 'VCF';
  if (/\.(?:gff3?|gtf)(?:\.gz)?$/.test(lower)) return 'GFF3';
  if (/\.(?:bedgraph|bg)(?:\.gz)?$/.test(lower)) return 'bedGraph';
  if (/\.(?:bed|narrowpeak|broadpeak)(?:\.gz)?$/.test(lower)) return 'BED';
  if (/\.(?:fastq|fq)(?:\.gz)?$/.test(lower)) return 'FASTQ';
  if (/\.(?:fasta|fa|fna|afa)(?:\.gz)?$/.test(lower)) return 'FASTA';
  if (/\.ab1$/.test(lower)) return 'AB1';
  if (/\.(?:gb|gbk|gbff|genbank)(?:\.gz)?$/.test(lower)) return 'GenBank';
  if (/\.paf(?:\.gz)?$/.test(lower)) return 'PAF';
  if (/\.(?:nwk|newick|tre|tree)(?:\.gz)?$/.test(lower)) return 'Newick';
  if (/\.(?:aln|clustal)(?:\.gz)?$/.test(lower)) return 'Clustal';
  if (/\.mtx(?:\.gz)?$/.test(lower)) return 'MatrixMarket';
  if (/\.tsv(?:\.gz)?$/.test(lower)) return 'TSV';
  if (/\.csv(?:\.gz)?$/.test(lower)) return 'CSV';
  if (/\.h5ad?$|\.hdf5$/.test(lower)) return 'HDF5';
  if (/\.json$/.test(lower)) return 'JSON';
  if (/\.txt(?:\.gz)?$/.test(lower)) return 'Text';
  const extMatch = lower.replace(/\.gz$/, '').match(/\.([a-z0-9]+)$/);
  return extMatch ? extMatch[1].toUpperCase() : 'File';
}

export function formatContigSummary(contigs) {
  const list = [...contigs];
  if (!list.length) return '—';
  if (list.length <= 4) return list.join(', ');
  return `${list.slice(0, 3).join(', ')} (+${list.length - 3})`;
}

export function detectNumericColumns(rows, colCount) {
  const numeric = new Set();
  for (let c = 0; c < colCount; c++) {
    let seen = 0;
    let nums = 0;
    for (let r = 0; r < rows.length; r++) {
      const val = String(rows[r][c] ?? '').trim();
      if (!val || /^(na|nan|null|\.|—|-)$/i.test(val)) continue;
      seen += 1;
      if (parseNullableNumber(val) !== null) nums += 1;
    }
    if (seen > 0 && nums / seen >= 0.7) numeric.add(c);
  }
  return numeric;
}
