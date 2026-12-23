import { readBoundedText, streamLines } from './io.js';
import { escapeHtml, renderDataTable, renderStatCards } from './report.js';
import { MAX_AB1_BYTES, parseAb1 } from './ab1.js';
import { MAX_GENBANK_BYTES, computeGcPercent, parseSequenceRecord } from './genbank.js';
import { parseBamHeader, parseBigWigHeader, parseVcfContigLengths, sameChromName } from './indexed.js';
import { detectTrackFormat, parseRegionString, parseTrackFile } from './intervals.js';
import { analyzeMsaFile } from './msa.js';
import { analyzeTree, parseNewick } from './newick.js';
import { detectDelimiter, parseNullableNumber, splitDelimitedLine } from './tables.js';

const MAX_VIEWER_PREVIEW_BYTES = 2 * 1024 * 1024;
const PREVIEW_CHUNK_BYTES = 32768;
const PREVIEW_MAX_DECOMPRESSED_BYTES = 512 * 1024;
const MAX_HINT_CHARS = 90;

function normalizeFileList(input) {
  if (!input) return [];
  const arr = Array.isArray(input) ? input : [input];
  return arr.filter(Boolean);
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

function isBinaryTrackName(name = '') {
  return /\.(?:bw|bigwig|bam|bai|tbi|vcf\.gz|vcf\.bgz|csi|cram|crai)$/i.test(String(name));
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

async function previewDelimitedFile(file, { maxRows = 12, maxCols = 12, signal } = {}) {
  let headers = null;
  let delimiter = '\t';
  const rows = [];
  let hasMore = false;
  let commentSkips = 0;

  for await (const rawLine of streamLines(file, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
    signal,
  })) {
    if (hasBinaryBytes(rawLine)) return null;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (headers === null && trimmed.startsWith('##') && commentSkips < 50) {
      commentSkips += 1;
      continue;
    }
    if (headers === null) {
      delimiter = detectDelimiter(rawLine);
      const parsedHeaders = splitDelimitedLine(rawLine, delimiter).map((h) => h.trim());
      if (parsedHeaders.length < 2) return null;
      headers = parsedHeaders;
      continue;
    }
    if (rows.length >= maxRows) {
      hasMore = true;
      break;
    }
    rows.push(splitDelimitedLine(rawLine, delimiter));
  }

  if (!headers) return null;
  const shownCols = Math.min(headers.length, maxCols);
  const displayHeaders = headers.slice(0, shownCols);
  const displayRows = rows.map((row) => {
    const out = new Array(shownCols);
    for (let c = 0; c < shownCols; c++) {
      out[c] = truncateText(String(row[c] ?? '').trim(), 48);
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
  const totalBytes = allFiles.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  return {
    html: renderStagedFilesPreviewHtml(allFiles, { actionLabel, missingNote, extraCards }),
    primaryText: allFiles.length === 1
      ? (allFiles[0].name || 'Staged file')
      : `${allFiles.length} file(s) staged`,
    secondaryText: formatBytes(totalBytes),
    format: allFiles[0] ? detectFileFormatLabel(allFiles[0].name) : 'staged',
    summary: { fileCount: allFiles.length, totalBytes, fallback: true },
  };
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
  let lineIdx = 0;
  let buf = [];

  for await (const line of streamLines(file, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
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

  const cards = [
    { label: 'File', value: file.name || 'reads.fastq' },
    { label: 'Format', value: `FASTQ${gzTag} · ${phredHint}` },
    { label: 'Size', value: formatBytes(file.size) },
    { label: 'Sampled reads', value: `${records.length}${hasMore ? '+' : ''}` },
    { label: 'Length range', value: lenRange },
    { label: 'Sampled GC', value: `${meanGc.toFixed(1)}%` },
    ...extraCards,
  ];
  const tableHtml = renderDataTable(
    ['Read ID', 'Length (bp)', 'GC %', 'Sequence preview'],
    rows,
    { numericColumns: new Set([1, 2]) },
  );
  const html = `${renderStatCards(cards)}<h3>Sampled Reads (first ${rows.length})</h3>${tableHtml}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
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
  };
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

  for await (const line of streamLines(file, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
    signal,
  })) {
    if (hasBinaryBytes(line)) return null;
    linesScanned += 1;
    if (linesScanned > 4000 && variants.length === 0) break;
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
      truncateText(cols[3] || '.', 20),
      truncateText(cols[4] || '.', 20),
      cols[5] || '.',
      truncateText(cols[6] || '.', 20),
    ]);
  }

  if (!sawChromHeader && !fileformat && !variants.length) return null;

  const annotationLabel = hasCsq && hasAnn
    ? 'VEP (CSQ) + SnpEff (ANN)'
    : hasCsq
      ? 'VEP (CSQ)'
      : hasAnn
        ? 'SnpEff (ANN)'
        : 'None detected';
  const gzTag = isGzipName(file.name) ? ' (.gz)' : '';

  const cards = [
    { label: 'File', value: file.name || 'variants.vcf' },
    { label: 'Format', value: `${fileformat || 'VCF'}${gzTag}` },
    { label: 'Size', value: formatBytes(file.size) },
    { label: 'Samples', value: String(sampleCount) },
    { label: 'Annotation', value: annotationLabel },
    { label: 'Contigs seen', value: formatContigSummary(contigsSeen) },
    ...extraCards,
  ];
  const tableHtml = variants.length
    ? `<h3>Preview Variants (first ${variants.length})</h3>${renderDataTable(
      ['CHROM', 'POS', 'ID', 'REF', 'ALT', 'QUAL', 'FILTER'],
      variants,
      { numericColumns: new Set([1, 5]) },
    )}`
    : '<p class="nd-hint">Header parsed; no variant rows found in preview head.</p>';
  const html = `${renderStatCards(cards)}${tableHtml}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: `${file.name} · ${variants.length}${hasMore ? '+' : ''} preview variants · ${sampleCount} sample(s)`,
    secondaryText: `${metaLines} meta headers · ${annotationLabel} · ${formatBytes(file.size)}`,
    format: fileformat || 'VCF',
    summary: {
      metaLines,
      sampleCount,
      hasCsq,
      hasAnn,
      previewVariants: variants.length,
      contigsSeen: [...contigsSeen],
    },
  };
}

async function previewTable(file, { actionLabel, missingNote, extraCards, signal }) {
  const parsed = await previewDelimitedFile(file, { maxRows: 12, maxCols: 12, signal });
  if (!parsed) return null;
  const gzTag = isGzipName(file.name) ? ' (.gz)' : '';
  const colNote = parsed.hiddenCols > 0 ? ` (+${parsed.hiddenCols} more)` : '';
  const cards = [
    { label: 'File', value: file.name || 'table.tsv' },
    { label: 'Format', value: `${parsed.formatLabel}${gzTag}` },
    { label: 'Columns', value: `${parsed.totalCols}${colNote}` },
    { label: 'Preview rows', value: `${parsed.rows.length}${parsed.hasMore ? '+' : ''}` },
    { label: 'Size', value: formatBytes(file.size) },
    ...extraCards,
  ];
  const tableHtml = renderDataTable(parsed.displayHeaders, parsed.rows, {
    numericColumns: parsed.numericColumns,
  });
  const html = `${renderStatCards(cards)}<h3>Table Preview (first ${parsed.rows.length} rows${colNote})</h3>${tableHtml}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: `${file.name} · ${parsed.totalCols} columns · ${parsed.rows.length}${parsed.hasMore ? '+' : ''} rows previewed`,
    secondaryText: `${parsed.formatLabel}${gzTag} · ${formatBytes(file.size)}`,
    format: parsed.formatLabel,
    summary: {
      columns: parsed.totalCols,
      previewRows: parsed.rows.length,
      delimiter: parsed.delimiter,
      hiddenCols: parsed.hiddenCols,
    },
  };
}

async function previewCountsDesign(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, signal }) {
  const countsFile = primaryFiles[0] ?? null;
  const designFile = secondaryFiles[0] ?? null;
  const totalBytes = [...primaryFiles, ...secondaryFiles].reduce((s, f) => s + (Number(f.size) || 0), 0);
  const counts = countsFile ? await previewDelimitedFile(countsFile, { maxRows: 10, maxCols: 8, signal }) : null;
  const design = designFile ? await previewDelimitedFile(designFile, { maxRows: 12, maxCols: 10, signal }) : null;
  if (!counts && !design) return null;

  const colValue = counts
    ? `${counts.totalCols} (${Math.max(0, counts.totalCols - 1)} samples)`
    : `${design.totalCols}`;
  const cards = [
    { label: 'Counts file', value: countsFile ? countsFile.name : 'Not attached' },
    { label: 'Design / metadata', value: designFile ? designFile.name : 'Optional / not attached' },
    { label: 'Columns', value: colValue },
    { label: 'Size', value: formatBytes(totalBytes) },
    ...extraCards,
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

  const html = `${renderStatCards(cards)}${sections.join('')}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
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
  };
}

async function previewSpatial(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, signal }) {
  const coordFile = primaryFiles[0] ?? null;
  const exprFile = secondaryFiles[0] ?? null;
  const totalBytes = [...primaryFiles, ...secondaryFiles].reduce((s, f) => s + (Number(f.size) || 0), 0);
  const coords = coordFile ? await previewDelimitedFile(coordFile, { maxRows: 10, maxCols: 10, signal }) : null;
  const expr = exprFile ? await previewDelimitedFile(exprFile, { maxRows: 8, maxCols: 8, signal }) : null;
  if (!coords && !expr) return null;

  const cards = [
    { label: 'Coordinates', value: coordFile ? coordFile.name : 'Not attached' },
    { label: 'Expression', value: exprFile ? exprFile.name : 'Optional' },
    { label: 'Total size', value: formatBytes(totalBytes) },
    ...extraCards,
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

  const html = `${renderStatCards(cards)}${sections.join('')}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: coordFile ? `${coordFile.name} · ${coords ? `${coords.totalCols} cols` : 'staged'}` : exprFile.name,
    secondaryText: exprFile ? `Expression: ${exprFile.name} · ${formatBytes(totalBytes)}` : formatBytes(totalBytes),
    format: 'Spatial',
    summary: {
      coordCols: coords?.totalCols ?? 0,
      exprCols: expr?.totalCols ?? 0,
      totalBytes,
    },
  };
}

async function readIntervalHead(file, { maxRows = 10, signal } = {}) {
  const sampleLines = [];
  let hasMore = false;
  for await (const raw of streamLines(file, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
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
  if (!sampleLines.length) return null;

  const detected = detectTrackFormat(file.name, sampleLines.join('\n'));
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
      numericColumns: new Set([1]),
      contigs,
      hasMore,
    };
  }

  if (detected === 'gff') {
    const rows = [];
    for (const line of sampleLines) {
      const cols = line.split('\t');
      if (cols.length < 9) continue;
      const start = Number.parseInt(cols[3], 10);
      const end = Number.parseInt(cols[4], 10);
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
      contigs.add(cols[0]);
      rows.push([cols[0], cols[2], start.toLocaleString(), end.toLocaleString(), cols[6] || '.', truncateText(cols[8], 40)]);
    }
    if (!rows.length) return null;
    return {
      format: 'GFF3',
      headers: ['Chrom', 'Type', 'Start', 'End', 'Strand', 'Attributes'],
      rows,
      numericColumns: new Set([2, 3]),
      contigs,
      hasMore,
    };
  }

  if (detected === 'bedgraph') {
    const rows = [];
    for (const line of sampleLines) {
      const cols = line.split(/\s+/);
      if (cols.length < 4) continue;
      const start = Number.parseInt(cols[1], 10);
      const end = Number.parseInt(cols[2], 10);
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
      contigs.add(cols[0]);
      rows.push([cols[0], start.toLocaleString(), end.toLocaleString(), cols[3]]);
    }
    if (!rows.length) return null;
    return {
      format: 'bedGraph',
      headers: ['Chrom', 'Start', 'End', 'Value'],
      rows,
      numericColumns: new Set([1, 2, 3]),
      contigs,
      hasMore,
    };
  }

  const rows = [];
  for (const line of sampleLines) {
    const cols = line.includes('\t') ? line.split('\t') : line.split(/\s+/);
    if (cols.length < 3) continue;
    const start = Number.parseInt(cols[1], 10);
    const end = Number.parseInt(cols[2], 10);
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
    contigs.add(cols[0]);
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
    numericColumns: new Set([1, 2, 4]),
    contigs,
    hasMore,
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
  const cards = [
    { label: 'Track A', value: fileA ? fileA.name : 'Not attached' },
    { label: 'Track B', value: fileB ? fileB.name : 'Optional' },
    { label: 'Format', value: formats || 'BED' },
    { label: 'Contigs seen', value: formatContigSummary(contigs) },
    ...extraCards,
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

  const html = `${renderStatCards(cards)}${sections.join('')}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: `${fileA ? fileA.name : fileB.name} · ${formats}`,
    secondaryText: `Contigs: ${formatContigSummary(contigs)}`,
    format: formats || 'BED',
    summary: {
      contigsSeen: [...contigs],
      trackARows: trackA?.rows.length ?? 0,
      trackBRows: trackB?.rows.length ?? 0,
    },
  };
}

async function previewTracks(allFiles, { actionLabel, missingNote, extraCards, signal }) {
  if (!allFiles.length) return null;
  const totalBytes = allFiles.reduce((s, f) => s + (Number(f.size) || 0), 0);
  const trackRows = [];
  const contigRows = [];
  const featureRows = [];
  const formatsSeen = new Set();
  const contigNames = new Set();

  for (const file of allFiles) {
    signal?.throwIfAborted();
    const fmt = detectFileFormatLabel(file.name);
    formatsSeen.add(fmt);
    let summary = 'Staged';

    try {
      if (fmt === 'BigWig') {
        const hdr = await parseBigWigHeader(file, { signal });
        summary = `${hdr.chroms.length} contig(s)`;
        for (const chrom of hdr.chroms) {
          contigNames.add(chrom);
          if (contigRows.length < 15) {
            contigRows.push([chrom, (hdr.chromBounds[chrom] || 0).toLocaleString(), file.name]);
          }
        }
      } else if (fmt === 'BAM') {
        const hdr = await parseBamHeader(file, { signal });
        summary = `${hdr.refs.length} @SQ contig(s)`;
        for (const ref of hdr.refs) {
          contigNames.add(ref.name);
          if (contigRows.length < 15) {
            contigRows.push([ref.name, ref.length.toLocaleString(), file.name]);
          }
        }
      } else if (fmt === 'BAI' || fmt === 'Tabix index') {
        summary = 'Companion binary index';
      } else if (fmt === 'Tabix VCF') {
        let entries = [];
        try {
          const bounds = await parseVcfContigLengths(file, { signal });
          entries = Object.entries(bounds);
        } catch {
          // Non-BGZF gzip VCF: read header contigs via bounded streamLines
          let scanned = 0;
          for await (const line of streamLines(file, {
            chunkBytes: PREVIEW_CHUNK_BYTES,
            maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
            signal,
          })) {
            scanned += 1;
            if (scanned > 500 || (line.length > 0 && !line.startsWith('#'))) break;
            if (line.startsWith('##contig=<')) {
              const idM = /\bID=([^,>]+)/.exec(line);
              const lenM = /\blength=(\d+)/.exec(line);
              if (idM && lenM) {
                const len = Number.parseInt(lenM[1], 10);
                if (Number.isSafeInteger(len) && len > 0) entries.push([idM[1], len]);
              }
            }
          }
        }
        summary = entries.length ? `${entries.length} contig(s) in header` : 'Compressed VCF header';
        for (const [chrom, len] of entries) {
          contigNames.add(chrom);
          if (contigRows.length < 15) {
            contigRows.push([chrom, len.toLocaleString(), file.name]);
          }
        }
      } else if (fmt === 'VCF') {
        let seenVars = 0;
        for await (const line of streamLines(file, {
          chunkBytes: PREVIEW_CHUNK_BYTES,
          maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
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
            featureRows.push([file.name, cols[0], pos.toLocaleString(), (pos + (cols[3]?.length || 1) - 1).toLocaleString(), `${cols[3]}>${cols[4]}`]);
          }
          if (seenVars >= 10) break;
        }
        summary = `${seenVars} preview variant(s)`;
      } else if (fmt === 'FASTA') {
        let contigs = 0;
        for await (const line of streamLines(file, {
          chunkBytes: PREVIEW_CHUNK_BYTES,
          maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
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
        summary = `${contigs} contig header(s) seen`;
      } else {
        const head = await readIntervalHead(file, { maxRows: 10, signal });
        if (head) {
          summary = `${head.rows.length}${head.hasMore ? '+' : ''} feature(s)`;
          for (const c of head.contigs) contigNames.add(c);
          for (const r of head.rows) {
            if (featureRows.length >= 10) break;
            if (head.format === 'GFF3') {
              featureRows.push([file.name, r[0], r[2], r[3], r[1]]);
            } else {
              featureRows.push([file.name, r[0], r[1], r[2], r[3] || head.format]);
            }
          }
        }
      }
    } catch {
      summary = 'Header unreadable';
    }

    trackRows.push([file.name, fmt, formatBytes(file.size), summary]);
  }

  const cards = [
    { label: 'Tracks staged', value: String(allFiles.length) },
    { label: 'Formats', value: [...formatsSeen].join(', ') },
    { label: 'Contigs', value: contigNames.size ? formatContigSummary(contigNames) : '—' },
    { label: 'Total size', value: formatBytes(totalBytes) },
    ...extraCards,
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

  const html = `${renderStatCards(cards)}${sections.join('')}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: `${allFiles.length} track file(s) staged · ${[...formatsSeen].join(' + ')}`,
    secondaryText: contigNames.size ? `${contigNames.size} contig(s) · ${formatBytes(totalBytes)}` : formatBytes(totalBytes),
    format: [...formatsSeen].join(' + '),
    summary: {
      trackCount: allFiles.length,
      formats: [...formatsSeen],
      contigs: [...contigNames],
      totalBytes,
    },
  };
}

async function previewBam(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, signal }) {
  const all = [...primaryFiles, ...secondaryFiles];
  const bamFile = all.find((f) => /\.bam$/i.test(f.name || '')) ?? null;
  const baiFile = all.find((f) => /\.bai$/i.test(f.name || '')) ?? null;
  const bedFile = all.find((f) => /\.(?:bed|gff3?|gtf|narrowpeak|broadpeak)(?:\.gz)?$/i.test(f.name || '')) ?? null;

  let bamHeader = null;
  if (bamFile) {
    try {
      bamHeader = await parseBamHeader(bamFile, { signal });
    } catch {
      bamHeader = null;
    }
  }
  const targets = bedFile ? await readIntervalHead(bedFile, { maxRows: 10, signal }) : null;
  if (!bamHeader && !targets) return null;

  const cards = [
    { label: 'BAM file', value: bamFile ? bamFile.name : 'Not attached' },
    { label: 'Index (.bai)', value: baiFile ? baiFile.name : 'Optional' },
    { label: 'BED targets', value: bedFile ? bedFile.name : 'Whole BAM' },
    { label: 'Contigs', value: bamHeader ? String(bamHeader.refs.length) : '—' },
    ...extraCards,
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

  const html = `${renderStatCards(cards)}${sections.join('')}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: bamFile
      ? `${bamFile.name} · ${bamHeader ? `${bamHeader.refs.length} contigs` : 'BAM staged'}`
      : `${bedFile.name} · target intervals staged`,
    secondaryText: [baiFile ? 'Indexed (.bai)' : 'No .bai', bedFile ? `Targets: ${bedFile.name}` : null].filter(Boolean).join(' · '),
    format: 'BAM',
    summary: {
      contigCount: bamHeader?.refs.length ?? 0,
      hasIndex: Boolean(baiFile),
      hasTargets: Boolean(bedFile),
    },
  };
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
  for await (const line of streamLines(file, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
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
  return null;
}

async function readHeadList(file, { maxItems = 10, signal } = {}) {
  const items = [];
  for await (const line of streamLines(file, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
    signal,
  })) {
    if (hasBinaryBytes(line)) return [];
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    items.push(t.split('\t').map((c) => c.trim()));
    if (items.length >= maxItems) break;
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
  const tableEntry = classified.find((e) => e.role === 'embedding' || e.role === 'clusters' || e.role === 'table');

  const mtxDims = mtxEntry ? await readMatrixMarketHeader(mtxEntry.file, { signal }).catch(() => null) : null;
  const sampleFeatures = featuresEntry ? await readHeadList(featuresEntry.file, { maxItems: 10, signal }).catch(() => []) : [];
  const sampleBarcodes = barcodesEntry ? await readHeadList(barcodesEntry.file, { maxItems: 10, signal }).catch(() => []) : [];
  const tablePreview = !mtxDims && tableEntry
    ? await previewDelimitedFile(tableEntry.file, { maxRows: 10, maxCols: 10, signal }).catch(() => null)
    : null;

  const dimsLabel = mtxDims
    ? `${mtxDims.nGenes.toLocaleString()} × ${mtxDims.nCells.toLocaleString()}`
    : tablePreview
      ? `${tablePreview.rows.length}${tablePreview.hasMore ? '+' : ''} × ${tablePreview.totalCols}`
      : '—';

  const cards = [
    { label: 'Files staged', value: String(allFiles.length) },
    { label: 'Genes × Cells', value: dimsLabel },
    { label: 'Non-zero entries', value: mtxDims ? mtxDims.nnz.toLocaleString() : '—' },
    { label: 'Total size', value: formatBytes(totalBytes) },
    ...extraCards,
  ];

  const bundleTable = renderDataTable(
    ['File', 'Role', 'Size'],
    classified.map((e) => [e.file.name, SC_ROLE_LABELS[e.role] || 'File', formatBytes(e.file.size)]),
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

  const html = `${renderStatCards(cards)}${sections.join('')}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: mtxDims
      ? `${mtxDims.nGenes.toLocaleString()} genes × ${mtxDims.nCells.toLocaleString()} cells staged`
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
      totalBytes,
    },
  };
}

async function previewPaf(file, { actionLabel, missingNote, extraCards, signal }) {
  const blocks = [];
  const queryContigs = new Set();
  const targetContigs = new Set();
  let hasMore = false;

  for await (const raw of streamLines(file, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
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

  if (!blocks.length) return null;
  const gzTag = isGzipName(file.name) ? ' (.gz)' : '';
  const cards = [
    { label: 'File', value: file.name || 'alignments.paf' },
    { label: 'Format', value: `PAF${gzTag}` },
    { label: 'Size', value: formatBytes(file.size) },
    { label: 'Sampled blocks', value: `${blocks.length}${hasMore ? '+' : ''}` },
    { label: 'Query contigs', value: String(queryContigs.size) },
    { label: 'Target contigs', value: String(targetContigs.size) },
    ...extraCards,
  ];
  const tableHtml = renderDataTable(
    ['Query', 'Q range', 'Strand', 'Target', 'T range', 'Matches / Block', 'MAPQ'],
    blocks,
    { numericColumns: new Set([5, 6]) },
  );
  const html = `${renderStatCards(cards)}<h3>Preview Alignment Blocks (first ${blocks.length})</h3>${tableHtml}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: `${file.name} · ${blocks.length}${hasMore ? '+' : ''} alignment blocks previewed`,
    secondaryText: `${targetContigs.size} target × ${queryContigs.size} query contigs seen · ${formatBytes(file.size)}`,
    format: 'PAF',
    summary: {
      sampledBlocks: blocks.length,
      queryContigs: queryContigs.size,
      targetContigs: targetContigs.size,
    },
  };
}

async function readReferenceSummary(refFile, { signal } = {}) {
  if (!refFile) return null;
  if ((Number(refFile.size) || 0) <= MAX_GENBANK_BYTES) {
    const text = await readBoundedText(refFile, { maxDecompressedBytes: MAX_GENBANK_BYTES, signal });
    if (hasBinaryBytes(text)) return null;
    const record = parseSequenceRecord(text);
    const gc = computeGcPercent(record.sequence);
    return {
      name: record.name,
      format: record.format === 'genbank' ? 'GenBank' : 'FASTA',
      length: record.length,
      topology: record.topology,
      gcPercent: gc,
      features: record.features,
      featureCount: record.features.length,
      contigs: null,
    };
  }
  const contigs = [];
  for await (const line of streamLines(refFile, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
    signal,
  })) {
    if (hasBinaryBytes(line)) return null;
    if (line.startsWith('>')) {
      const header = line.slice(1).trim();
      const name = header.split(/\s+/)[0] || `contig_${contigs.length + 1}`;
      contigs.push({ name, description: header });
      if (contigs.length >= 12) break;
    }
  }
  if (!contigs.length) return null;
  return {
    name: contigs[0].name,
    format: 'FASTA',
    length: null,
    topology: 'linear',
    gcPercent: null,
    features: [],
    featureCount: 0,
    contigs,
  };
}

async function readFastaReadsHead(file, { maxReads = 10, signal } = {}) {
  const reads = [];
  let cur = null;
  let lines = 0;
  for await (const raw of streamLines(file, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
    signal,
  })) {
    if (hasBinaryBytes(raw)) return [];
    lines += 1;
    const t = raw.trim();
    if (!t) continue;
    if (t.startsWith('>')) {
      if (cur) reads.push(cur);
      if (reads.length >= maxReads) {
        cur = null;
        break;
      }
      cur = { id: t.slice(1).trim().split(/\s+/)[0] || `seq_${reads.length + 1}`, seq: '' };
    } else if (cur) {
      if (cur.seq.length < 4000) cur.seq += t.replace(/[^A-Za-z]/g, '').toUpperCase();
    } else {
      return [];
    }
    if (lines > 200) break;
  }
  if (cur && reads.length < maxReads) reads.push(cur);
  return reads;
}

async function previewReadsRef(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, signal }) {
  const refFile = secondaryFiles[0] ?? null;
  const allFiles = [...primaryFiles, ...secondaryFiles];
  const totalBytes = allFiles.reduce((s, f) => s + (Number(f.size) || 0), 0);

  let readRows = [];
  let readFormat = primaryFiles.length ? detectFileFormatLabel(primaryFiles[0].name) : 'None';
  if (primaryFiles.length) {
    const firstRead = primaryFiles[0];
    try {
      if (/\.ab1$/i.test(firstRead.name || '') && (Number(firstRead.size) || 0) <= MAX_AB1_BYTES) {
        const ab1 = parseAb1(await firstRead.arrayBuffer());
        readFormat = 'AB1';
        readRows = [[
          ab1.sampleName || firstRead.name,
          ab1.sequence.length.toLocaleString(),
          computeGcPercent(ab1.sequence).toFixed(1),
          truncateText(ab1.sequence, 48),
        ]];
      } else if (/\.(?:fastq|fq)(?:\.gz)?$/i.test(firstRead.name || '')) {
        let buf = [];
        for await (const line of streamLines(firstRead, {
          chunkBytes: PREVIEW_CHUNK_BYTES,
          maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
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
              computeGcPercent(seq).toFixed(1),
              truncateText(seq, 44),
            ]);
            if (readRows.length >= 8) break;
          }
        }
      } else {
        const fastaReads = await readFastaReadsHead(firstRead, { maxReads: 8, signal });
        if (fastaReads.length) {
          readFormat = 'FASTA';
          readRows = fastaReads.map((r) => [
            truncateText(r.id, 28),
            r.seq.length.toLocaleString(),
            computeGcPercent(r.seq).toFixed(1),
            truncateText(r.seq, 44),
          ]);
        }
      }
    } catch {
      readRows = [];
    }
  }

  let refInfo = null;
  if (refFile) {
    try {
      refInfo = await readReferenceSummary(refFile, { signal });
    } catch {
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

  const cards = [
    { label: 'Read files', value: primaryFiles.length ? `${primaryFiles.length} (${readFormat})` : 'Not attached' },
    { label: 'Reference', value: refInfo ? refInfo.name : (refFile ? refFile.name : 'Not attached') },
    { label: 'Ref length', value: refInfo?.length ? `${refInfo.length.toLocaleString()} bp (${refInfo.topology})` : '—' },
    { label: 'Ref features', value: refInfo ? String(refInfo.featureCount) : '—' },
    { label: 'Total size', value: formatBytes(totalBytes) },
    ...extraCards,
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
  } else if (refInfo?.contigs?.length) {
    sections.push(
      `<h3>Reference Contigs (first ${refInfo.contigs.length})</h3>`
      + renderDataTable(['Contig', 'Description'], refInfo.contigs.map((c) => [c.name, truncateText(c.description, 52)])),
    );
  }

  const html = `${renderStatCards(cards)}${sections.join('')}${renderHintHtml(actionLabel, autoMissing)}`;
  return {
    html,
    primaryText: primaryFiles.length
      ? `${primaryFiles.map((f) => f.name).join(', ')}${refInfo ? ` → ${refInfo.name}` : ''}`
      : `Reference: ${refInfo ? refInfo.name : refFile.name}`,
    secondaryText: refInfo?.length
      ? `Ref ${refInfo.length.toLocaleString()} bp (${refInfo.topology}) · ${refInfo.featureCount} features`
      : formatBytes(totalBytes),
    format: `${readFormat}${refInfo ? ` + ${refInfo.format}` : ''}`,
    summary: {
      readFileCount: primaryFiles.length,
      referenceName: refInfo?.name ?? null,
      referenceLength: refInfo?.length ?? null,
      featureCount: refInfo?.featureCount ?? 0,
    },
  };
}

async function previewGenbank(file, { actionLabel, missingNote, extraCards, signal }) {
  const info = await readReferenceSummary(file, { signal });
  if (!info) return null;

  const cards = [
    { label: 'Construct', value: info.name },
    { label: 'Format', value: info.format },
    { label: 'Length', value: info.length !== null ? `${info.length.toLocaleString()} bp` : 'Multi-FASTA' },
    { label: 'Topology', value: info.topology },
    { label: 'GC content', value: info.gcPercent !== null ? `${info.gcPercent.toFixed(1)}%` : '—' },
    { label: 'Features', value: String(info.featureCount) },
    ...extraCards,
  ];

  let tableSection = '';
  if (info.features.length) {
    const shown = info.features.slice(0, 12);
    tableSection = `<h3>Annotated Features (${shown.length} of ${info.features.length})</h3>`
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
  } else if (info.contigs?.length) {
    tableSection = `<h3>FASTA Contigs (first ${info.contigs.length})</h3>`
      + renderDataTable(['Contig', 'Description'], info.contigs.map((c) => [c.name, truncateText(c.description, 52)]));
  } else if (info.format === 'FASTA') {
    const fastaContigs = await readFastaReadsHead(file, { maxReads: 12, signal }).catch(() => []);
    if (fastaContigs.length) {
      tableSection = `<h3>Sequences (first ${fastaContigs.length})</h3>`
        + renderDataTable(
          ['Sequence ID', 'Length (bp)', 'GC %', 'Preview'],
          fastaContigs.map((c) => [c.id, c.seq.length.toLocaleString(), computeGcPercent(c.seq).toFixed(1), truncateText(c.seq, 44)]),
          { numericColumns: new Set([1, 2]) },
        );
    }
  }

  const html = `${renderStatCards(cards)}${tableSection}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: `${info.name} · ${info.length !== null ? `${info.length.toLocaleString()} bp` : info.format} (${info.topology})`,
    secondaryText: `${info.gcPercent !== null ? `GC ${info.gcPercent.toFixed(1)}% · ` : ''}${info.featureCount} features · ${formatBytes(file.size)}`,
    format: info.format,
    summary: {
      name: info.name,
      length: info.length,
      topology: info.topology,
      gcPercent: info.gcPercent !== null ? Number(info.gcPercent.toFixed(2)) : null,
      featureCount: info.featureCount,
    },
  };
}

async function previewAb1(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, signal }) {
  const all = [...primaryFiles, ...secondaryFiles];
  const ab1File = all.find((f) => /\.ab1$/i.test(f.name || '')) ?? primaryFiles[0];
  const refFile = secondaryFiles[0] ?? all.find((f) => f !== ab1File) ?? null;
  if (!ab1File || (Number(ab1File.size) || 0) > MAX_AB1_BYTES) return null;

  const buf = await ab1File.arrayBuffer();
  signal?.throwIfAborted();
  const ab1 = parseAb1(buf);

  let meanQ = null;
  if (ab1.hasQualities && ab1.qualities.length) {
    let sum = 0;
    for (let i = 0; i < ab1.qualities.length; i++) sum += ab1.qualities[i];
    meanQ = sum / ab1.qualities.length;
  }
  const gc = computeGcPercent(ab1.sequence);
  const cards = [
    { label: 'Sample', value: ab1.sampleName || ab1File.name },
    { label: 'Format', value: `ABIF v${ab1.version} (${ab1.channelOrder})` },
    { label: 'Called bases', value: `${ab1.sequence.length.toLocaleString()} bp` },
    { label: 'Trace points', value: ab1.traceLength.toLocaleString() },
    { label: 'Mean quality', value: meanQ !== null ? `Q${meanQ.toFixed(1)}` : 'Unavailable' },
    { label: 'Reference', value: refFile ? refFile.name : 'Optional' },
    ...extraCards,
  ];

  const chunkSize = 50;
  const rows = [];
  for (let start = 0; start < ab1.sequence.length && rows.length < 10; start += chunkSize) {
    const end = Math.min(ab1.sequence.length, start + chunkSize);
    let qText = '—';
    if (ab1.hasQualities && ab1.qualities.length >= end) {
      let s = 0;
      for (let k = start; k < end; k++) s += ab1.qualities[k];
      qText = `Q${(s / (end - start)).toFixed(1)}`;
    }
    rows.push([`${start + 1}–${end}`, qText, ab1.sequence.slice(start, end)]);
  }
  const tableHtml = renderDataTable(['Bases', 'Mean Q', 'Called sequence'], rows, { numericColumns: new Set([1]) });
  const html = `${renderStatCards(cards)}<h3>Called Base Preview</h3>${tableHtml}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: `${ab1.sampleName || ab1File.name} · ${ab1.sequence.length} bp · GC ${gc.toFixed(1)}%`,
    secondaryText: `${meanQ !== null ? `Mean Q${meanQ.toFixed(1)}` : 'No PCON Q'}${refFile ? ` · Ref: ${refFile.name}` : ''}`,
    format: 'AB1',
    summary: {
      sampleName: ab1.sampleName,
      baseCount: ab1.sequence.length,
      traceLength: ab1.traceLength,
      meanQuality: meanQ !== null ? Number(meanQ.toFixed(2)) : null,
      hasReference: Boolean(refFile),
    },
  };
}

async function previewNewick(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, signal }) {
  const treeFile = primaryFiles[0] ?? null;
  const metaFile = secondaryFiles[0] ?? null;
  const totalBytes = [...primaryFiles, ...secondaryFiles].reduce((s, f) => s + (Number(f.size) || 0), 0);

  let parsed = null;
  if (treeFile && (Number(treeFile.size) || 0) <= MAX_VIEWER_PREVIEW_BYTES) {
    const text = await readBoundedText(treeFile, { maxDecompressedBytes: MAX_VIEWER_PREVIEW_BYTES, signal });
    if (!hasBinaryBytes(text)) {
      parsed = parseNewick(text);
    }
  }
  const metaPreview = metaFile ? await previewDelimitedFile(metaFile, { maxRows: 10, maxCols: 8, signal }) : null;
  if (!parsed && !metaPreview) return null;

  const cards = [
    { label: 'Tree file', value: treeFile ? treeFile.name : 'Not attached' },
    { label: 'Tips (taxa)', value: parsed ? parsed.tipCount.toLocaleString() : '—' },
    { label: 'Total nodes', value: parsed ? parsed.nodeCount.toLocaleString() : '—' },
    { label: 'Branch lengths', value: parsed ? (parsed.hasBranchLengths ? 'Present' : 'Cladogram') : '—' },
    { label: 'Metadata', value: metaFile ? metaFile.name : 'Optional' },
    { label: 'Size', value: formatBytes(totalBytes) },
    ...extraCards,
  ];

  const sections = [];
  if (parsed) {
    const shownTips = parsed.tips.slice(0, 12);
    sections.push(
      `<h3>Sample Taxa (${shownTips.length} of ${parsed.tipCount})</h3>`
      + renderDataTable(['#', 'Taxon'], shownTips.map((name, i) => [String(i + 1), name || '(unnamed)']), { numericColumns: new Set([0]) }),
    );
  }
  if (metaPreview) {
    sections.push(
      `<h3>Tip Metadata Preview (${escapeHtml(metaFile.name)})</h3>`
      + renderDataTable(metaPreview.displayHeaders, metaPreview.rows, { numericColumns: metaPreview.numericColumns }),
    );
  }

  const html = `${renderStatCards(cards)}${sections.join('')}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: parsed ? `${treeFile.name} · ${parsed.tipCount} taxa` : `${metaFile.name} · metadata staged`,
    secondaryText: parsed
      ? `${parsed.hasBranchLengths ? 'Branch lengths present' : 'Cladogram'}${metaFile ? ` · Meta: ${metaFile.name}` : ''}`
      : formatBytes(totalBytes),
    format: 'Newick',
    summary: {
      tipCount: parsed?.tipCount ?? 0,
      nodeCount: parsed?.nodeCount ?? 0,
      hasBranchLengths: parsed?.hasBranchLengths ?? false,
      hasMetadata: Boolean(metaFile),
    },
  };
}

async function previewMsa(file, { actionLabel, missingNote, extraCards, signal }) {
  const lines = [];
  for await (const raw of streamLines(file, {
    chunkBytes: PREVIEW_CHUNK_BYTES,
    maxDecompressedBytes: PREVIEW_MAX_DECOMPRESSED_BYTES,
    signal,
  })) {
    if (hasBinaryBytes(raw)) return null;
    if (raw.trim()) lines.push(raw);
    if (lines.length >= 60) break;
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
  const cards = [
    { label: 'File', value: file.name || 'alignment.afa' },
    { label: 'Format', value: format },
    { label: 'Sampled seqs', value: String(seqs.length) },
    { label: 'Sampled cols', value: String(seqs[0].seq.length) },
    { label: 'Size', value: formatBytes(file.size) },
    ...extraCards,
  ];
  const tableHtml = renderDataTable(
    ['Sequence ID', 'Sampled len', 'Alignment preview'],
    seqs.map((s) => [truncateText(s.id, 28), String(s.seq.length), truncateText(s.seq, 48)]),
    { numericColumns: new Set([1]) },
  );
  const html = `${renderStatCards(cards)}<h3>Alignment Head (first ${seqs.length} sequences)</h3>${tableHtml}${renderHintHtml(actionLabel, missingNote)}`;
  return {
    html,
    primaryText: `${file.name} · ${format} · ${seqs.length} sequences sampled`,
    secondaryText: `${formatBytes(file.size)}`,
    format,
    summary: { sampledSequences: seqs.length, format },
  };
}

/**
 * Build a bounded, never-throwing HTML preview for any staged genomics input file(s).
 */
export async function buildInputPreview(
  files,
  {
    kind = 'auto',
    actionLabel = 'Run',
    secondaryFiles = [],
    extraCards = [],
    missingNote = '',
    signal,
  } = {},
) {
  const primary = normalizeFileList(files);
  const secondary = normalizeFileList(secondaryFiles);
  const allFiles = [...primary, ...secondary];
  if (!allFiles.length) {
    return { html: '', primaryText: '', secondaryText: '', format: 'empty', summary: {} };
  }

  const opts = { actionLabel, missingNote, extraCards, signal };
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
 * Lightweight direct-render viewer preview for fast pure viewer apps when total input <= 2 MB.
 * Returns null if files exceed size cap, require indexed binary queries, or fail to parse.
 */
export async function buildViewerPreview(kind, files, { signal, region = '' } = {}) {
  const list = normalizeFileList(files);
  if (!list.length) return null;
  const totalBytes = list.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  if (totalBytes > MAX_VIEWER_PREVIEW_BYTES) return null;

  try {
    signal?.throwIfAborted();
    if (kind === 'plasmid-map') {
      const text = await readBoundedText(list[0], { maxDecompressedBytes: MAX_VIEWER_PREVIEW_BYTES * 2, signal });
      const record = parseSequenceRecord(text);
      const gcPercent = computeGcPercent(record.sequence);
      return { kind: 'plasmid-map', record, gcPercent, orfs: [], restrictionSites: [] };
    }
    if (kind === 'sanger-trace') {
      const ab1File = list.find((f) => /\.ab1$/i.test(f.name || '')) ?? list[0];
      const buf = await ab1File.arrayBuffer();
      signal?.throwIfAborted();
      const ab1 = parseAb1(buf);
      return { kind: 'sanger-trace', ab1 };
    }
    if (kind === 'tree-view') {
      const result = await analyzeTree(list[0], { metadataFile: list[1] ?? null, rooting: 'as-is', signal });
      return { kind: 'tree-view', result };
    }
    if (kind === 'seq-align') {
      const result = await analyzeMsaFile(list[0], { alphabet: 'auto', signal });
      return { kind: 'seq-align', result };
    }
    if (kind === 'genome-tracks') {
      if (list.some((f) => isBinaryTrackName(f.name) || /\.vcf$/i.test(f.name || ''))) {
        return null;
      }
      const tracks = [];
      const chromBounds = Object.create(null);
      const chromOrder = [];
      for (const file of list) {
        signal?.throwIfAborted();
        const track = await parseTrackFile(file, { signal });
        tracks.push(track);
        for (const [chrom, len] of Object.entries(track.chromBounds || {})) {
          if (!(chrom in chromBounds)) chromOrder.push(chrom);
          chromBounds[chrom] = Math.max(chromBounds[chrom] || 0, len);
        }
      }
      if (!chromOrder.length) return null;
      let resolvedRegion = {
        chrom: chromOrder[0],
        start: 0,
        end: Math.max(1, chromBounds[chromOrder[0]] || 1000),
      };
      if (region && String(region).trim()) {
        try {
          const parsed = parseRegionString(region);
          if (parsed) {
            const matchedChrom = chromOrder.find((c) => sameChromName(c, parsed.chrom)) ?? parsed.chrom;
            const bound = chromBounds[matchedChrom] || 1000;
            const start = parsed.start !== null ? Math.max(0, parsed.start) : 0;
            const end = parsed.end !== null ? Math.max(start + 1, parsed.end) : Math.max(start + 1, bound);
            resolvedRegion = { chrom: matchedChrom, start, end };
          }
        } catch {
          // Keep default first-contig span if user typed an incomplete region string.
        }
      }
      return { kind: 'genome-tracks', tracks, chroms: chromOrder, region: resolvedRegion };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Generation-guarded, cancellable controller for immediate staged & parsed input previews.
 */
export function createInputPreviewController({ onUpdate } = {}) {
  let activeGen = 0;
  let activeAbort = null;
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

    const gen = activeGen;
    const controller = new AbortController();
    activeAbort = controller;
    const { signal } = controller;

    const stagedHtml = renderStagedFilesPreviewHtml(allFiles, options);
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
        const [preview, viewerData] = await Promise.all([
          buildInputPreview(primary, { ...options, secondaryFiles: secondary, signal }),
          options.viewerKind
            ? buildViewerPreview(options.viewerKind, allFiles, { signal, region: options.region })
            : Promise.resolve(null),
        ]);
        if (gen !== activeGen || signal.aborted) return null;
        if (activeAbort === controller) activeAbort = null;
        state = {
          status: 'ready',
          html: preview?.html || stagedHtml,
          viewerData: viewerData ?? null,
          primaryText: preview?.primaryText || stagedPrimary,
          secondaryText: preview?.secondaryText || stagedSecondary,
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
    suppress,
    clear,
    cancel,
  };
}
