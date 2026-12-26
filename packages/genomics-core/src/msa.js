import { readBoundedText } from './io.js';

const MAX_MSA_SEQUENCES = 500;
const MAX_MSA_COLUMNS = 50_000;
const MAX_IDENTITY_MATRIX_SEQS = 120;

const GAP_CHARS = new Set(['-', '.', ' ']);
const DNA_CHARS = new Set(['A', 'C', 'G', 'T', 'U', 'N']);

/** Detect aligned FASTA vs Clustal W/Omega/PROBCONS/MSAProbs/Kalign format. */
export function detectMsaFormat(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) throw new Error('Alignment file is empty.');
  if (lines[0].startsWith('>')) return 'fasta';
  if (
    /^(?:CLUSTAL|MUSCLE|PROBCONS|MSAPROBS|KALIGN|T-COFFEE)\b/i.test(lines[0])
    || /\b(?:multiple sequence alignment|in ClustalW format)\s*$/i.test(lines[0])
  ) {
    return 'clustal';
  }
  throw new Error('Unsupported alignment format. Provide an aligned FASTA (>.afa/.fasta) or Clustal (.aln/.clustal) file.');
}

function parseAlignedFasta(text, { maxSequences, maxColumns }) {
  const lines = String(text ?? '').split(/\r?\n/);
  const sequences = [];
  let cur = null;
  let truncatedSeqs = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('>')) {
      if (cur) sequences.push({ id: cur.id, description: cur.description, seq: cur.chunks.join('') });
      if (sequences.length >= maxSequences) {
        truncatedSeqs = true;
        cur = null;
        break;
      }
      const header = line.slice(1).trim();
      const id = header.split(/\s+/)[0] || `seq_${sequences.length + 1}`;
      cur = { id, description: header, chunks: [] };
      continue;
    }
    if (cur) cur.chunks.push(line.replace(/\s+/g, '').toUpperCase());
  }
  if (cur) sequences.push({ id: cur.id, description: cur.description, seq: cur.chunks.join('') });

  let truncatedCols = false;
  for (const s of sequences) {
    if (s.seq.length > maxColumns) {
      s.seq = s.seq.slice(0, maxColumns);
      truncatedCols = true;
    }
  }
  return { format: 'fasta', sequences, truncatedSeqs, truncatedCols };
}

function parseClustal(text, { maxSequences, maxColumns }) {
  const lines = String(text ?? '').split(/\r?\n/);
  const order = [];
  const map = new Map();
  let truncatedSeqs = false;
  let headerIdx = 0;
  while (headerIdx < lines.length && !lines[headerIdx].trim()) headerIdx += 1;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    // Conservation line starts with spaces or contains only *, :, .
    if (/^\s/.test(raw) && /^[\s*:.]+$/.test(raw)) continue;
    const match = raw.match(/^(\S+)\s+([A-Za-z.\-*]+)(?:\s+\d+)?\s*$/);
    if (!match) continue;
    const [, id, chunk] = match;
    if (!map.has(id)) {
      if (order.length >= maxSequences) {
        truncatedSeqs = true;
        continue;
      }
      order.push(id);
      map.set(id, []);
    }
    map.get(id).push(chunk.toUpperCase());
  }

  let truncatedCols = false;
  const sequences = order.map((id) => {
    let seq = map.get(id).join('');
    if (seq.length > maxColumns) {
      seq = seq.slice(0, maxColumns);
      truncatedCols = true;
    }
    return { id, description: id, seq };
  });
  return { format: 'clustal', sequences, truncatedSeqs, truncatedCols };
}

/**
 * Parse aligned FASTA or Clustal MSA, detect DNA/protein alphabet, compute per-column
 * Shannon conservation, consensus sequence, and pairwise identity matrix.
 */
