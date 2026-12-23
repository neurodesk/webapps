import { GenomicsLimitError, readBoundedText, streamLines } from './io.js';
import { escapeHtml, renderDataTable, renderStatCards, truncateAllele } from './report.js';

export const MAX_VIEWER_PREVIEW_BYTES = 2 * 1024 * 1024;
const PREVIEW_CHUNK_BYTES = 32768;
const PREVIEW_MAX_DECOMPRESSED_BYTES = 512 * 1024;
const INDEXED_PREVIEW_BUDGET_BYTES = 512 * 1024;
const INDEXED_PREVIEW_MAX_REFS = 5000;
const MAX_HINT_CHARS = 90;
const MAX_PREVIEW_HEADER_COLUMNS = 200_000;
const DEFAULT_MAX_AB1_BYTES = 8 * 1024 * 1024;
const RECOGNIZED_HASH_HEADER_RE = /^#(?:chrom|chr|snp|rsid|marker|variant)\b/i;

function isLimitError(error) {
  return Boolean(error instanceof GenomicsLimitError || error?.name === 'GenomicsLimitError');
}

function normalizeFileList(input) {
  if (!input) return [];
  const arr = Array.isArray(input) ? input : [input];
  return arr.filter(Boolean);
}

function isAbortError(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError');
}

