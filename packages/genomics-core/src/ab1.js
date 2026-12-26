import { GenomicsFormatError, GenomicsLimitError } from './io.js';

export const MAX_AB1_BYTES = 8 * 1024 * 1024;
export const MAX_ALIGNMENT_CELLS = 4_000_000;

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
 * Parse an Applied Biosystems ABIF (.ab1) chromatogram file with strict offset
 * and array-length consistency checks.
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
  const hasQualities = Boolean(pconEntry);
  const qualities = pconEntry ? readUint8Array(bytes, pconEntry) : new Uint8Array(0);
  const sampleName = tags.has('SMPL1') ? readPascalOrCString(bytes, tags.get('SMPL1')) : '';
  const dyeSet = tags.has('DySN1') ? readPascalOrCString(bytes, tags.get('DySN1')) : '';
  const traceLength = Math.min(channels.A.length, channels.C.length, channels.G.length, channels.T.length);
  if (!traceLength || !sequence.length) {
    throw new GenomicsFormatError('ABIF chromatogram contains empty trace or sequence');
  }
  if (peakLocations.length !== sequence.length) {
    throw new GenomicsFormatError(
      `ABIF PBAS/PLOC length mismatch (${sequence.length} bases vs ${peakLocations.length} peak locations)`,
    );
  }
  if (hasQualities && qualities.length !== sequence.length) {
    throw new GenomicsFormatError(
      `ABIF PBAS/PCON length mismatch (${sequence.length} bases vs ${qualities.length} quality scores)`,
    );
  }
  for (let i = 0; i < peakLocations.length; i++) {
    if (peakLocations[i] < 0 || peakLocations[i] >= traceLength) {
      throw new GenomicsFormatError(
        `ABIF peak location ${peakLocations[i]} at base ${i + 1} is out of trace bounds [0, ${traceLength - 1}]`,
      );
    }
  }

  return {
    version,
    sampleName,
    dyeSet,
    channelOrder,
    traceLength,
    sequence,
    peakLocations,
    hasQualities,
    qualities,
    channels,
  };
}

/**
 * Mott's quality-trimming algorithm (as used by Phred, Biopython, and Geneious).
 * Finds the highest-scoring contiguous segment with per-base score (cutoff - 10^(-Q/10)).
 */