export function analyzeMsaText(text, {
  alphabet = 'auto',
  consensusThreshold = 0.5,
  maxSequences = MAX_MSA_SEQUENCES,
  maxColumns = MAX_MSA_COLUMNS,
  skipIdentity = false,
} = {}) {
  const format = detectMsaFormat(text);
  const parsed = format === 'clustal'
    ? parseClustal(text, { maxSequences, maxColumns })
    : parseAlignedFasta(text, { maxSequences, maxColumns });

  const { sequences, truncatedSeqs, truncatedCols } = parsed;
  if (sequences.length < 2) {
    throw new Error(`Alignment must contain at least 2 sequences (found ${sequences.length}).`);
  }

  const colCount = sequences[0].seq.length;
  if (colCount === 0) throw new Error('Aligned sequences have zero length.');
  for (let i = 1; i < sequences.length; i++) {
    if (sequences[i].seq.length !== colCount) {
      throw new Error(
        `Unequal aligned sequence lengths: "${sequences[0].id}" has ${colCount} columns, `
        + `but "${sequences[i].id}" has ${sequences[i].seq.length} columns.`,
      );
    }
  }

  const warnings = [];
  if (truncatedSeqs) warnings.push(`Capped alignment at ${maxSequences} sequences.`);
  if (truncatedCols) warnings.push(`Capped alignment at ${maxColumns.toLocaleString()} columns.`);

  // Auto-detect alphabet from non-gap characters.
  let detectedAlphabet = alphabet;
  if (alphabet === 'auto') {
    let nonGap = 0;
    let dnaLike = 0;
    for (const s of sequences) {
      for (let c = 0; c < colCount; c++) {
        const ch = s.seq[c];
        if (GAP_CHARS.has(ch)) continue;
        nonGap += 1;
        if (DNA_CHARS.has(ch)) dnaLike += 1;
      }
    }
    detectedAlphabet = nonGap > 0 && (dnaLike / nonGap) >= 0.9 ? 'dna' : 'protein';
  }

  const alphaSize = detectedAlphabet === 'dna' ? 4 : 20;
  const maxEntropy = Math.log2(alphaSize);
  const threshold = Math.max(0.1, Math.min(1.0, Number(consensusThreshold) || 0.5));
  const nSeqs = sequences.length;

  const columns = new Array(colCount);
  let consensusChars = '';
  let totalConservation = 0;
  let totalGapCount = 0;
  let invariantSites = 0;

  for (let c = 0; c < colCount; c++) {
    const counts = new Map();
    let gaps = 0;
    for (let r = 0; r < nSeqs; r++) {
      const ch = sequences[r].seq[c];
      if (GAP_CHARS.has(ch)) {
        gaps += 1;
      } else {
        counts.set(ch, (counts.get(ch) || 0) + 1);
      }
    }
    totalGapCount += gaps;
    const nonGap = nSeqs - gaps;
    const occupancy = nonGap / nSeqs;

    let modalChar = '-';
    let modalCount = 0;
    let entropy = 0;
    for (const [ch, cnt] of counts.entries()) {
      if (cnt > modalCount || (cnt === modalCount && ch < modalChar)) {
        modalCount = cnt;
        modalChar = ch;
      }
      const p = cnt / nonGap;
      entropy -= p * Math.log2(p);
    }

    const modalFreq = nonGap > 0 ? modalCount / nSeqs : 0;
    const conservation = nonGap > 0 ? Math.max(0, Math.min(1, (1 - entropy / maxEntropy) * occupancy)) : 0;
    totalConservation += conservation;
    if (counts.size === 1 && gaps === 0) invariantSites += 1;

    let consChar = '-';
    if (nonGap > 0 && occupancy >= 0.5) {
      consChar = modalFreq >= threshold ? modalChar : modalChar.toLowerCase();
    }
    consensusChars += consChar;
    columns[c] = {
      position: c + 1,
      consensus: consChar,
      modalChar,
      modalFreq,
      gapFraction: gaps / nSeqs,
      conservation,
    };
  }

  // Per-sequence stats
  const seqStats = sequences.map((s) => {
    let gaps = 0;
    let matchesConsensus = 0;
    let nonGapCols = 0;
    for (let c = 0; c < colCount; c++) {
      const ch = s.seq[c];
      if (GAP_CHARS.has(ch)) {
        gaps += 1;
      } else {
        nonGapCols += 1;
        if (ch === consensusChars[c].toUpperCase()) matchesConsensus += 1;
      }
    }
    return {
      id: s.id,
      length: nonGapCols,
      gapPercent: (gaps / colCount) * 100,
      consensusIdentityPercent: nonGapCols > 0 ? (matchesConsensus / nonGapCols) * 100 : 0,
    };
  });

  // Pairwise identity matrix (capped cleanly for large alignments; skipped in lightweight preview mode)
  let identityComputed = false;
  let meanPairwiseIdentity = null;
  let identityMatrixResult = { ids: [], values: [] };
  if (!skipIdentity) {
    identityComputed = true;
    const matCount = Math.min(nSeqs, MAX_IDENTITY_MATRIX_SEQS);
    if (nSeqs > MAX_IDENTITY_MATRIX_SEQS) {
      warnings.push(`Pairwise identity matrix computed on first ${MAX_IDENTITY_MATRIX_SEQS} of ${nSeqs} sequences.`);
    }
    const identityMatrix = Array.from({ length: matCount }, () => new Array(matCount).fill(100));
    let pairSum = 0;
    let pairCount = 0;
    for (let i = 0; i < matCount; i++) {
      const si = sequences[i].seq;
      for (let j = i + 1; j < matCount; j++) {
        const sj = sequences[j].seq;
        let aligned = 0;
        let matches = 0;
        for (let c = 0; c < colCount; c++) {
          const a = si[c];
          const b = sj[c];
          if (GAP_CHARS.has(a) && GAP_CHARS.has(b)) continue;
          aligned += 1;
          if (a === b) matches += 1;
        }
        const pct = aligned > 0 ? (matches / aligned) * 100 : 0;
        identityMatrix[i][j] = pct;
        identityMatrix[j][i] = pct;
        pairSum += pct;
        pairCount += 1;
      }
    }
    meanPairwiseIdentity = pairCount > 0 ? pairSum / pairCount : 100;
    identityMatrixResult = {
      ids: sequences.slice(0, matCount).map((s) => s.id),
      values: identityMatrix,
    };
  }

  return {
    format,
    alphabet: detectedAlphabet,
    sequenceCount: nSeqs,
    columnCount: colCount,
    truncatedSeqs,
    truncatedCols,
    sequences,
    consensus: consensusChars,
    columns,
    seqStats,
    meanConservation: totalConservation / colCount,
    identityComputed,
    meanPairwiseIdentity,
    overallGapPercent: (totalGapCount / (nSeqs * colCount)) * 100,
    invariantSites,
    identityMatrix: identityMatrixResult,
    warnings,
  };
}

/** Stream-read and analyze an aligned FASTA or Clustal file (plain or gzipped). */
export async function analyzeMsaFile(file, options = {}) {
  const text = typeof file === 'string'
    ? file
    : await readBoundedText(file, {
      maxDecompressedBytes: options.maxDecompressedBytes,
      signal: options.signal,
    });
  return analyzeMsaText(text, options);
}

/** Bounded preview-mode MSA parser that skips O(n^2*L) pairwise identity computation. */
export function previewMsaFile(file, {
  alphabet = 'auto',
  maxDecompressedBytes = 1024 * 1024,
  maxSequences = 120,
  maxColumns = 2000,
  signal,
} = {}) {
  return analyzeMsaFile(file, {
    alphabet,
    maxDecompressedBytes,
    maxSequences,
    maxColumns,
    skipIdentity: true,
    signal,
  });
}