function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function truncateText(text, maxLen = 48) {
  const s = String(text ?? '');
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

function clampHint(text) {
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

function renderHintHtml(actionLabel = 'Run', missingNote = '') {
  return `<p class="nd-hint">${escapeHtml(buildHintText(actionLabel, missingNote))}</p>`;
}

function makePreviewResult({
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

function hasBinaryBytes(text) {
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

function isGzipName(name = '') {
  return /\.(?:gz|bgz)$/i.test(String(name));
}

function detectDelimiter(headerLine) {
  const tabs = (headerLine.match(/\t/g) ?? []).length;
  const commas = (headerLine.match(/,/g) ?? []).length;
  const semis = (headerLine.match(/;/g) ?? []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return '\t';
  if (commas >= semis && commas > 0) return ',';
  if (semis > 0) return ';';
  return '\t';
}

function parseNullableNumber(value) {
  if (value === undefined || value === null) return null;
  const t = String(value).trim();
  if (!t || /^(na|nan|null|\.|inf|-inf)$/i.test(t)) return null;
  const num = Number(t);
  return Number.isFinite(num) ? num : null;
}

function parseDelimitedFields(
  line,
  delimiter,
  { maxFields = MAX_PREVIEW_HEADER_COLUMNS, maxStore = maxFields } = {},
) {
  const fields = [];
  const storeLimit = Math.min(maxFields, maxStore);
  let totalCount = 0;
  let cur = '';
  let fieldEmpty = true;
  let curHasContent = false;
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          if (totalCount < storeLimit) cur += '"';
          curHasContent = true;
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (totalCount < storeLimit) cur += ch;
        if (ch !== ' ' && ch !== '\t' && ch !== '\r') curHasContent = true;
      }
    } else if (ch === '"' && fieldEmpty) {
      inQuotes = true;
      fieldEmpty = false;
    } else if (ch === delimiter) {
      if (totalCount < storeLimit) fields.push(cur);
      totalCount += 1;
      cur = '';
      fieldEmpty = true;
      curHasContent = false;
      if (totalCount >= maxFields) {
        return { fields, count: totalCount, truncated: true, lastNonEmpty: false };
      }
    } else {
      fieldEmpty = false;
      if (totalCount < storeLimit) cur += ch;
      if (ch !== ' ' && ch !== '\t' && ch !== '\r') curHasContent = true;
    }
  }
  if (totalCount < storeLimit) fields.push(cur);
  totalCount += 1;
  return { fields, count: totalCount, truncated: false, lastNonEmpty: curHasContent };
}

function gcPercentOf(sequence) {
  if (!sequence || !sequence.length) return 0;
  let gc = 0;
  for (let i = 0; i < sequence.length; i++) {
    const c = sequence.charCodeAt(i);
    if (c === 67 || c === 71 || c === 99 || c === 103) gc += 1;
  }
  return (gc / sequence.length) * 100;
}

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

function detectFileFormatLabel(name = '') {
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

function formatContigSummary(contigs) {
  const list = [...contigs];
  if (!list.length) return '—';
  if (list.length <= 4) return list.join(', ');
  return `${list.slice(0, 3).join(', ')} (+${list.length - 3})`;
}

function formatTrackLabel(format) {
  const key = String(format || '').toLowerCase();
  if (key === 'bed') return 'BED';
  if (key === 'bedgraph') return 'bedGraph';
  if (key === 'gff') return 'GFF3';
  if (key === 'fasta') return 'FASTA';
  if (key === 'vcf') return 'VCF';
  if (key === 'bigwig') return 'BigWig';
  if (key === 'bam') return 'BAM';
  return key ? key.toUpperCase() : 'Track';
}

function formatFastaLengthCell(rec) {
  return rec.complete
    ? `${rec.length.toLocaleString()} bp`
    : `≥ ${rec.length.toLocaleString()} bp (sampled)`;
}

function formatFastaGcCell(rec) {
  if (rec.complete) return `${rec.gcPercent.toFixed(1)}%`;
  return rec.length > 0 ? `${rec.gcPercent.toFixed(1)}% (sampled)` : '— (sampled)';
}

function detectNumericColumns(rows, colCount) {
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

/**
 * Bounded streaming preview for TSV/CSV/delimited tables (plain or gzipped).
 * Always skips leading `##` metadata lines (up to 50), skips single-`#` comment lines by default
 * except recognized delimited genomic headers (`#CHROM`, `#CHR`, `#SNP`, `#RSID`, `#MARKER`, `#VARIANT`),
 * aligns R-style shifted headers, and treats preview byte-budget exhaustion cleanly as end-of-sample.
 */
export async function previewDelimitedFile(
  file,
  { maxRows = 12, maxCols = 12, skipHashComments = true, signal } = {},
) {
  let headers = null;
  let totalColsTruncated = false;
  let delimiter = '\t';
  const rows = [];
  let hasMore = false;
  let hitBudget = false;
  let metaSkips = 0;
  let commentSkips = 0;

  try {
    for await (const rawLine of streamLines(file, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      onTruncated: () => { hitBudget = true; },
      signal,
    })) {
      if (hasBinaryBytes(rawLine)) return null;
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (headers === null) {
        if (trimmed.startsWith('##') && metaSkips < 50) {
          metaSkips += 1;
          continue;
        }
        if (
          skipHashComments
          && trimmed.startsWith('#')
          && !trimmed.startsWith('##')
          && !RECOGNIZED_HASH_HEADER_RE.test(trimmed)
          && commentSkips < 200
        ) {
          commentSkips += 1;
          continue;
        }
        delimiter = detectDelimiter(rawLine);
        const parsedHeader = parseDelimitedFields(rawLine, delimiter, {
          maxFields: MAX_PREVIEW_HEADER_COLUMNS,
        });
        const parsedHeaders = parsedHeader.fields.map((h) => h.trim());
        if (parsedHeaders.length < 2) return null;
        headers = parsedHeaders;
        totalColsTruncated = parsedHeader.truncated;
        continue;
      }
      if (rows.length >= maxRows) {
        hasMore = true;
        break;
      }
      rows.push(parseDelimitedFields(rawLine, delimiter, {
        maxFields: MAX_PREVIEW_HEADER_COLUMNS,
        maxStore: maxCols + 1,
      }));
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
  if (!headers) return null;

  // Detect R-style tables where data rows carry a leading row-name column not present in header.
  if (
    rows.length > 0
    && !totalColsTruncated
    && rows[0].count === headers.length + 1
    && rows.some((r) => r.count === headers.length + 1 && r.lastNonEmpty)
  ) {
    headers = ['Feature', ...headers];
  }

  const shownCols = Math.min(headers.length, maxCols);
  const displayHeaders = headers.slice(0, shownCols);
  const displayRows = rows.map((row) => {
    const out = new Array(shownCols);
    for (let c = 0; c < shownCols; c++) {
      out[c] = truncateText(String(row.fields[c] ?? '').trim(), 48);
    }
    return out;
  });
  const numericColumns = detectNumericColumns(displayRows, shownCols);
  const formatLabel = delimiter === '\t' ? 'TSV' : delimiter === ',' ? 'CSV' : 'Delimited';

  return {
    delimiter,
    formatLabel,
    headers,
    displayHeaders,
    rows: displayRows,
    totalCols: headers.length,
    totalColsTruncated,
    hiddenCols: Math.max(0, headers.length - shownCols),
    hasMore,
    numericColumns,
  };
}

/**
 * Synchronously render an immediate staging preview for dropped or selected files.
 */
export function renderStagedFilesPreviewHtml(files, { actionLabel = 'Run', missingNote = '', extraCards = [] } = {}) {
  const list = normalizeFileList(files);
  const totalBytes = list.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  const cards = [
    { label: 'Files staged', value: String(list.length) },
    { label: 'Total size', value: formatBytes(totalBytes) },
    ...extraCards,
  ];
  const rows = list.map((f) => [
    f.name || 'Unnamed file',
    detectFileFormatLabel(f.name),
    formatBytes(f.size),
  ]);
  const tableHtml = list.length
    ? `<h3>Staged Inputs</h3>${renderDataTable(['File', 'Format', 'Size'], rows, { numericColumns: new Set([2]) })}`
    : '';
  return `${renderStatCards(cards)}${tableHtml}${renderHintHtml(actionLabel, missingNote)}`;
}

function buildFallbackResult(allFiles, { actionLabel = 'Run', missingNote = '', extraCards = [] } = {}) {
  const list = normalizeFileList(allFiles);
  const totalBytes = list.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  const rows = list.map((f) => [
    f.name || 'Unnamed file',
    detectFileFormatLabel(f.name),
    formatBytes(f.size),
  ]);
  const bodyHtml = list.length
    ? `<h3>Staged Inputs</h3>${renderDataTable(['File', 'Format', 'Size'], rows, { numericColumns: new Set([2]) })}`
    : '';
  return makePreviewResult({
    baseCards: [
      { label: 'Files staged', value: String(list.length) },
      { label: 'Total size', value: formatBytes(totalBytes) },
    ],
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: list.length === 1
      ? (list[0].name || 'Staged file')
      : `${list.length} file(s) staged`,
    secondaryText: formatBytes(totalBytes),
    format: list[0] ? detectFileFormatLabel(list[0].name) : 'staged',
    summary: { fileCount: list.length, totalBytes, fallback: true },
  });
}

/**
 * Pure HTML summary builder for a parsed GenBank/FASTA sequence record (no format-module imports).
 */
export function renderGenbankPreviewResult(
  record,
  file = null,
  { actionLabel = 'Run', missingNote = '', extraCards = [] } = {},
) {
  const formatLabel = record.format === 'genbank' ? 'GenBank' : 'FASTA';
  const length = Number.isFinite(record.length) ? record.length : (record.sequence?.length ?? 0);
  const topology = record.topology || 'linear';
  const gc = Number.isFinite(record.gcPercent) ? record.gcPercent : gcPercentOf(record.sequence || '');
  const features = Array.isArray(record.features) ? record.features : [];
  const name = record.name || file?.name || 'Unnamed';

  const baseCards = [
    { label: 'Construct', value: name },
    { label: 'Format', value: formatLabel },
    { label: 'Length', value: `${length.toLocaleString()} bp` },
    { label: 'Topology', value: topology },
    { label: 'GC content', value: `${gc.toFixed(1)}%` },
    { label: 'Features', value: String(features.length) },
  ];

  let bodyHtml = '';
  if (features.length) {
    const shown = features.slice(0, 12);
    bodyHtml = `<h3>Annotated Features (${shown.length} of ${features.length})</h3>`
      + renderDataTable(
        ['Label', 'Type', 'Location', 'Span (bp)', 'Strand'],
        shown.map((f) => [
          f.label,
          f.type,
          f.rawLocation || `${f.start}..${f.end}`,
          f.spanBp ?? (f.end - f.start + 1),
          f.strand >= 0 ? '+' : '-',
        ]),
        { numericColumns: new Set([3]) },
      );
  } else if (record.sequence) {
    bodyHtml = '<h3>Sequences (first 1)</h3>'
      + renderDataTable(
        ['Sequence ID', 'Length (bp)', 'GC %', 'Preview'],
        [[name, `${length.toLocaleString()} bp`, `${gc.toFixed(1)}%`, truncateText(record.sequence, 44)]],
        { numericColumns: new Set([1, 2]) },
      );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${name} · ${length.toLocaleString()} bp (${topology})`,
    secondaryText: `GC ${gc.toFixed(1)}% · ${features.length} features${file ? ` · ${formatBytes(file.size)}` : ''}`,
    format: formatLabel,
    summary: {
      name,
      length,
      topology,
      gcPercent: Number(gc.toFixed(2)),
      featureCount: features.length,
    },
  });
}

/**
 * Pure HTML summary builder for a parsed AB1 chromatogram (no format-module imports).
 */
export function renderAb1PreviewResult(
  ab1,
  ab1File = null,
  refFile = null,
  { actionLabel = 'Run', missingNote = '', extraCards = [] } = {},
) {
  let meanQ = null;
  if (ab1.hasQualities && ab1.qualities?.length) {
    let sum = 0;
    for (let i = 0; i < ab1.qualities.length; i++) sum += ab1.qualities[i];
    meanQ = sum / ab1.qualities.length;
  }
  const seq = ab1.sequence || '';
  const gc = gcPercentOf(seq);
  const sampleLabel = ab1.sampleName || ab1File?.name || 'Trace';

  const baseCards = [
    { label: 'Sample', value: sampleLabel },
    { label: 'Format', value: `ABIF v${ab1.version} (${ab1.channelOrder})` },
    { label: 'Called bases', value: `${seq.length.toLocaleString()} bp` },
    { label: 'Trace points', value: (ab1.traceLength ?? 0).toLocaleString() },
    { label: 'Mean quality', value: meanQ !== null ? `Q${meanQ.toFixed(1)}` : 'Unavailable' },
    { label: 'Reference', value: refFile ? refFile.name : 'Optional' },
  ];

  const chunkSize = 50;
  const rows = [];
  for (let start = 0; start < seq.length && rows.length < 10; start += chunkSize) {
    const end = Math.min(seq.length, start + chunkSize);
    let qText = '—';
    if (ab1.hasQualities && ab1.qualities.length >= end) {
      let s = 0;
      for (let k = start; k < end; k++) s += ab1.qualities[k];
      qText = `Q${(s / (end - start)).toFixed(1)}`;
    }
    rows.push([`${start + 1}–${end}`, qText, seq.slice(start, end)]);
  }
  const bodyHtml = `<h3>Called Base Preview</h3>${renderDataTable(['Bases', 'Mean Q', 'Called sequence'], rows, { numericColumns: new Set([1]) })}`;

  return makePreviewResult({
    baseCards,
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${sampleLabel} · ${seq.length} bp · GC ${gc.toFixed(1)}%`,
    secondaryText: `${meanQ !== null ? `Mean Q${meanQ.toFixed(1)}` : 'No PCON Q'}${refFile ? ` · Ref: ${refFile.name}` : ''}`,
    format: 'AB1',
    summary: {
      sampleName: ab1.sampleName,
      baseCount: seq.length,
      traceLength: ab1.traceLength,
      meanQuality: meanQ !== null ? Number(meanQ.toFixed(2)) : null,
      hasReference: Boolean(refFile),
    },
  });
}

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

/**
 * Pure HTML summary builder for parsed text genomic tracks plus resolved region & warnings.
 */
export function renderTracksPreviewResult(
  tracks,
  allFiles = [],
  { region = null, warnings = [], actionLabel = 'Run', missingNote = '', extraCards = [] } = {},
) {
  const files = normalizeFileList(allFiles);
  const fileByName = new Map(files.map((f) => [f.name, f]));
  const totalBytes = files.reduce((s, f) => s + (Number(f.size) || 0), 0);
  const formatsSeen = new Set();
  const contigNames = new Set();
  const trackRows = [];
  const featureRows = [];

  for (const track of tracks || []) {
    const fmtLabel = formatTrackLabel(track.format);
    formatsSeen.add(fmtLabel);
    const items = track.format === 'gff'
      ? (track.features || [])
      : track.format === 'bedgraph'
        ? (track.bins || [])
        : track.format === 'fasta'
          ? (track.records || [])
          : (track.intervals || []);
    const unit = track.format === 'bedgraph'
      ? 'bin(s)'
      : track.format === 'fasta'
        ? 'contig(s)'
        : 'feature(s)';
    const matched = fileByName.get(track.name);
    trackRows.push([
      track.name || 'track',
      fmtLabel,
      matched ? formatBytes(matched.size) : '—',
      `${items.length.toLocaleString()} ${unit}`,
    ]);
    for (const c of (track.chroms || Object.keys(track.chromBounds || {}))) {
      contigNames.add(c);
    }
    for (const item of items) {
      if (featureRows.length >= 10) break;
      if (track.format === 'fasta') {
        featureRows.push([track.name, item.chrom, '1', (item.length ?? 0).toLocaleString(), 'FASTA contig']);
      } else if (track.format === 'bedgraph') {
        featureRows.push([track.name, item.chrom, (item.start + 1).toLocaleString(), item.end.toLocaleString(), String(item.value)]);
      } else {
        featureRows.push([track.name, item.chrom, (item.start + 1).toLocaleString(), item.end.toLocaleString(), item.name || item.type || fmtLabel]);
      }
    }
  }

  const baseCards = [
    { label: 'Tracks staged', value: String((tracks || []).length) },
    { label: 'Formats', value: [...formatsSeen].join(', ') || '—' },
    { label: 'Contigs', value: contigNames.size ? formatContigSummary(contigNames) : '—' },
    ...(region ? [{ label: 'Region', value: `${region.chrom}:${(region.start + 1).toLocaleString()}-${region.end.toLocaleString()}` }] : []),
    { label: 'Total size', value: formatBytes(totalBytes) },
  ];

  const sections = [];
  for (const w of (warnings || []).slice(0, 3)) {
    sections.push(`<p class="nd-hint">${escapeHtml(clampHint(`Notice: ${w}`))}</p>`);
  }
  sections.push(
    `<h3>Staged Track Files</h3>${renderDataTable(['File', 'Format', 'Size', 'Summary'], trackRows, { numericColumns: new Set([2]) })}`,
  );
  if (featureRows.length) {
    sections.push(
      `<h3>Sample Features (first ${featureRows.length})</h3>${renderDataTable(['Track', 'Chrom', 'Start', 'End', 'Feature'], featureRows, { numericColumns: new Set([2, 3]) })}`,
    );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: region
      ? `${region.chrom}:${(region.start + 1).toLocaleString()}-${region.end.toLocaleString()} · ${(tracks || []).length} track(s)`
      : `${(tracks || []).length} track file(s) staged · ${[...formatsSeen].join(' + ')}`,
    secondaryText: contigNames.size ? `${contigNames.size} contig(s) · ${formatBytes(totalBytes)}` : formatBytes(totalBytes),
    format: [...formatsSeen].join(' + '),
    summary: {
      trackCount: (tracks || []).length,
      formats: [...formatsSeen],
      contigs: [...contigNames],
      region,
      warnings: warnings || [],
      totalBytes,
    },
  });
}

function inferPreviewKind(primaryFiles, secondaryFiles) {
  const all = [...primaryFiles, ...secondaryFiles];
  if (!all.length) return 'staged';
  const names = all.map((f) => String(f.name || '').toLowerCase());
  if (names.some((n) => /\.mtx(?:\.gz)?$/.test(n))) return 'singlecell';
  if (names.some((n) => /\.(?:bw|bigwig)$/.test(n))) return 'tracks';
  if (names.some((n) => /\.bam$/.test(n))) {
    const hasOtherTracks = names.some((n) => /\.(?:bw|bigwig|vcf\.gz|vcf|gff3?|gtf|bedgraph|bg)(?:\.gz)?$/.test(n));
    return hasOtherTracks ? 'tracks' : 'bam';
  }
  const first = names[0];
  if (/\.(?:fastq|fq)(?:\.gz)?$/.test(first)) return secondaryFiles.length ? 'reads-ref' : 'fastq';
  if (/\.vcf(?:\.gz|\.bgz)?$/.test(first)) return 'vcf';
  if (/\.paf(?:\.gz)?$/.test(first)) return 'paf';
  if (/\.ab1$/.test(first)) return 'ab1';
  if (/\.(?:gb|gbk|gbff|genbank)(?:\.gz)?$/.test(first)) return 'genbank';
  if (/\.(?:nwk|newick|tre|tree)(?:\.gz)?$/.test(first)) return 'newick';
  if (/\.(?:aln|clustal|afa)(?:\.gz)?$/.test(first)) return 'msa';
  if (/\.(?:bed|gff3?|gtf|bedgraph|bg|narrowpeak|broadpeak)(?:\.gz)?$/.test(first)) return 'intervals';
  if (/\.(?:tsv|csv|txt)(?:\.gz)?$/.test(first)) return secondaryFiles.length ? 'counts-design' : 'table';
  return 'staged';
}

async function previewFastq(file, { actionLabel, missingNote, extraCards, signal }) {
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

async function previewVcf(file, { actionLabel, missingNote, extraCards, signal }) {
  let metaLines = 0;
  let fileformat = '';
  let hasCsq = false;
  let hasAnn = false;
  let sawChromHeader = false;
  let sampleCount = 0;
  const contigsSeen = new Set();
  const variants = [];
  let hasMore = false;
  let linesScanned = 0;
  let hitBudget = false;
  let stoppedAtHeaderLimit = false;

  try {
    for await (const line of streamLines(file, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      onTruncated: () => { hitBudget = true; },
      signal,
    })) {
      if (hasBinaryBytes(line)) return null;
      linesScanned += 1;
      if (linesScanned > 4000 && variants.length === 0) {
        stoppedAtHeaderLimit = true;
        break;
      }
      if (!line.trim()) continue;
      if (line.startsWith('##')) {
        metaLines += 1;
        if (!fileformat && line.startsWith('##fileformat=')) {
          fileformat = line.slice('##fileformat='.length).trim();
        } else if (/^##INFO=<ID=CSQ\b/.test(line)) {
          hasCsq = true;
        } else if (/^##INFO=<ID=ANN\b/.test(line)) {
          hasAnn = true;
        }
        continue;
      }
      if (line.startsWith('#CHROM')) {
        sawChromHeader = true;
        const cols = line.split('\t');
        sampleCount = Math.max(0, cols.length - 9);
        continue;
      }
      if (line.startsWith('#')) continue;
      const cols = line.split('\t');
      if (cols.length < 8) {
        if (!sawChromHeader && !fileformat) return null;
        continue;
      }
      const pos = Number.parseInt(cols[1], 10);
      if (!Number.isFinite(pos) || pos < 1) {
        if (!sawChromHeader && !fileformat) return null;
        continue;
      }
      if (variants.length >= 12) {
        hasMore = true;
        break;
      }
      contigsSeen.add(cols[0]);
      variants.push([
        cols[0],
        pos.toLocaleString(),
        truncateText(cols[2] || '.', 24),
        truncateAllele(cols[3] || '.', 20),
        truncateAllele(cols[4] || '.', 20),
        cols[5] || '.',
        truncateText(cols[6] || '.', 20),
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

  if (hitBudget) {
    if (variants.length > 0) hasMore = true;
    if (!sawChromHeader || variants.length === 0) stoppedAtHeaderLimit = true;
  }
  if (!sawChromHeader && !fileformat && !variants.length && !stoppedAtHeaderLimit) return null;

  const headerTruncatedBeforeChrom = !sawChromHeader && stoppedAtHeaderLimit;
  const annotationLabel = hasCsq && hasAnn
    ? 'VEP (CSQ) + SnpEff (ANN)'
    : hasCsq
      ? 'VEP (CSQ)'
      : hasAnn
        ? 'SnpEff (ANN)'
        : 'None detected';
  const gzTag = isGzipName(file.name) ? ' (.gz)' : '';

  const baseCards = [
    { label: 'File', value: file.name || 'variants.vcf' },
    { label: 'Format', value: `${fileformat || 'VCF'}${gzTag}` },
    { label: 'Size', value: formatBytes(file.size) },
    { label: 'Samples', value: headerTruncatedBeforeChrom ? '—' : String(sampleCount) },
    { label: 'Annotation', value: annotationLabel },
    { label: 'Contigs seen', value: formatContigSummary(contigsSeen) },
  ];

  let bodyHtml;
  if (variants.length) {
    bodyHtml = `<h3>Preview Variants (first ${variants.length})</h3>${renderDataTable(
      ['CHROM', 'POS', 'ID', 'REF', 'ALT', 'QUAL', 'FILTER'],
      variants,
      { numericColumns: new Set([1, 5]) },
    )}`;
  } else if (headerTruncatedBeforeChrom) {
    bodyHtml = '<p class="nd-hint">Preview scan stopped early in VCF header before #CHROM; click Run to stream full file.</p>';
  } else if (sawChromHeader && stoppedAtHeaderLimit) {
    bodyHtml = '<p class="nd-hint">Header parsed; variant rows begin past preview head limit.</p>';
  } else {
    bodyHtml = '<p class="nd-hint">Header parsed; no variant rows found in preview head.</p>';
  }

  return makePreviewResult({
    baseCards,
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: headerTruncatedBeforeChrom
      ? `${file.name} · header scan stopped early`
      : `${file.name} · ${variants.length}${hasMore ? '+' : ''} preview variants · ${sampleCount} sample(s)`,
    secondaryText: `${metaLines} meta headers · ${annotationLabel} · ${formatBytes(file.size)}`,
    format: fileformat || 'VCF',
    summary: {
      metaLines,
      sampleCount: headerTruncatedBeforeChrom ? null : sampleCount,
      hasCsq,
      hasAnn,
      previewVariants: variants.length,
      contigsSeen: [...contigsSeen],
      stoppedAtHeaderLimit,
    },
  });
}

async function previewTable(file, { actionLabel, missingNote, extraCards, skipHashComments = true, signal }) {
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

async function previewCountsDesign(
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

async function previewSpatial(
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

async function readIntervalHead(file, { maxRows = 10, allowEmptyOnBudget = false, signal } = {}) {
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

async function previewIntervals(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, signal }) {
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

async function previewTracks(allFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
  if (!allFiles.length) return null;
  const totalBytes = allFiles.reduce((s, f) => s + (Number(f.size) || 0), 0);
  const trackRows = [];
  const contigRows = [];
  const featureRows = [];
  const formatsSeen = new Set();
  const contigNames = new Set();
  let indexedRemainingBytes = INDEXED_PREVIEW_BUDGET_BYTES;
  let indexedRemainingRefs = INDEXED_PREVIEW_MAX_REFS;

  for (const file of allFiles) {
    signal?.throwIfAborted();
    const fmt = detectFileFormatLabel(file.name);
    formatsSeen.add(fmt);
    let summary = 'Staged';

    try {
      if (fmt === 'BigWig') {
        if (typeof parsers.parseBigWigHeader === 'function') {
          if (indexedRemainingBytes <= 0 || indexedRemainingRefs <= 0) {
            summary = 'Header deferred (preview budget)';
          } else {
            let bwBytesRead = null;
            try {
              const hdr = await parsers.parseBigWigHeader(file, {
                signal,
                maxBytesRead: indexedRemainingBytes,
                maxNodes: 512,
                maxChroms: indexedRemainingRefs,
                onBytesRead: (n) => { bwBytesRead = n; },
              });
              bwBytesRead = hdr.bytesRead ?? bwBytesRead ?? 65536;
              indexedRemainingRefs = Math.max(0, indexedRemainingRefs - hdr.chroms.length);
              summary = `${hdr.chroms.length} contig(s)`;
              for (const chrom of hdr.chroms) {
                contigNames.add(chrom);
                if (contigRows.length < 15) {
                  contigRows.push([chrom, (hdr.chromBounds[chrom] || 0).toLocaleString(), file.name]);
                }
              }
            } finally {
              indexedRemainingBytes = Math.max(0, indexedRemainingBytes - (bwBytesRead ?? 0));
            }
          }
        } else {
          summary = 'BigWig staged';
        }
      } else if (fmt === 'BAM') {
        if (typeof parsers.parseBamHeader === 'function') {
          if (indexedRemainingBytes <= 0 || indexedRemainingRefs <= 0) {
            summary = 'Header deferred (preview budget)';
          } else {
            let bamBytesRead = null;
            try {
              const hdr = await parsers.parseBamHeader(file, {
                signal,
                maxDecompressedBytes: indexedRemainingBytes,
                maxHeaderBytes: indexedRemainingBytes,
                maxRefs: indexedRemainingRefs,
                maxBlocks: 16,
                onBytesRead: (n) => { bamBytesRead = n; },
              });
              bamBytesRead = hdr.decompressedBytes ?? bamBytesRead ?? 65536;
              indexedRemainingRefs = Math.max(0, indexedRemainingRefs - hdr.refs.length);
              summary = `${hdr.refs.length} @SQ contig(s)`;
              for (const ref of hdr.refs) {
                contigNames.add(ref.name);
                if (contigRows.length < 15) {
                  contigRows.push([ref.name, ref.length.toLocaleString(), file.name]);
                }
              }
            } finally {
              indexedRemainingBytes = Math.max(0, indexedRemainingBytes - (bamBytesRead ?? 0));
            }
          }
        } else {
          summary = 'BAM staged';
        }
      } else if (fmt === 'BAI' || fmt === 'Tabix index') {
        summary = 'Companion binary index';
      } else if (fmt === 'Tabix VCF') {
        let entries = [];
        let hitBudget = false;
        let hitLargeHeader = false;
        let vcfBlockTruncated = false;
        let deferred = false;
        let parsedWithHelper = false;
        if (typeof parsers.parseVcfContigLengths === 'function') {
          if (indexedRemainingBytes <= 0 || indexedRemainingRefs <= 0) {
            deferred = true;
            parsedWithHelper = true;
          } else {
            let vcfBytesRead = null;
            try {
              const bounds = await parsers.parseVcfContigLengths(file, {
                signal,
                maxDecompressedBytes: indexedRemainingBytes,
                maxBlocks: 16,
                maxContigs: indexedRemainingRefs,
                onBytesRead: (n) => { vcfBytesRead = n; },
                onTruncated: () => { vcfBlockTruncated = true; },
              });
              vcfBytesRead = vcfBytesRead ?? 65536;
              entries = Object.entries(bounds);
              indexedRemainingRefs = Math.max(0, indexedRemainingRefs - entries.length);
              parsedWithHelper = true;
            } catch (error) {
              if (isAbortError(error, signal)) throw error;
              if (isLimitError(error)) {
                indexedRemainingBytes = 0;
                hitLargeHeader = true;
                parsedWithHelper = true;
              } else {
                parsedWithHelper = false;
              }
            } finally {
              indexedRemainingBytes = Math.max(0, indexedRemainingBytes - (vcfBytesRead ?? 0));
            }
          }
        }
        let reachedEndOfHeader = false;
        if (!parsedWithHelper) {
          if (indexedRemainingBytes <= 0 || indexedRemainingRefs <= 0) {
            deferred = true;
          } else {
            let scanned = 0;
            let decompressedForFile = 0;
            const streamBudget = Math.min(PREVIEW_MAX_DECOMPRESSED_BYTES, indexedRemainingBytes);
            try {
              for await (const line of streamLines(file, {
                chunkBytes: PREVIEW_CHUNK_BYTES,
                maxDecompressedBytes: streamBudget,
                truncateAtLimit: true,
                onDecompressedBytes: (total) => { decompressedForFile = total; },
                onTruncated: () => { hitBudget = true; },
                signal,
              })) {
                if (line.startsWith('#CHROM') || (line.length > 0 && !line.startsWith('#'))) {
                  reachedEndOfHeader = true;
                  break;
                }
                scanned += 1;
                if (scanned > 500) {
                  vcfBlockTruncated = true;
                  break;
                }
                if (line.startsWith('##contig=<')) {
                  const idM = /\bID=([^,>]+)/.exec(line);
                  const lenM = /\blength=(\d+)/.exec(line);
                  if (idM && lenM) {
                    const len = Number.parseInt(lenM[1], 10);
                    if (Number.isSafeInteger(len) && len > 0) {
                      if (entries.length >= indexedRemainingRefs) {
                        hitLargeHeader = true;
                        indexedRemainingRefs = 0;
                        break;
                      }
                      entries.push([idM[1], len]);
                    }
                  }
                }
              }
            } catch (error) {
              if (isAbortError(error, signal)) throw error;
              if (isLimitError(error)) {
                hitBudget = true;
              } else {
                throw error;
              }
            } finally {
              if (hitBudget) {
                indexedRemainingBytes = 0;
              } else {
                indexedRemainingBytes = Math.max(0, indexedRemainingBytes - decompressedForFile);
              }
              indexedRemainingRefs = Math.max(0, indexedRemainingRefs - entries.length);
            }
          }
        }
        const isSampledCount = !reachedEndOfHeader && (vcfBlockTruncated || hitBudget);
        summary = deferred
          ? 'Header deferred (preview budget)'
          : hitLargeHeader
            ? 'Large header (inspect on Run)'
            : entries.length
              ? (isSampledCount
                ? `≥ ${entries.length} contig(s) in header (sampled)`
                : `${entries.length} contig(s) in header`)
              : (isSampledCount ? 'Preview head scanned' : 'Compressed VCF header');
        for (const [chrom, len] of entries) {
          contigNames.add(chrom);
          if (contigRows.length < 15) {
            contigRows.push([chrom, len.toLocaleString(), file.name]);
          }
        }
      } else if (fmt === 'VCF') {
        let seenVars = 0;
        let hitBudget = false;
        try {
          for await (const line of streamLines(file, {
            chunkBytes: PREVIEW_CHUNK_BYTES,
            maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
            truncateAtLimit: true,
            onTruncated: () => { hitBudget = true; },
            signal,
          })) {
            if (hasBinaryBytes(line)) break;
            if (!line.trim() || line.startsWith('#')) continue;
            const cols = line.split('\t');
            if (cols.length < 5) continue;
            const pos = Number.parseInt(cols[1], 10);
            if (!Number.isInteger(pos)) continue;
            seenVars += 1;
            contigNames.add(cols[0]);
            if (featureRows.length < 10) {
              featureRows.push([
                file.name,
                cols[0],
                pos.toLocaleString(),
                (pos + (cols[3]?.length || 1) - 1).toLocaleString(),
                truncateAllele(`${cols[3]}>${cols[4]}`, 24),
              ]);
            }
            if (seenVars >= 10) break;
          }
        } catch (error) {
          if (isAbortError(error, signal)) throw error;
          if (isLimitError(error)) {
            hitBudget = true;
          } else {
            throw error;
          }
        }
        summary = seenVars > 0
          ? `${seenVars} preview variant(s)`
          : (hitBudget ? 'Preview head scanned' : '0 preview variant(s)');
      } else if (fmt === 'FASTA') {
        let contigs = 0;
        let hitBudget = false;
        try {
          for await (const line of streamLines(file, {
            chunkBytes: PREVIEW_CHUNK_BYTES,
            maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
            truncateAtLimit: true,
            onTruncated: () => { hitBudget = true; },
            signal,
          })) {
            if (hasBinaryBytes(line)) break;
            if (line.startsWith('>')) {
              const name = line.slice(1).trim().split(/\s+/)[0] || `contig_${contigs + 1}`;
              contigs += 1;
              contigNames.add(name);
              if (featureRows.length < 10) {
                featureRows.push([file.name, name, '1', '—', 'FASTA contig']);
              }
              if (contigs >= 10) break;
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
        summary = contigs > 0
          ? `${contigs} contig header(s) seen${hitBudget ? ' (sampled)' : ''}`
          : (hitBudget ? 'Preview head scanned' : '0 contig header(s) seen');
      } else {
        const head = await readIntervalHead(file, { maxRows: 10, allowEmptyOnBudget: true, signal });
        if (head && head.rows.length) {
          summary = `${head.rows.length}${head.hasMore ? '+' : ''} feature(s)`;
          for (const c of head.contigs) contigNames.add(c);
          for (let i = 0; i < head.rows.length; i++) {
            if (featureRows.length >= 10) break;
            const r = head.rows[i];
            if (head.format === 'GFF3') {
              featureRows.push([file.name, r[0], r[2], r[3], r[1]]);
            } else if (head.format === 'Genome sizes') {
              featureRows.push([file.name, r[0], '1', r[1], head.format]);
            } else {
              const start1 = head.oneBasedStarts?.[i] !== undefined
                ? head.oneBasedStarts[i].toLocaleString()
                : r[1];
              featureRows.push([file.name, r[0], start1, r[2], r[3] || head.format]);
            }
          }
        } else if (head?.hitBudget) {
          summary = 'Preview head scanned';
        }
      }
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      if (isLimitError(error)) {
        if (fmt === 'BigWig' || fmt === 'BAM' || fmt === 'Tabix VCF') {
          indexedRemainingBytes = 0;
          summary = 'Large header (inspect on Run)';
        } else {
          summary = 'Preview head scanned';
        }
      } else {
        summary = 'Header unreadable';
      }
    }

    trackRows.push([file.name, fmt, formatBytes(file.size), summary]);
  }

  const baseCards = [
    { label: 'Tracks staged', value: String(allFiles.length) },
    { label: 'Formats', value: [...formatsSeen].join(', ') },
    { label: 'Contigs', value: contigNames.size ? formatContigSummary(contigNames) : '—' },
    { label: 'Total size', value: formatBytes(totalBytes) },
  ];
  const sections = [
    `<h3>Staged Track Files</h3>${renderDataTable(['File', 'Format', 'Size', 'Summary'], trackRows, { numericColumns: new Set([2]) })}`,
  ];
  if (contigRows.length) {
    sections.push(
      `<h3>Header Contigs (first ${contigRows.length})</h3>${renderDataTable(['Contig', 'Length (bp)', 'Source'], contigRows, { numericColumns: new Set([1]) })}`,
    );
  }
  if (featureRows.length) {
    sections.push(
      `<h3>Sample Features (first ${featureRows.length})</h3>${renderDataTable(['Track', 'Chrom', 'Start', 'End', 'Feature'], featureRows, { numericColumns: new Set([2, 3]) })}`,
    );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${allFiles.length} track file(s) staged · ${[...formatsSeen].join(' + ')}`,
    secondaryText: contigNames.size ? `${contigNames.size} contig(s) · ${formatBytes(totalBytes)}` : formatBytes(totalBytes),
    format: [...formatsSeen].join(' + '),
    summary: {
      trackCount: allFiles.length,
      formats: [...formatsSeen],
      contigs: [...contigNames],
      totalBytes,
    },
  });
}

async function previewBam(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
  const all = [...primaryFiles, ...secondaryFiles];
  const bamFile = all.find((f) => /\.bam$/i.test(f.name || '')) ?? null;
  const baiFile = all.find((f) => /\.bai$/i.test(f.name || '')) ?? null;
  const bedFile = all.find((f) => /\.(?:bed|gff3?|gtf|narrowpeak|broadpeak)(?:\.gz)?$/i.test(f.name || '')) ?? null;

  let bamHeader = null;
  let bamHeaderTooLarge = false;
  if (bamFile && typeof parsers.parseBamHeader === 'function') {
    try {
      bamHeader = await parsers.parseBamHeader(bamFile, {
        signal,
        maxDecompressedBytes: INDEXED_PREVIEW_BUDGET_BYTES,
        maxHeaderBytes: INDEXED_PREVIEW_BUDGET_BYTES,
        maxRefs: INDEXED_PREVIEW_MAX_REFS,
        maxBlocks: 16,
      });
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      if (isLimitError(error)) {
        bamHeaderTooLarge = true;
      }
      bamHeader = null;
    }
  }
  const targets = bedFile ? await readIntervalHead(bedFile, { maxRows: 10, signal }) : null;
  if (!bamHeader && !bamHeaderTooLarge && !targets) return null;

  const baseCards = [
    { label: 'BAM file', value: bamFile ? bamFile.name : 'Not attached' },
    { label: 'Index (.bai)', value: baiFile ? baiFile.name : 'Optional' },
    { label: 'BED targets', value: bedFile ? bedFile.name : 'Whole BAM' },
    {
      label: 'Contigs',
      value: bamHeader
        ? String(bamHeader.refs.length)
        : (bamHeaderTooLarge ? 'Large header (inspect on Run)' : '—'),
    },
  ];
  const sections = [];
  if (bamHeader && bamHeader.refs.length) {
    const shown = bamHeader.refs.slice(0, 15);
    sections.push(
      `<h3>BAM Reference Contigs (${shown.length} of ${bamHeader.refs.length})</h3>`
      + renderDataTable(
        ['Contig', 'Length (bp)'],
        shown.map((r) => [r.name, r.length.toLocaleString()]),
        { numericColumns: new Set([1]) },
      ),
    );
  }
  if (targets) {
    sections.push(
      `<h3>Target Intervals (first ${targets.rows.length})</h3>`
      + renderDataTable(targets.headers, targets.rows, { numericColumns: targets.numericColumns }),
    );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote,
    extraCards,
    primaryText: bamFile
      ? `${bamFile.name} · ${bamHeader ? `${bamHeader.refs.length} contigs` : (bamHeaderTooLarge ? 'Large header (inspect on Run)' : 'BAM staged')}`
      : `${bedFile.name} · target intervals staged`,
    secondaryText: [baiFile ? 'Indexed (.bai)' : 'No .bai', bedFile ? `Targets: ${bedFile.name}` : null].filter(Boolean).join(' · '),
    format: 'BAM',
    summary: {
      contigCount: bamHeader?.refs.length ?? (bamHeaderTooLarge ? null : 0),
      headerTooLarge: bamHeaderTooLarge,
      hasIndex: Boolean(baiFile),
      hasTargets: Boolean(bedFile),
    },
  });
}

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

async function previewSingleCell(allFiles, { actionLabel, missingNote, extraCards, signal }) {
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

async function previewPaf(file, { actionLabel, missingNote, extraCards, signal }) {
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

async function readFastaReadsHead(file, { maxReads = 10, maxLines = 8000, signal } = {}) {
  const reads = [];
  let cur = null;
  let lines = 0;
  let stoppedEarly = false;

  function pushRecord(rec, complete) {
    reads.push({
      id: rec.id,
      description: rec.description,
      length: rec.length,
      gcCount: rec.gcCount,
      gcPercent: rec.length > 0 ? (rec.gcCount / rec.length) * 100 : 0,
      previewSeq: rec.previewSeq,
      complete,
    });
  }

  let hitBudget = false;
  try {
    for await (const raw of streamLines(file, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      onTruncated: () => { hitBudget = true; },
      signal,
    })) {
      if (hasBinaryBytes(raw)) return [];
      lines += 1;
      if (lines > maxLines) {
        stoppedEarly = true;
        break;
      }
      const t = raw.trim();
      if (!t) continue;
      if (t.startsWith('>')) {
        if (cur) pushRecord(cur, true);
        if (reads.length >= maxReads) {
          cur = null;
          break;
        }
        const header = t.slice(1).trim();
        cur = {
          id: header.split(/\s+/)[0] || `seq_${reads.length + 1}`,
          description: header,
          length: 0,
          gcCount: 0,
          previewSeq: '',
        };
      } else if (cur) {
        for (let i = 0; i < t.length; i++) {
          const code = t.charCodeAt(i);
          const isUpper = code >= 65 && code <= 90;
          const isLower = code >= 97 && code <= 122;
          if (!isUpper && !isLower) continue;
          cur.length += 1;
          if (code === 67 || code === 71 || code === 99 || code === 103) cur.gcCount += 1;
          if (cur.previewSeq.length < 64) {
            cur.previewSeq += isLower ? String.fromCharCode(code - 32) : t[i];
          }
        }
      } else {
        return [];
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

  if (hitBudget) stoppedEarly = true;
  if (cur && reads.length < maxReads) {
    pushRecord(cur, !stoppedEarly);
  }
  return reads;
}

async function readReferenceSummary(refFile, { parsers = {}, signal } = {}) {
  if (!refFile) return null;
  if (typeof parsers.parseSequenceRecord === 'function') {
    const maxBytes = Math.min(
      Number.isFinite(parsers.maxGenbankBytes) ? parsers.maxGenbankBytes : MAX_VIEWER_PREVIEW_BYTES,
      MAX_VIEWER_PREVIEW_BYTES,
    );
    if ((Number(refFile.size) || 0) <= maxBytes) {
      try {
        const text = await readBoundedText(refFile, { maxDecompressedBytes: maxBytes, signal });
        if (hasBinaryBytes(text)) return null;
        const record = parsers.parseSequenceRecord(text);
        const gc = gcPercentOf(record.sequence || '');
        return {
          name: record.name,
          format: record.format === 'genbank' ? 'GenBank' : 'FASTA',
          length: record.length,
          lengthSampled: false,
          topology: record.topology,
          gcPercent: gc,
          gcSampled: false,
          features: record.features,
          featureCount: record.features.length,
          fastaRecords: null,
        };
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        if (!isLimitError(error)) throw error;
        // Exceeded decompressed preview cap: fall through to streaming FASTA/GenBank head.
      }
    }
  }

  // Pure streaming fallback: FASTA records (with exact vs sampled lengths/GC) or GenBank LOCUS header.
  const fastaReads = await readFastaReadsHead(refFile, { maxReads: 12, maxLines: 8000, signal });
  if (fastaReads.length) {
    const first = fastaReads[0];
    if (fastaReads.length === 1) {
      return {
        name: first.id,
        format: 'FASTA',
        length: first.length,
        lengthSampled: !first.complete,
        topology: /circular/i.test(first.description) ? 'circular' : 'linear',
        gcPercent: first.length > 0 ? first.gcPercent : null,
        gcSampled: !first.complete,
        features: [],
        featureCount: 0,
        fastaRecords: fastaReads,
      };
    }
    return {
      name: first.id,
      format: 'FASTA',
      length: null,
      lengthSampled: false,
      topology: 'linear',
      gcPercent: null,
      gcSampled: false,
      features: [],
      featureCount: 0,
      fastaRecords: fastaReads,
    };
  }

  let locusLine = null;
  try {
    for await (const raw of streamLines(refFile, {
      chunkBytes: PREVIEW_CHUNK_BYTES,
      maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
      truncateAtLimit: true,
      signal,
    })) {
      if (hasBinaryBytes(raw)) return null;
      const t = raw.trim();
      if (!t) continue;
      if (t.startsWith('LOCUS')) locusLine = t;
      break;
    }
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (!isLimitError(error)) throw error;
  }

  if (locusLine) {
    const m = locusLine.match(/^LOCUS\s+(\S+)\s+(\d+)\s+bp\s+\S+\s+(circular|linear)?/i);
    if (m) {
      return {
        name: m[1],
        format: 'GenBank',
        length: Number.parseInt(m[2], 10),
        lengthSampled: false,
        topology: m[3]?.toLowerCase() === 'circular' ? 'circular' : 'linear',
        gcPercent: null,
        gcSampled: false,
        features: [],
        featureCount: null,
        fastaRecords: null,
      };
    }
  }
  return null;
}

async function previewReadsRef(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
  const refFile = secondaryFiles[0] ?? null;
  const allFiles = [...primaryFiles, ...secondaryFiles];
  const totalBytes = allFiles.reduce((s, f) => s + (Number(f.size) || 0), 0);

  let readRows = [];
  let readFormat = primaryFiles.length ? detectFileFormatLabel(primaryFiles[0].name) : 'None';
  if (primaryFiles.length) {
    const firstRead = primaryFiles[0];
    try {
      const maxAb1 = Number.isFinite(parsers.maxAb1Bytes) ? parsers.maxAb1Bytes : DEFAULT_MAX_AB1_BYTES;
      if (/\.ab1$/i.test(firstRead.name || '') && typeof parsers.parseAb1 === 'function' && (Number(firstRead.size) || 0) <= maxAb1) {
        const ab1 = parsers.parseAb1(await firstRead.arrayBuffer());
        readFormat = 'AB1';
        readRows = [[
          ab1.sampleName || firstRead.name,
          ab1.sequence.length.toLocaleString(),
          gcPercentOf(ab1.sequence).toFixed(1),
          truncateText(ab1.sequence, 48),
        ]];
      } else if (/\.(?:fastq|fq)(?:\.gz)?$/i.test(firstRead.name || '')) {
        let buf = [];
        try {
          for await (const line of streamLines(firstRead, {
            chunkBytes: PREVIEW_CHUNK_BYTES,
            maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
            truncateAtLimit: true,
            signal,
          })) {
            if (hasBinaryBytes(line)) {
              readRows = [];
              break;
            }
            if (!readRows.length && !buf.length && !line.trim()) continue;
            buf.push(line);
            if (buf.length === 4) {
              const [h, seq, plus, qual] = buf;
              buf = [];
              if (!h.startsWith('@') || !plus.startsWith('+') || !seq.length || seq.length !== qual.length) {
                if (!readRows.length) readRows = [];
                break;
              }
              readFormat = 'FASTQ';
              readRows.push([
                truncateText(h.slice(1).trim().split(/\s+/)[0] || `read_${readRows.length + 1}`, 28),
                seq.length.toLocaleString(),
                gcPercentOf(seq).toFixed(1),
                truncateText(seq, 44),
              ]);
              if (readRows.length >= 8) break;
            }
          }
        } catch (error) {
          if (isAbortError(error, signal)) throw error;
          if (!isLimitError(error)) throw error;
        }
      } else {
        const fastaReads = await readFastaReadsHead(firstRead, { maxReads: 8, maxLines: 8000, signal });
        if (fastaReads.length) {
          readFormat = 'FASTA';
          readRows = fastaReads.map((r) => [
            truncateText(r.id, 28),
            formatFastaLengthCell(r),
            formatFastaGcCell(r),
            truncateText(r.previewSeq, 44),
          ]);
        }
      }
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      readRows = [];
    }
  }

  let refInfo = null;
  if (refFile) {
    try {
      refInfo = await readReferenceSummary(refFile, { parsers, signal });
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      refInfo = null;
    }
  }

  if (!readRows.length && !refInfo) return null;

  const autoMissing = missingNote || (
    !primaryFiles.length && refFile
      ? 'Attach sequencing reads (.fastq, .fasta, or .ab1) to continue.'
      : primaryFiles.length && !refFile
        ? 'Attach a reference sequence (.fasta or .gb) to continue.'
        : ''
  );

  const refLenDisplay = refInfo?.length !== null && refInfo?.length !== undefined
    ? (refInfo.lengthSampled
      ? `≥ ${refInfo.length.toLocaleString()} bp (sampled)`
      : `${refInfo.length.toLocaleString()} bp (${refInfo.topology})`)
    : '—';
  const refFeaturesDisplay = !refInfo
    ? '—'
    : (refInfo.featureCount === null ? '— (on Run)' : String(refInfo.featureCount));
  const refFeatSummary = refInfo?.featureCount === null
    ? 'Header only'
    : `${refInfo?.featureCount ?? 0} features`;

  const baseCards = [
    { label: 'Read files', value: primaryFiles.length ? `${primaryFiles.length} (${readFormat})` : 'Not attached' },
    { label: 'Reference', value: refInfo ? refInfo.name : (refFile ? refFile.name : 'Not attached') },
    { label: 'Ref length', value: refLenDisplay },
    { label: 'Ref features', value: refFeaturesDisplay },
    { label: 'Total size', value: formatBytes(totalBytes) },
  ];

  const sections = [];
  if (readRows.length) {
    sections.push(
      `<h3>Sampled Reads (${escapeHtml(primaryFiles[0].name)})</h3>`
      + renderDataTable(['Read ID', 'Length (bp)', 'GC %', 'Sequence preview'], readRows, { numericColumns: new Set([1, 2]) }),
    );
  }
  if (refInfo?.features?.length) {
    const shown = refInfo.features.slice(0, 10);
    sections.push(
      `<h3>Reference Features (${shown.length} of ${refInfo.features.length})</h3>`
      + renderDataTable(
        ['Label', 'Type', 'Location', 'Span (bp)', 'Strand'],
        shown.map((f) => [f.label, f.type, f.rawLocation || `${f.start}..${f.end}`, f.spanBp ?? (f.end - f.start + 1), f.strand >= 0 ? '+' : '-']),
        { numericColumns: new Set([3]) },
      ),
    );
  } else if (refInfo?.fastaRecords?.length) {
    sections.push(
      `<h3>Reference Sequences (first ${refInfo.fastaRecords.length})</h3>`
      + renderDataTable(
        ['Sequence ID', 'Length (bp)', 'GC %', 'Preview'],
        refInfo.fastaRecords.map((r) => [r.id, formatFastaLengthCell(r), formatFastaGcCell(r), truncateText(r.previewSeq, 44)]),
        { numericColumns: new Set([1, 2]) },
      ),
    );
  }

  return makePreviewResult({
    baseCards,
    bodyHtml: sections.join(''),
    actionLabel,
    missingNote: autoMissing,
    extraCards,
    primaryText: primaryFiles.length
      ? `${primaryFiles.map((f) => f.name).join(', ')}${refInfo ? ` → ${refInfo.name}` : ''}`
      : `Reference: ${refInfo ? refInfo.name : refFile.name}`,
    secondaryText: refInfo?.length !== null && refInfo?.length !== undefined
      ? `Ref ${refLenDisplay} · ${refFeatSummary}`
      : formatBytes(totalBytes),
    format: `${readFormat}${refInfo ? ` + ${refInfo.format}` : ''}`,
    summary: {
      readFileCount: primaryFiles.length,
      referenceName: refInfo?.name ?? null,
      referenceLength: refInfo?.length ?? null,
      featureCount: refInfo ? refInfo.featureCount : 0,
    },
  });
}

async function previewGenbank(file, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
  const info = await readReferenceSummary(file, { parsers, signal });
  if (!info) return null;

  const lengthLabel = info.length === null
    ? 'Multi-FASTA'
    : info.lengthSampled
      ? `≥ ${info.length.toLocaleString()} bp (sampled)`
      : `${info.length.toLocaleString()} bp`;
  const gcLabel = info.gcPercent === null
    ? (info.gcSampled ? '— (sampled)' : '—')
    : info.gcSampled
      ? `${info.gcPercent.toFixed(1)}% (sampled)`
      : `${info.gcPercent.toFixed(1)}%`;
  const featuresDisplay = info.featureCount === null ? '— (on Run)' : String(info.featureCount);
  const featSummary = info.featureCount === null ? 'Header only' : `${info.featureCount} features`;

  const baseCards = [
    { label: 'Construct', value: info.name },
    { label: 'Format', value: info.format },
    { label: 'Length', value: lengthLabel },
    { label: 'Topology', value: info.topology },
    { label: 'GC content', value: gcLabel },
    { label: 'Features', value: featuresDisplay },
  ];

  let bodyHtml = '';
  if (info.features.length) {
    const shown = info.features.slice(0, 12);
    bodyHtml = `<h3>Annotated Features (${shown.length} of ${info.features.length})</h3>`
      + renderDataTable(
        ['Label', 'Type', 'Location', 'Span (bp)', 'Strand'],
        shown.map((f) => [
          f.label,
          f.type,
          f.rawLocation || `${f.start}..${f.end}`,
          f.spanBp ?? (f.end - f.start + 1),
          f.strand >= 0 ? '+' : '-',
        ]),
        { numericColumns: new Set([3]) },
      );
  } else if (info.fastaRecords?.length) {
    bodyHtml = `<h3>Sequences (first ${info.fastaRecords.length})</h3>`
      + renderDataTable(
        ['Sequence ID', 'Length (bp)', 'GC %', 'Preview'],
        info.fastaRecords.map((c) => [c.id, formatFastaLengthCell(c), formatFastaGcCell(c), truncateText(c.previewSeq, 44)]),
        { numericColumns: new Set([1, 2]) },
      );
  } else if (info.format === 'FASTA') {
    const fastaContigs = await readFastaReadsHead(file, { maxReads: 12, maxLines: 8000, signal }).catch(() => []);
    if (fastaContigs.length) {
      bodyHtml = `<h3>Sequences (first ${fastaContigs.length})</h3>`
        + renderDataTable(
          ['Sequence ID', 'Length (bp)', 'GC %', 'Preview'],
          fastaContigs.map((c) => [c.id, formatFastaLengthCell(c), formatFastaGcCell(c), truncateText(c.previewSeq, 44)]),
          { numericColumns: new Set([1, 2]) },
        );
    }
  }

  return makePreviewResult({
    baseCards,
    bodyHtml,
    actionLabel,
    missingNote,
    extraCards,
    primaryText: `${info.name} · ${info.length !== null ? lengthLabel : info.format} (${info.topology})`,
    secondaryText: `${info.gcPercent !== null ? `GC ${gcLabel} · ` : ''}${featSummary} · ${formatBytes(file.size)}`,
    format: info.format,
    summary: {
      name: info.name,
      length: info.length,
      lengthSampled: Boolean(info.lengthSampled),
      topology: info.topology,
      gcPercent: info.gcPercent !== null ? Number(info.gcPercent.toFixed(2)) : null,
      featureCount: info.featureCount,
    },
  });
}

async function previewAb1(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
  if (typeof parsers.parseAb1 !== 'function') return null;
  const all = [...primaryFiles, ...secondaryFiles];
  const ab1File = all.find((f) => /\.ab1$/i.test(f.name || '')) ?? primaryFiles[0];
  const refFile = secondaryFiles[0] ?? all.find((f) => f !== ab1File) ?? null;
  const maxAb1 = Number.isFinite(parsers.maxAb1Bytes) ? parsers.maxAb1Bytes : DEFAULT_MAX_AB1_BYTES;
  if (!ab1File || (Number(ab1File.size) || 0) > maxAb1) return null;

  const buf = await ab1File.arrayBuffer();
  signal?.throwIfAborted();
  const ab1 = parsers.parseAb1(buf);
  return renderAb1PreviewResult(ab1, ab1File, refFile, { actionLabel, missingNote, extraCards });
}

async function previewNewick(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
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

async function previewMsa(file, { actionLabel, missingNote, extraCards, signal }) {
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

/**
 * Build a bounded, never-throwing HTML preview for any staged genomics input file(s).
 * Optional format-specific `parsers` can be injected by callers without creating static
 * cross-module edges in `preview.js`.
 */
export async function buildInputPreview(
  files,
  {
    kind = 'auto',
    actionLabel = 'Run',
    secondaryFiles = [],
    extraCards = [],
    missingNote = '',
    parsers = {},
    skipHashComments = true,
    signal,
  } = {},
) {
  const primary = normalizeFileList(files);
  const secondary = normalizeFileList(secondaryFiles);
  const allFiles = [...primary, ...secondary];
  if (!allFiles.length) {
    return { html: '', renderHtml: () => '', primaryText: '', secondaryText: '', format: 'empty', summary: {} };
  }

  const opts = { actionLabel, missingNote, extraCards, parsers, skipHashComments, signal };
  const resolvedKind = kind === 'auto' ? inferPreviewKind(primary, secondary) : kind;

  try {
    signal?.throwIfAborted();
    let result = null;
    if (resolvedKind === 'fastq' && primary[0]) {
      result = await previewFastq(primary[0], opts);
    } else if (resolvedKind === 'vcf' && primary[0]) {
      result = await previewVcf(primary[0], opts);
    } else if (resolvedKind === 'table' && primary[0]) {
      result = await previewTable(primary[0], opts);
    } else if (resolvedKind === 'counts-design') {
      result = await previewCountsDesign(primary, secondary, opts);
    } else if (resolvedKind === 'spatial') {
      result = await previewSpatial(primary, secondary, opts);
    } else if (resolvedKind === 'intervals') {
      result = await previewIntervals(primary, secondary, opts);
    } else if (resolvedKind === 'tracks') {
      result = await previewTracks(allFiles, opts);
    } else if (resolvedKind === 'bam') {
      result = await previewBam(primary, secondary, opts);
    } else if (resolvedKind === 'singlecell') {
      result = await previewSingleCell(allFiles, opts);
    } else if (resolvedKind === 'paf' && primary[0]) {
      result = await previewPaf(primary[0], opts);
    } else if (resolvedKind === 'reads-ref') {
      result = await previewReadsRef(primary, secondary, opts);
    } else if (resolvedKind === 'genbank' && primary[0]) {
      result = await previewGenbank(primary[0], opts);
    } else if (resolvedKind === 'ab1') {
      result = await previewAb1(primary, secondary, opts);
    } else if (resolvedKind === 'newick') {
      result = await previewNewick(primary, secondary, opts);
    } else if (resolvedKind === 'msa' && primary[0]) {
      result = await previewMsa(primary[0], opts);
    }
    if (result) return result;
  } catch {
    // Fall back safely to staging HTML preview below.
  }

  return buildFallbackResult(allFiles, opts);
}

/**
 * Generation-guarded, cancellable controller for immediate staged & parsed input previews.
 * Supports single-pass `parseViewer` (avoiding double-parsing), zero-I/O `updateExtraCards`
 * (including in-flight preservation and optional unsuppress), and `reload()` after `cancel()`.
 */
export function createInputPreviewController({ onUpdate } = {}) {
  let activeGen = 0;
  let activeAbort = null;
  let lastLoadArgs = null;
  let lastRenderHtml = null;
  let lastReadySnapshot = null;
  let latestExtraCards = [];
  let state = {
    status: 'idle',
    html: '',
    viewerData: null,
    primaryText: '',
    secondaryText: '',
    suppressed: false,
  };

  function getState() {
    return { ...state };
  }

  function hasPreview() {
    return Boolean(!state.suppressed && (state.html || state.viewerData));
  }

  function abortInFlight() {
    if (activeAbort) {
      const controller = activeAbort;
      activeAbort = null;
      controller.abort();
    }
  }

  function load(files, options = {}) {
    const primary = normalizeFileList(files);
    const secondary = normalizeFileList(options.secondaryFiles);
    const allFiles = [...primary, ...secondary];

    activeGen += 1;
    abortInFlight();

    if (!allFiles.length) {
      lastLoadArgs = null;
      lastRenderHtml = null;
      lastReadySnapshot = null;
      latestExtraCards = [];
      state = {
        status: 'idle',
        html: '',
        viewerData: null,
        primaryText: '',
        secondaryText: '',
        suppressed: false,
      };
      onUpdate?.(getState());
      return Promise.resolve(null);
    }

    latestExtraCards = Array.isArray(options.extraCards) ? [...options.extraCards] : [];
    lastLoadArgs = {
      files: primary,
      options: { ...options, secondaryFiles: secondary, extraCards: latestExtraCards },
    };
    lastRenderHtml = null;
    lastReadySnapshot = null;

    const gen = activeGen;
    const controller = new AbortController();
    activeAbort = controller;
    const { signal } = controller;

    const stagedHtml = renderStagedFilesPreviewHtml(allFiles, lastLoadArgs.options);
    const totalBytes = allFiles.reduce((s, f) => s + (Number(f.size) || 0), 0);
    const stagedPrimary = primary.length
      ? primary.map((f) => f.name).join(', ')
      : secondary.map((f) => f.name).join(', ');
    const stagedSecondary = primary.length && secondary.length
      ? secondary.map((f) => f.name).join(', ')
      : formatBytes(totalBytes);

    state = {
      status: 'loading',
      html: stagedHtml,
      viewerData: null,
      primaryText: stagedPrimary,
      secondaryText: stagedSecondary,
      suppressed: false,
    };
    onUpdate?.(getState());

    return (async () => {
      try {
        let viewerResult = null;
        const maxPreviewBytes = options.maxDecompressedBytes ?? MAX_VIEWER_PREVIEW_BYTES;
        if (typeof options.parseViewer === 'function' && totalBytes <= maxPreviewBytes) {
          try {
            viewerResult = await options.parseViewer(allFiles, {
              signal,
              maxDecompressedBytes: maxPreviewBytes,
            });
          } catch (error) {
            if (gen !== activeGen || signal.aborted) return null;
            viewerResult = null;
          }
        }
        if (gen !== activeGen || signal.aborted) return null;

        let resolvedHtml = '';
        let resolvedPrimary = '';
        let resolvedSecondary = '';
        let resolvedViewerData = null;
        let nextRenderHtml = null;

        if (viewerResult && typeof viewerResult === 'object') {
          resolvedViewerData = 'viewerData' in viewerResult ? viewerResult.viewerData : viewerResult;
          if (typeof viewerResult.renderHtml === 'function') {
            nextRenderHtml = viewerResult.renderHtml;
            resolvedHtml = viewerResult.renderHtml(latestExtraCards);
          } else if (typeof viewerResult.html === 'string' && viewerResult.html) {
            resolvedHtml = viewerResult.html;
          }
          resolvedPrimary = viewerResult.primaryText || '';
          resolvedSecondary = viewerResult.secondaryText || '';
        }

        if (!resolvedHtml) {
          const preview = await buildInputPreview(primary, {
            ...options,
            extraCards: latestExtraCards,
            secondaryFiles: secondary,
            signal,
          });
          if (gen !== activeGen || signal.aborted) return null;
          nextRenderHtml = typeof preview?.renderHtml === 'function' ? preview.renderHtml : null;
          resolvedHtml = preview?.html || stagedHtml;
          if (!resolvedPrimary) resolvedPrimary = preview?.primaryText || '';
          if (!resolvedSecondary) resolvedSecondary = preview?.secondaryText || '';
        }

        if (activeAbort === controller) activeAbort = null;
        lastRenderHtml = nextRenderHtml;
        const finalHtml = typeof lastRenderHtml === 'function'
          ? lastRenderHtml(latestExtraCards)
          : (resolvedHtml || stagedHtml);
        const finalPrimary = resolvedPrimary || stagedPrimary;
        const finalSecondary = resolvedSecondary || stagedSecondary;
        const finalViewerData = resolvedViewerData ?? null;
        lastReadySnapshot = {
          viewerData: finalViewerData,
          primaryText: finalPrimary,
          secondaryText: finalSecondary,
        };
        state = {
          status: 'ready',
          html: finalHtml,
          viewerData: finalViewerData,
          primaryText: finalPrimary,
          secondaryText: finalSecondary,
          suppressed: false,
        };
        const snapshot = getState();
        onUpdate?.(snapshot);
        return snapshot;
      } catch {
        if (gen === activeGen && !signal.aborted) {
          if (activeAbort === controller) activeAbort = null;
          state = { ...state, status: 'ready' };
          onUpdate?.(getState());
        }
        return null;
      }
    })();
  }

  function reload() {
    if (!lastLoadArgs || state.suppressed) return Promise.resolve(null);
    if (state.status === 'ready') return Promise.resolve(getState());
    return load(lastLoadArgs.files, lastLoadArgs.options);
  }

  function updateExtraCards(nextExtraCards = [], { unsuppress = false } = {}) {
    latestExtraCards = Array.isArray(nextExtraCards) ? [...nextExtraCards] : [];
    if (lastLoadArgs) {
      lastLoadArgs = {
        ...lastLoadArgs,
        options: { ...lastLoadArgs.options, extraCards: latestExtraCards },
      };
    }
    if (state.suppressed) {
      if (!unsuppress) return;
      state = { ...state, suppressed: false };
      if (state.status === 'idle') {
        if (lastLoadArgs && typeof lastRenderHtml === 'function' && lastReadySnapshot) {
          state = {
            status: 'ready',
            html: lastRenderHtml(latestExtraCards),
            viewerData: lastReadySnapshot.viewerData,
            primaryText: lastReadySnapshot.primaryText,
            secondaryText: lastReadySnapshot.secondaryText,
            suppressed: false,
          };
          onUpdate?.(getState());
          return;
        }
        if (lastLoadArgs) {
          void load(lastLoadArgs.files, lastLoadArgs.options);
          return;
        }
        return;
      }
    }
    if (state.status === 'idle') return;
    if (state.status === 'loading' && lastLoadArgs) {
      const allFiles = [
        ...lastLoadArgs.files,
        ...normalizeFileList(lastLoadArgs.options.secondaryFiles),
      ];
      state = {
        ...state,
        html: renderStagedFilesPreviewHtml(allFiles, lastLoadArgs.options),
      };
      onUpdate?.(getState());
      return;
    }
    if (state.status === 'ready' && typeof lastRenderHtml === 'function') {
      state = {
        ...state,
        html: lastRenderHtml(latestExtraCards),
      };
      onUpdate?.(getState());
    }
  }

  function suppress() {
    activeGen += 1;
    abortInFlight();
    state = {
      status: 'idle',
      html: '',
      viewerData: null,
      primaryText: '',
      secondaryText: '',
      suppressed: true,
    };
  }

  function clear() {
    activeGen += 1;
    abortInFlight();
    lastLoadArgs = null;
    lastRenderHtml = null;
    lastReadySnapshot = null;
    latestExtraCards = [];
    state = {
      status: 'idle',
      html: '',
      viewerData: null,
      primaryText: '',
      secondaryText: '',
      suppressed: false,
    };
  }

  function cancel() {
    activeGen += 1;
    abortInFlight();
  }

  return {
    getState,
    hasPreview,
    load,
    reload,
    updateExtraCards,
    suppress,
    clear,
    cancel,
  };
}
