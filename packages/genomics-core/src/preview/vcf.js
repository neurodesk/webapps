/** VCF header and variant head preview. */
import { streamLines } from '../io.js';
import { renderDataTable, truncateAllele } from '../report.js';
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
  formatContigSummary,
} from './shared.js';

export async function previewVcf(file, { actionLabel, missingNote, extraCards, signal }) {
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
