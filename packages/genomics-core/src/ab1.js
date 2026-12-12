import { GenomicsFormatError, GenomicsLimitError } from './io.js';

export const MAX_AB1_BYTES = 8 * 1024 * 1024;

function decodeAscii(bytes, offset, length) {
  let out = '';
  for (let i = 0; i < length; i++) {
    const code = bytes[offset + i];
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function readDirectoryEntry(view, bytes, offset) {
  if (offset + 28 > bytes.byteLength) {
    throw new GenomicsFormatError('Truncated ABIF directory entry', 'TRUNCATED_AB1');
  }
  const name = decodeAscii(bytes, offset, 4);
  const number = view.getInt32(offset + 4, false);
  const elementType = view.getInt16(offset + 8, false);
  const elementSize = view.getInt16(offset + 10, false);
  const numElements = view.getInt32(offset + 12, false);
  const dataSize = view.getInt32(offset + 16, false);
  const dataOffset = view.getInt32(offset + 20, false);
  return { name, number, elementType, elementSize, numElements, dataSize, dataOffset, rawOffset: offset + 20 };
}

function readEntryBytes(bytes, entry) {
  if (entry.dataSize < 0) {
    throw new GenomicsFormatError(`Negative ABIF tag size for ${entry.name}${entry.number}`);
  }
  if (entry.dataSize <= 4) {
    return bytes.subarray(entry.rawOffset, entry.rawOffset + entry.dataSize);
  }
  if (entry.dataOffset < 0 || entry.dataOffset + entry.dataSize > bytes.byteLength) {
    throw new GenomicsFormatError(`Out-of-bounds ABIF tag ${entry.name}${entry.number} offset=${entry.dataOffset}`);
  }
  return bytes.subarray(entry.dataOffset, entry.dataOffset + entry.dataSize);
}

function readInt16Array(bytes, entry) {
  const raw = readEntryBytes(bytes, entry);
  const count = Math.floor(raw.byteLength / 2);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, false);
  return out;
}

function readUint8Array(bytes, entry) {
  return new Uint8Array(readEntryBytes(bytes, entry));
}

function readPascalOrCString(bytes, entry) {
  const raw = readEntryBytes(bytes, entry);
  if (!raw.byteLength) return '';
  if (entry.elementType === 18) {
    const len = Math.min(raw[0], raw.byteLength - 1);
    return decodeAscii(raw, 1, len);
  }
  return decodeAscii(raw, 0, raw.byteLength);
}

/**
 * Parse an Applied Biosystems ABIF (.ab1) chromatogram file with strict offset checks.
 */
export function parseAb1(input, { maxBytes = MAX_AB1_BYTES } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength > maxBytes) {
    throw new GenomicsLimitError(`AB1 file (${bytes.byteLength} bytes) exceeds ${maxBytes} byte cap`);
  }
  if (bytes.byteLength < 128) {
    throw new GenomicsFormatError('File is too small to be a valid ABIF (.ab1) chromatogram');
  }
  const magic = decodeAscii(bytes, 0, 4);
  if (magic !== 'ABIF') {
    throw new GenomicsFormatError(`Invalid AB1 header magic "${magic}" (expected "ABIF")`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getInt16(4, false);
  const root = readDirectoryEntry(view, bytes, 6);
  if (root.numElements <= 0 || root.numElements > 20000) {
    throw new GenomicsFormatError(`Invalid ABIF directory entry count: ${root.numElements}`);
  }
  const dirEnd = root.dataOffset + root.numElements * 28;
  if (root.dataOffset < 0 || dirEnd > bytes.byteLength) {
    throw new GenomicsFormatError('ABIF directory exceeds file bounds', 'TRUNCATED_AB1');
  }

  const tags = new Map();
  for (let i = 0; i < root.numElements; i++) {
    const entry = readDirectoryEntry(view, bytes, root.dataOffset + i * 28);
    tags.set(`${entry.name}${entry.number}`, entry);
  }

  const fwoEntry = tags.get('FWO_1');
  const channelOrder = fwoEntry ? decodeAscii(readEntryBytes(bytes, fwoEntry), 0, 4) || 'GATC' : 'GATC';
  const traceTags = ['DATA9', 'DATA10', 'DATA11', 'DATA12'];
  const channels = { A: new Int16Array(0), C: new Int16Array(0), G: new Int16Array(0), T: new Int16Array(0) };
  for (let i = 0; i < 4; i++) {
    const entry = tags.get(traceTags[i]);
    if (!entry) {
      throw new GenomicsFormatError(`Missing ABIF chromatogram channel ${traceTags[i]}`);
    }
    const base = channelOrder[i] ?? 'GATC'[i];
    if (base in channels) channels[base] = readInt16Array(bytes, entry);
  }

  const pbasEntry = tags.get('PBAS2') ?? tags.get('PBAS1');
  const plocEntry = tags.get('PLOC2') ?? tags.get('PLOC1');
  const pconEntry = tags.get('PCON2') ?? tags.get('PCON1');
  if (!pbasEntry || !plocEntry) {
    throw new GenomicsFormatError('Missing ABIF base-call (PBAS) or peak-location (PLOC) tags');
  }

  const baseBytes = readUint8Array(bytes, pbasEntry);
  let sequence = '';
  for (let i = 0; i < baseBytes.length; i++) sequence += String.fromCharCode(baseBytes[i]);
  const peakLocations = readInt16Array(bytes, plocEntry);
  const qualities = pconEntry ? readUint8Array(bytes, pconEntry) : new Uint8Array(sequence.length);
  const sampleName = tags.has('SMPL1') ? readPascalOrCString(bytes, tags.get('SMPL1')) : '';
  const dyeSet = tags.has('DySN1') ? readPascalOrCString(bytes, tags.get('DySN1')) : '';
  const traceLength = Math.min(channels.A.length, channels.C.length, channels.G.length, channels.T.length);
  if (!traceLength || !sequence.length) {
    throw new GenomicsFormatError('ABIF chromatogram contains empty trace or sequence');
  }

  return {
    version,
    sampleName,
    dyeSet,
    channelOrder,
    traceLength,
    sequence,
    peakLocations,
    qualities,
    channels,
  };
}

/**
 * Mott's quality-trimming algorithm (as used by Phred, Biopython, and Geneious).
 * Finds the highest-scoring contiguous segment with per-base score (cutoff - 10^(-Q/10)).
 */
export function mottQualityTrim(qualities, errorCutoff = 0.05) {
  const n = qualities.length;
  if (!n) return { start: 0, end: 0, trimmedLength: 0, meanQuality: 0 };
  let bestScore = 0;
  let bestStart = 0;
  let bestEnd = 0;
  let curScore = 0;
  let curStart = 0;

  for (let i = 0; i < n; i++) {
    const q = qualities[i];
    const pErr = 10 ** (-q / 10);
    curScore += errorCutoff - pErr;
    if (curScore < 0) {
      curScore = 0;
      curStart = i + 1;
    } else if (curScore > bestScore) {
      bestScore = curScore;
      bestStart = curStart;
      bestEnd = i + 1;
    }
  }

  if (bestEnd <= bestStart) {
    return { start: 0, end: 0, trimmedLength: 0, meanQuality: 0 };
  }
  let qSum = 0;
  for (let i = bestStart; i < bestEnd; i++) qSum += qualities[i];
  return {
    start: bestStart,
    end: bestEnd,
    trimmedLength: bestEnd - bestStart,
    meanQuality: qSum / (bestEnd - bestStart),
  };
}

const IUPAC_PAIR = {
  AG: 'R', GA: 'R',
  CT: 'Y', TC: 'Y',
  CG: 'S', GC: 'S',
  AT: 'W', TA: 'W',
  GT: 'K', TG: 'K',
  AC: 'M', CA: 'M',
};

/**
 * Detect secondary chromatogram peaks (sangerseqR-style mixed-base calling) where the
 * second-tallest channel exceeds `ratioThreshold` of the primary peak height.
 */
export function callSecondaryPeaks(ab1, { ratioThreshold = 0.33, minPrimarySignal = 100 } = {}) {
  const bases = ['A', 'C', 'G', 'T'];
  const calls = [];
  const n = Math.min(ab1.sequence.length, ab1.peakLocations.length);
  for (let i = 0; i < n; i++) {
    const loc = ab1.peakLocations[i];
    if (loc < 0 || loc >= ab1.traceLength) continue;
    const heights = bases.map((base) => ({ base, signal: Math.max(0, ab1.channels[base][loc]) }));
    heights.sort((a, b) => b.signal - a.signal);
    const primary = heights[0];
    const secondary = heights[1];
    const ratio = primary.signal > 0 ? secondary.signal / primary.signal : 0;
    const isMixed = primary.signal >= minPrimarySignal && ratio >= ratioThreshold;
    const iupac = isMixed ? (IUPAC_PAIR[`${primary.base}${secondary.base}`] ?? 'N') : primary.base;
    calls.push({
      index: i + 1,
      location: loc,
      calledBase: ab1.sequence[i],
      primaryBase: primary.base,
      secondaryBase: isMixed ? secondary.base : null,
      iupac,
      quality: ab1.qualities[i] ?? 0,
      primarySignal: primary.signal,
      secondarySignal: secondary.signal,
      ratio,
      isMixed,
    });
  }
  return calls;
}

const COMPLEMENT = {
  A: 'T', T: 'A', C: 'G', G: 'C',
  R: 'Y', Y: 'R', S: 'S', W: 'W', K: 'M', M: 'K',
  B: 'V', V: 'B', D: 'H', H: 'D', N: 'N',
};

export function reverseComplement(seq) {
  let out = '';
  for (let i = seq.length - 1; i >= 0; i--) {
    const ch = seq[i].toUpperCase();
    out += COMPLEMENT[ch] ?? 'N';
  }
  return out;
}

/**
 * Semi-global affine-gap (Gotoh) alignment of a trimmed Sanger query against a reference.
 * Bounded to keep memory O(m*n) strictly under budget for Sanger amplicons (<= 4 kb x 20 kb).
 */
export function alignSangerToReference(
  query,
  reference,
  { match = 2, mismatch = -2, gapOpen = -5, gapExtend = -1, checkRevComp = true } = {},
) {
  const qClean = query.toUpperCase().replace(/[^ACGTN]/g, '');
  const rClean = reference.toUpperCase().replace(/[^ACGTN]/g, '');
  if (!qClean.length || !rClean.length) return null;
  if (qClean.length * rClean.length > 4_000_000) {
    throw new GenomicsLimitError('Reference alignment exceeds 4M dynamic-programming cell budget');
  }

  function runSemiGlobal(q, r) {
    const m = q.length;
    const n = r.length;
    const NEG = -1e9;
    const M = new Float32Array((m + 1) * (n + 1));
    const Ix = new Float32Array((m + 1) * (n + 1));
    const Iy = new Float32Array((m + 1) * (n + 1));
    const trace = new Uint8Array((m + 1) * (n + 1)); // 0=diag, 1=up(ins in query), 2=left(del in query)

    const idx = (i, j) => i * (n + 1) + j;
    for (let j = 0; j <= n; j++) {
      M[idx(0, j)] = 0;
      Ix[idx(0, j)] = NEG;
      Iy[idx(0, j)] = NEG;
    }
    for (let i = 1; i <= m; i++) {
      M[idx(i, 0)] = gapOpen + (i - 1) * gapExtend;
      Ix[idx(i, 0)] = M[idx(i, 0)];
      Iy[idx(i, 0)] = NEG;
      trace[idx(i, 0)] = 1;
    }

    for (let i = 1; i <= m; i++) {
      const qi = q.charCodeAt(i - 1);
      for (let j = 1; j <= n; j++) {
        const k = idx(i, j);
        const up = idx(i - 1, j);
        const left = idx(i, j - 1);
        const diag = idx(i - 1, j - 1);
        const sub = qi === r.charCodeAt(j - 1) && qi !== 78 ? match : mismatch;

        const ixVal = Math.max(M[up] + gapOpen, Ix[up] + gapExtend);
        const iyVal = Math.max(M[left] + gapOpen, Iy[left] + gapExtend);
        const diagVal = M[diag] + sub;

        Ix[k] = ixVal;
        Iy[k] = iyVal;
        if (diagVal >= ixVal && diagVal >= iyVal) {
          M[k] = diagVal;
          trace[k] = 0;
        } else if (ixVal >= iyVal) {
          M[k] = ixVal;
          trace[k] = 1;
        } else {
          M[k] = iyVal;
          trace[k] = 2;
        }
      }
    }

    let bestJ = 0;
    let bestScore = NEG;
    for (let j = 0; j <= n; j++) {
      const s = M[idx(m, j)];
      if (s > bestScore) {
        bestScore = s;
        bestJ = j;
      }
    }

    let i = m;
    let j = bestJ;
    const alnQ = [];
    const alnR = [];
    while (i > 0) {
      const t = trace[idx(i, j)];
      if (t === 0 && j > 0) {
        alnQ.push(q[i - 1]);
        alnR.push(r[j - 1]);
        i -= 1;
        j -= 1;
      } else if (t === 1 || j === 0) {
        alnQ.push(q[i - 1]);
        alnR.push('-');
        i -= 1;
      } else {
        alnQ.push('-');
        alnR.push(r[j - 1]);
        j -= 1;
      }
    }
    alnQ.reverse();
    alnR.reverse();

    const mismatches = [];
    let matches = 0;
    let refPos = j + 1;
    let queryPos = 1;
    for (let p = 0; p < alnQ.length; p++) {
      const qb = alnQ[p];
      const rb = alnR[p];
      if (qb === rb) {
        matches += 1;
      } else {
        mismatches.push({
          refPos,
          queryPos,
          refBase: rb,
          queryBase: qb,
          kind: rb === '-' ? 'insertion' : qb === '-' ? 'deletion' : 'substitution',
        });
      }
      if (rb !== '-') refPos += 1;
      if (qb !== '-') queryPos += 1;
    }

    return {
      score: bestScore,
      refStart: j + 1,
      refEnd: bestJ,
      alignedLength: alnQ.length,
      matches,
      identity: alnQ.length ? matches / alnQ.length : 0,
      alignedQuery: alnQ.join(''),
      alignedRef: alnR.join(''),
      mismatches,
    };
  }

  const fwd = runSemiGlobal(qClean, rClean);
  if (!checkRevComp) return { ...fwd, strand: '+' };
  const rev = runSemiGlobal(reverseComplement(qClean), rClean);
  return rev.score > fwd.score ? { ...rev, strand: '-' } : { ...fwd, strand: '+' };
}
