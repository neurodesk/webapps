/** AB1 chromatogram preview. */
import { renderDataTable } from '../report.js';
import { DEFAULT_MAX_AB1_BYTES, makePreviewResult, gcPercentOf } from './shared.js';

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

export async function previewAb1(primaryFiles, secondaryFiles, { actionLabel, missingNote, extraCards, parsers = {}, signal }) {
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