export function mottQualityTrim(qualities, errorCutoff = 0.05, { hasQualities = true } = {}) {
  if (!hasQualities || !qualities?.length) {
    return {
      start: 0,
      end: 0,
      trimmedLength: 0,
      meanQuality: null,
      status: hasQualities ? 'empty' : 'unavailable',
    };
  }
  const n = qualities.length;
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
    return { start: 0, end: 0, trimmedLength: 0, meanQuality: 0, status: 'empty' };
  }
  let qSum = 0;
  for (let i = bestStart; i < bestEnd; i++) qSum += qualities[i];
  return {
    start: bestStart,
    end: bestEnd,
    trimmedLength: bestEnd - bestStart,
    meanQuality: qSum / (bestEnd - bestStart),
    status: 'trimmed',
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
      quality: ab1.hasQualities !== false ? (ab1.qualities[i] ?? null) : null,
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

const CANONICAL_CODES = new Set([65, 67, 71, 84]); // A, C, G, T

function normalizeDnaPreserveLength(seq) {
  // Strip whitespace only; map any IUPAC ambiguity or non-ACGT symbol to 'N' so coordinates never shift.
  return seq.replace(/\s+/g, '').toUpperCase().replace(/[^ACGT]/g, 'N');
}

/**
 * Independently compute the affine-gap score of a pairwise alignment string pair.
 * Useful for verifying dynamic-programming score/traceback consistency.
 */
export function scoreAffineAlignment(
  alignedQuery,
  alignedRef,
  { match = 2, mismatch = -2, gapOpen = -5, gapExtend = -1 } = {},
) {
  if (alignedQuery.length !== alignedRef.length) {
    throw new GenomicsFormatError('Aligned sequences must have equal length');
  }
  let score = 0;
  let state = 0; // 0=match/mismatch, 1=gap in ref (Ix), 2=gap in query (Iy)
  for (let i = 0; i < alignedQuery.length; i++) {
    const q = alignedQuery[i];
    const r = alignedRef[i];
    if (r === '-') {
      score += state === 1 ? gapExtend : gapOpen;
      state = 1;
    } else if (q === '-') {
      score += state === 2 ? gapExtend : gapOpen;
      state = 2;
    } else {
      const qc = q.charCodeAt(0);
      score += q === r && CANONICAL_CODES.has(qc) ? match : mismatch;
      state = 0;
    }
  }
  return score;
}

/**
 * Semi-global affine-gap (Gotoh) alignment of a trimmed Sanger query against a reference
 * using full 3-state (M / Ix / Iy) traceback and length-preserving IUPAC handling.
 * For large references (e.g. plasmids or contigs where m × n > MAX_ALIGNMENT_CELLS),
 * seeds with exact k-mers first and runs Gotoh DP on the top candidate reference windows.
 */
export function alignSangerToReference(
  query,
  reference,
  { match = 2, mismatch = -2, gapOpen = -5, gapExtend = -1, checkRevComp = true, circular = 'auto' } = {},
) {
  const qClean = normalizeDnaPreserveLength(query);
  const rClean = normalizeDnaPreserveLength(reference);
  if (!qClean.length || !rClean.length) return null;

  function buildAlignmentResult(bestScore, refStart0, refEnd0, alnQ, alnR, refOffset = 0) {
    const mismatches = [];
    let matches = 0;
    let refPos = refOffset + refStart0 + 1;
    let queryPos = 1;
    for (let p = 0; p < alnQ.length; p++) {
      const qb = alnQ[p];
      const rb = alnR[p];
      const isExactCanonicalMatch = qb === rb && CANONICAL_CODES.has(qb.charCodeAt(0));
      if (isExactCanonicalMatch) {
        matches += 1;
      } else {
        mismatches.push({
          refPos,
          queryPos,
          refBase: rb,
          queryBase: qb,
          kind: rb === '-' ? 'insertion' : qb === '-' ? 'deletion' : (qb === 'N' || rb === 'N') ? 'ambiguous' : 'substitution',
        });
      }
      if (rb !== '-') refPos += 1;
      if (qb !== '-') queryPos += 1;
    }

    return {
      score: bestScore,
      refStart: refOffset + refStart0 + 1,
      refEnd: refOffset + refEnd0,
      alignedLength: alnQ.length,
      matches,
      identity: alnQ.length ? matches / alnQ.length : 0,
      alignedQuery: alnQ.join(''),
      alignedRef: alnR.join(''),
      mismatches,
    };
  }

  function runSemiGlobal(q, r, refOffset = 0) {
    const m = q.length;
    const n = r.length;
    const cols = n + 1;
    const size = (m + 1) * cols;
    const NEG = -1e12;
    const M = new Float64Array(size);
    const Ix = new Float64Array(size);
    const Iy = new Float64Array(size);
    // Predecessor state: 0 = M, 1 = Ix (gap in ref), 2 = Iy (gap in query)
    const traceM = new Uint8Array(size);
    const traceIx = new Uint8Array(size);
    const traceIy = new Uint8Array(size);

    for (let j = 0; j <= n; j++) {
      M[j] = 0;
      Ix[j] = NEG;
      Iy[j] = NEG;
    }
    for (let i = 1; i <= m; i++) {
      const k = i * cols;
      M[k] = NEG;
      Ix[k] = gapOpen + (i - 1) * gapExtend;
      Iy[k] = NEG;
      traceIx[k] = i === 1 ? 0 : 1;
    }

    for (let i = 1; i <= m; i++) {
      const qi = q.charCodeAt(i - 1);
      const qCanonical = CANONICAL_CODES.has(qi);
      const row = i * cols;
      const prevRow = (i - 1) * cols;
      for (let j = 1; j <= n; j++) {
        const k = row + j;
        const diag = prevRow + (j - 1);
        const up = prevRow + j;
        const left = row + (j - 1);

        // M[i, j]: align q[i-1] with r[j-1]
        const sub = qCanonical && qi === r.charCodeAt(j - 1) ? match : mismatch;
        let bestPrevM = M[diag];
        let statePrevM = 0;
        if (Ix[diag] > bestPrevM) {
          bestPrevM = Ix[diag];
          statePrevM = 1;
        }
        if (Iy[diag] > bestPrevM) {
          bestPrevM = Iy[diag];
          statePrevM = 2;
        }
        M[k] = bestPrevM + sub;
        traceM[k] = statePrevM;

        // Ix[i, j]: q[i-1] aligned to '-' (insertion in query / gap in reference)
        const ixFromM = M[up] + gapOpen;
        const ixFromIx = Ix[up] + gapExtend;
        const ixFromIy = Iy[up] + gapOpen;
        if (ixFromIx >= ixFromM && ixFromIx >= ixFromIy) {
          Ix[k] = ixFromIx;
          traceIx[k] = 1;
        } else if (ixFromM >= ixFromIy) {
          Ix[k] = ixFromM;
          traceIx[k] = 0;
        } else {
          Ix[k] = ixFromIy;
          traceIx[k] = 2;
        }

        // Iy[i, j]: '-' aligned to r[j-1] (deletion in query / gap in query)
        const iyFromM = M[left] + gapOpen;
        const iyFromIy = Iy[left] + gapExtend;
        const iyFromIx = Ix[left] + gapOpen;
        if (iyFromIy >= iyFromM && iyFromIy >= iyFromIx) {
          Iy[k] = iyFromIy;
          traceIy[k] = 2;
        } else if (iyFromM >= iyFromIx) {
          Iy[k] = iyFromM;
          traceIy[k] = 0;
        } else {
          Iy[k] = iyFromIx;
          traceIy[k] = 1;
        }
      }
    }

    // Semi-global end: best score across row m (any j in 0..n, any ending state)
    let bestJ = 0;
    let bestState = 0;
    let bestScore = NEG;
    const lastRow = m * cols;
    for (let j = 0; j <= n; j++) {
      const k = lastRow + j;
      if (M[k] > bestScore) {
        bestScore = M[k];
        bestJ = j;
        bestState = 0;
      }
      if (Ix[k] > bestScore) {
        bestScore = Ix[k];
        bestJ = j;
        bestState = 1;
      }
      if (Iy[k] > bestScore) {
        bestScore = Iy[k];
        bestJ = j;
        bestState = 2;
      }
    }

    let i = m;
    let j = bestJ;
    let state = bestState;
    const alnQ = [];
    const alnR = [];
    while (i > 0) {
      const k = i * cols + j;
      if (state === 0) {
        alnQ.push(q[i - 1]);
        alnR.push(r[j - 1]);
        state = traceM[k];
        i -= 1;
        j -= 1;
      } else if (state === 1) {
        alnQ.push(q[i - 1]);
        alnR.push('-');
        state = traceIx[k];
        i -= 1;
      } else {
        alnQ.push('-');
        alnR.push(r[j - 1]);
        state = traceIy[k];
        j -= 1;
      }
    }
    alnQ.reverse();
    alnR.reverse();
    return buildAlignmentResult(bestScore, j, bestJ, alnQ, alnR, refOffset);
  }

  function runBandedSemiGlobal(q, r, diagCenter, band, refOffset = 0) {
    const m = q.length;
    const n = r.length;
    const width = 2 * band + 1;
    const size = (m + 1) * width;
    const NEG = -1e12;
    const M = new Float64Array(size).fill(NEG);
    const Ix = new Float64Array(size).fill(NEG);
    const Iy = new Float64Array(size).fill(NEG);
    const traceM = new Uint8Array(size);
    const traceIx = new Uint8Array(size);
    const traceIy = new Uint8Array(size);

    for (let j = Math.max(0, diagCenter - band); j <= Math.min(n, diagCenter + band); j++) {
      const d = j - diagCenter + band;
      M[d] = 0;
    }
    for (let i = 1; i <= m; i++) {
      const d0 = 0 - (i + diagCenter) + band;
      if (d0 >= 0 && d0 < width) {
        const k = i * width + d0;
        Ix[k] = gapOpen + (i - 1) * gapExtend;
        traceIx[k] = i === 1 ? 0 : 1;
      }
    }

    for (let i = 1; i <= m; i++) {
      const qi = q.charCodeAt(i - 1);
      const qCanonical = CANONICAL_CODES.has(qi);
      const row = i * width;
      const prevRow = (i - 1) * width;
      const jMin = Math.max(1, i + diagCenter - band);
      const jMax = Math.min(n, i + diagCenter + band);
      for (let j = jMin; j <= jMax; j++) {
        const d = j - (i + diagCenter) + band;
        const k = row + d;
        const pDiag = prevRow + d;
        const sub = qCanonical && qi === r.charCodeAt(j - 1) ? match : mismatch;

        let bestPrevM = M[pDiag];
        let statePrevM = 0;
        if (Ix[pDiag] > bestPrevM) {
          bestPrevM = Ix[pDiag];
          statePrevM = 1;
        }
        if (Iy[pDiag] > bestPrevM) {
          bestPrevM = Iy[pDiag];
          statePrevM = 2;
        }
        M[k] = bestPrevM + sub;
        traceM[k] = statePrevM;

        if (d + 1 < width) {
          const pUp = prevRow + d + 1;
          const ixFromM = M[pUp] + gapOpen;
          const ixFromIx = Ix[pUp] + gapExtend;
          const ixFromIy = Iy[pUp] + gapOpen;
          if (ixFromIx >= ixFromM && ixFromIx >= ixFromIy) {
            Ix[k] = ixFromIx;
            traceIx[k] = 1;
          } else if (ixFromM >= ixFromIy) {
            Ix[k] = ixFromM;
            traceIx[k] = 0;
          } else {
            Ix[k] = ixFromIy;
            traceIx[k] = 2;
          }
        }

        if (d - 1 >= 0) {
          const pLeft = row + d - 1;
          const iyFromM = M[pLeft] + gapOpen;
          const iyFromIy = Iy[pLeft] + gapExtend;
          const iyFromIx = Ix[pLeft] + gapOpen;
          if (iyFromIy >= iyFromM && iyFromIy >= iyFromIx) {
            Iy[k] = iyFromIy;
            traceIy[k] = 2;
          } else if (iyFromM >= iyFromIx) {
            Iy[k] = iyFromM;
            traceIy[k] = 0;
          } else {
            Iy[k] = iyFromIx;
            traceIy[k] = 1;
          }
        }
      }
    }

    let bestJ = -1;
    let bestState = 0;
    let bestScore = NEG;
    const lastRow = m * width;
    const jMinEnd = Math.max(0, m + diagCenter - band);
    const jMaxEnd = Math.min(n, m + diagCenter + band);
    for (let j = jMinEnd; j <= jMaxEnd; j++) {
      const d = j - (m + diagCenter) + band;
      const k = lastRow + d;
      if (M[k] > bestScore) {
        bestScore = M[k];
        bestJ = j;
        bestState = 0;
      }
      if (Ix[k] > bestScore) {
        bestScore = Ix[k];
        bestJ = j;
        bestState = 1;
      }
      if (Iy[k] > bestScore) {
        bestScore = Iy[k];
        bestJ = j;
        bestState = 2;
      }
    }
    if (bestJ < 0 || bestScore <= NEG / 2) return null;

    let i = m;
    let j = bestJ;
    let state = bestState;
    const alnQ = [];
    const alnR = [];
    while (i > 0) {
      const d = j - (i + diagCenter) + band;
      if (d < 0 || d >= width) break;
      const k = i * width + d;
      if (state === 0) {
        alnQ.push(q[i - 1]);
        alnR.push(r[j - 1]);
        state = traceM[k];
        i -= 1;
        j -= 1;
      } else if (state === 1) {
        alnQ.push(q[i - 1]);
        alnR.push('-');
        state = traceIx[k];
        i -= 1;
      } else {
        alnQ.push('-');
        alnR.push(r[j - 1]);
        state = traceIy[k];
        j -= 1;
      }
    }
    alnQ.reverse();
    alnR.reverse();
    return buildAlignmentResult(bestScore, j, bestJ, alnQ, alnR, refOffset);
  }

  function findSeededDiagonals(q, r, kmerLen) {
    if (q.length < kmerLen || r.length < kmerLen) return [];
    const qIndex = new Map();
    for (let i = 0; i <= q.length - kmerLen; i++) {
      const km = q.slice(i, i + kmerLen);
      if (km.includes('N')) continue;
      let list = qIndex.get(km);
      if (!list) {
        list = [];
        qIndex.set(km, list);
      }
      if (list.length <= 16) list.push(i);
    }
    const hits = [];
    const MAX_HITS = 200_000;
    for (let j = 0; j <= r.length - kmerLen; j++) {
      const km = r.slice(j, j + kmerLen);
      const qPositions = qIndex.get(km);
      if (!qPositions || qPositions.length > 16) continue;
      for (let t = 0; t < qPositions.length; t++) {
        const qp = qPositions[t];
        hits.push({ diag: j - qp, qPos: qp, rPos: j });
        if (hits.length >= MAX_HITS) break;
      }
      if (hits.length >= MAX_HITS) break;
    }
    if (!hits.length) return [];
    hits.sort((a, b) => (a.diag - b.diag) || (a.qPos - b.qPos));
    const diagTol = Math.max(40, Math.min(250, Math.floor(q.length * 0.1)));
    const minClusterHits = q.length >= 30 ? 2 : 1;
    const clusters = [];
    let cStart = 0;
    for (let i = 1; i <= hits.length; i++) {
      if (i === hits.length || hits[i].diag - hits[i - 1].diag > diagTol) {
        const count = i - cStart;
        if (count >= minClusterHits) {
          let qMin = hits[cStart].qPos;
          let qMax = qMin;
          let rMin = hits[cStart].rPos;
          let rMax = rMin;
          for (let t = cStart + 1; t < i; t++) {
            const h = hits[t];
            if (h.qPos < qMin) qMin = h.qPos;
            if (h.qPos > qMax) qMax = h.qPos;
            if (h.rPos < rMin) rMin = h.rPos;
            if (h.rPos > rMax) rMax = h.rPos;
          }
          clusters.push({
            diag: hits[cStart + Math.floor(count / 2)].diag,
            count,
            qMin,
            qMax: qMax + kmerLen,
            rMin,
            rMax: rMax + kmerLen,
          });
        }
        cStart = i;
      }
    }
    clusters.sort((a, b) => b.count - a.count);
    return clusters.slice(0, 6);
  }

  function alignSeededOrientation(q, r) {
    let clusters = findSeededDiagonals(q, r, 11);
    if (!clusters.length && r.length <= 200_000) {
      clusters = findSeededDiagonals(q, r, 8);
    }
    if (!clusters.length) return null;
    const pad = Math.max(128, Math.min(512, Math.ceil(q.length * 0.25)));

    // Identify complementary good anchor clusters (e.g. flanking a large deletion or insertion)
    const topCount = clusters[0].count;
    const minGoodCount = Math.max(2, Math.min(12, Math.floor(topCount * 0.15)));
    const goodClusters = [clusters[0]];
    for (let i = 1; i < clusters.length; i++) {
      const cl = clusters[i];
      if (cl.count < minGoodCount) continue;
      // Include clusters that are co-linear with the primary cluster and cover a distinct query region
      const colinear = goodClusters.every((g) => (
        (cl.qMax <= g.qMin + 60 && cl.rMax <= g.rMin + 60)
        || (cl.qMin >= g.qMax - 60 && cl.rMin >= g.rMax - 60)
      ));
      if (colinear) {
        goodClusters.push(cl);
      }
    }

    let best = null;
    let partialAlignment = false;
    let alignmentNote = null;

    if (goodClusters.length >= 2) {
      let minRef = Infinity;
      let maxRef = -Infinity;
      for (const cl of goodClusters) {
        const lo = Math.min(cl.rMin, cl.diag);
        const hi = Math.max(cl.rMax, cl.diag + q.length);
        if (lo < minRef) minRef = lo;
        if (hi > maxRef) maxRef = hi;
      }
      const combStart = Math.max(0, minRef - pad);
      const combEnd = Math.min(r.length, maxRef + pad);
      const combLen = combEnd - combStart;
      if (combLen > 0 && q.length * combLen <= MAX_ALIGNMENT_CELLS) {
        const combRes = runSemiGlobal(q, r.slice(combStart, combEnd), combStart);
        if (combRes) {
          best = combRes;
        }
      } else if (combLen > 0) {
        partialAlignment = true;
        alignmentNote = `Only part of the read was aligned: matching anchor regions span ${combLen.toLocaleString()} bp, exceeding the ${MAX_ALIGNMENT_CELLS.toLocaleString()}-cell dynamic-programming budget.`;
      }
    }

    for (const cl of clusters.slice(0, 3)) {
      const winStart = Math.max(0, cl.diag - pad);
      const winEnd = Math.min(r.length, cl.diag + q.length + pad);
      if (winEnd <= winStart) continue;
      const winSeq = r.slice(winStart, winEnd);
      let res;
      if (q.length * winSeq.length <= MAX_ALIGNMENT_CELLS) {
        res = runSemiGlobal(q, winSeq, winStart);
      } else {
        const maxBand = Math.floor(MAX_ALIGNMENT_CELLS / Math.max(1, q.length + 1) / 2) - 1;
        if (maxBand < 32) {
          throw new GenomicsLimitError(
            `Reference alignment (${q.length} × ${r.length} cells) exceeds ${MAX_ALIGNMENT_CELLS.toLocaleString()}-cell budget`,
          );
        }
        const band = Math.min(300, maxBand);
        res = runBandedSemiGlobal(q, winSeq, cl.diag - winStart, band, winStart);
      }
      if (res && (!best || res.score > best.score)) {
        best = res;
      }
    }

    if (best && partialAlignment) {
      return { ...best, partialAlignment: true, alignmentNote };
    }
    return best;
  }

  function alignLinear(q, r) {
    if (q.length * r.length <= MAX_ALIGNMENT_CELLS) {
      const fwd = runSemiGlobal(q, r);
      if (!checkRevComp) return { ...fwd, strand: '+' };
      const rev = runSemiGlobal(reverseComplement(q), r);
      return rev.score > fwd.score ? { ...rev, strand: '-' } : { ...fwd, strand: '+' };
    }
    const fwd = alignSeededOrientation(q, r);
    const rev = checkRevComp ? alignSeededOrientation(reverseComplement(q), r) : null;
    if (!fwd && !rev) return null;
    if (rev && (!fwd || rev.score > fwd.score)) return { ...rev, strand: '-' };
    return { ...fwd, strand: '+' };
  }

  function alignCircularOrigin(q, r) {
    const rLen = r.length;
    if (rLen < 200 || q.length < 30) return null;
    const jLen = Math.min(rLen, Math.max(q.length + 512, 2000));
    const jSeq = r.slice(rLen - jLen) + r.slice(0, jLen);
    const jRes = alignLinear(q, jSeq);
    if (!jRes) return null;
    // Must actually cross the circular origin (jLen is the 1-based last base before origin)
    if (!(jRes.refStart <= jLen && jRes.refEnd > jLen)) return null;
    const originShift = rLen - jLen;
    const wrapPos = (pos1) => (((pos1 - 1 + originShift) % rLen) + rLen) % rLen + 1;
    const refStart = wrapPos(jRes.refStart);
    const refEnd = wrapPos(jRes.refEnd);
    const mismatches = jRes.mismatches.map((m) => ({ ...m, refPos: wrapPos(m.refPos) }));
    const note = `Read spans the circular origin (${refStart.toLocaleString()}..${rLen.toLocaleString()} and 1..${refEnd.toLocaleString()}).`;
    return {
      ...jRes,
      refStart,
      refEnd,
      mismatches,
      wrapsOrigin: true,
      alignmentNote: jRes.alignmentNote ? `${note} ${jRes.alignmentNote}` : note,
    };
  }

  const linearRes = alignLinear(qClean, rClean);
  const tryOrigin = circular === true
    || (circular === 'auto' && rClean.length >= 200 && qClean.length >= 50 && (!linearRes || linearRes.identity < 0.85));

  if (tryOrigin) {
    const originRes = alignCircularOrigin(qClean, rClean);
    if (originRes) {
      const beatsLinear = !linearRes || originRes.score > linearRes.score;
      const confidentAuto = circular === true
        || (originRes.identity >= 0.85 && originRes.identity >= (linearRes ? linearRes.identity + 0.15 : 0.85));
      if (beatsLinear && confidentAuto) {
        return originRes;
      }
    }
  }

  if (!linearRes) {
    throw new GenomicsLimitError(
      `No matching seed region found between ${qClean.length.toLocaleString()} bp read and ${rClean.length.toLocaleString()} bp reference.`,
    );
  }
  return linearRes;
}
