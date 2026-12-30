/** BAM header and target interval preview. */
import { renderDataTable } from '../report.js';
import {
  isLimitError,
  isAbortError,
  makePreviewResult,
  INDEXED_PREVIEW_BUDGET_BYTES,
  INDEXED_PREVIEW_MAX_REFS,
} from './shared.js';
import { readIntervalHead } from './intervals.js';

export async function previewBam(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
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
