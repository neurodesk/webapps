/** Mixed genome track preview with bounded indexed headers. */
import { streamLines } from '../io.js';
import { escapeHtml, renderDataTable, truncateAllele } from '../report.js';
import {
  PREVIEW_CHUNK_BYTES,
  PREVIEW_MAX_DECOMPRESSED_BYTES,
  isLimitError,
  normalizeFileList,
  isAbortError,
  formatBytes,
  clampHint,
  makePreviewResult,
  hasBinaryBytes,
  detectFileFormatLabel,
  formatContigSummary,
  INDEXED_PREVIEW_BUDGET_BYTES,
  INDEXED_PREVIEW_MAX_REFS,
} from './shared.js';
import { readIntervalHead } from './intervals.js';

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

export async function previewTracks(allFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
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
