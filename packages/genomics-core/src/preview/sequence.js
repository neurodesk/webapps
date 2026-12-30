/** GenBank, FASTA reference and reads-to-reference previews. */
import { readBoundedText, streamLines } from '../io.js';
import { escapeHtml, renderDataTable } from '../report.js';
import {
  MAX_VIEWER_PREVIEW_BYTES,
  PREVIEW_CHUNK_BYTES,
  PREVIEW_MAX_DECOMPRESSED_BYTES,
  DEFAULT_MAX_AB1_BYTES,
  isLimitError,
  isAbortError,
  formatBytes,
  truncateText,
  makePreviewResult,
  hasBinaryBytes,
  gcPercentOf,
  detectFileFormatLabel,
} from './shared.js';

function formatFastaLengthCell(rec) {
  return rec.complete
    ? `${rec.length.toLocaleString()} bp`
    : `≥ ${rec.length.toLocaleString()} bp (sampled)`;
}

function formatFastaGcCell(rec) {
  if (rec.complete) return `${rec.gcPercent.toFixed(1)}%`;
  return rec.length > 0 ? `${rec.gcPercent.toFixed(1)}% (sampled)` : '— (sampled)';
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

export async function previewReadsRef(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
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

export async function previewGenbank(file, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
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
