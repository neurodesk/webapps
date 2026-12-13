import { GenomicsFormatError, GenomicsLimitError, readBoundedText, streamLines } from './io.js';
import { mottQualityTrim, parseAb1, reverseComplement } from './ab1.js';
import { parseSequenceRecord } from './genbank.js';
import { buildBamAndBaiBytes } from './indexed.js';

const BASE_TO_2BIT = new Int8Array(128).fill(-1);
BASE_TO_2BIT[65] = 0; // A
BASE_TO_2BIT[97] = 0;
BASE_TO_2BIT[67] = 1; // C
BASE_TO_2BIT[99] = 1;
BASE_TO_2BIT[71] = 2; // G
BASE_TO_2BIT[103] = 2;
BASE_TO_2BIT[84] = 3; // T
BASE_TO_2BIT[116] = 3;

const CIGAR_CHARS = 'MIDNSHP=X';

function isAb1Buffer(bytes) {
  return bytes && bytes.byteLength >= 4
    && bytes[0] === 65 && bytes[1] === 66 && bytes[2] === 73 && bytes[3] === 70; // "ABIF"
}

function cigarToString(ops) {
  if (!ops || !ops.length) return '*';
  let out = '';
  for (let i = 0; i < ops.length; i++) {
    out += `${ops[i][1]}${CIGAR_CHARS[ops[i][0]] || 'M'}`;
  }
  return out;
}

function pushCigarOp(ops, op, len) {
  if (len <= 0) return;
  if (ops.length > 0 && ops[ops.length - 1][0] === op) {
    ops[ops.length - 1][1] += len;
  } else {
    ops.push([op, len]);
  }
}

/**
 * Parse reference sequences from FASTA (`.fa`/`.fasta`/`.fna`/`.gz`) or GenBank (`.gb`/`.gbk`/`.gbff`/`.gz`).
 * Returns normalized `{ refs: [{ id, name, length, sequence, circular, features }], warnings }`.
 */
export async function parseReferenceSequences(source, { maxTotalBases = 5_000_000, signal } = {}) {
  if (!source) throw new GenomicsFormatError('Load a reference FASTA or GenBank sequence file first.');
  const text = typeof source === 'string'
    ? source
    : await readBoundedText(source, { maxDecompressedBytes: 32 * 1024 * 1024, signal });
  const trimmed = text.trimStart();
  if (!trimmed) throw new GenomicsFormatError('Reference sequence file is empty.');

  // GenBank format detection
  if (/^LOCUS\s+/m.test(trimmed.slice(0, 1024))) {
    const rec = parseSequenceRecord(text);
    const seq = rec.sequence.toUpperCase().replace(/[^ACGTN]/g, 'N');
    if (seq.length === 0) throw new GenomicsFormatError('GenBank reference contains 0 bases.');
    if (seq.length > maxTotalBases) {
      throw new GenomicsLimitError(`Reference length (${seq.length.toLocaleString()} bp) exceeds ${maxTotalBases.toLocaleString()} bp browser mapping limit.`);
    }
    return {
      refs: [{
        id: 0,
        name: rec.name || 'reference',
        length: seq.length,
        sequence: seq,
        circular: rec.topology === 'circular',
        features: rec.features || [],
      }],
      warnings: [],
    };
  }

  // Multi-FASTA parser
  const refs = [];
  let curName = null;
  let curChunks = [];
  let totalBases = 0;
  const seenNames = new Set();

  function flushContig() {
    if (!curName) return;
    const seq = curChunks.join('').toUpperCase().replace(/[^ACGTN]/g, 'N');
    if (seq.length > 0) {
      totalBases += seq.length;
      if (totalBases > maxTotalBases) {
        throw new GenomicsLimitError(`Total reference length (${totalBases.toLocaleString()} bp) exceeds ${maxTotalBases.toLocaleString()} bp browser mapping limit.`);
      }
      let safeName = curName;
      let suffix = 2;
      while (seenNames.has(safeName)) {
        safeName = `${curName}_${suffix++}`;
      }
      seenNames.add(safeName);
      refs.push({
        id: refs.length,
        name: safeName,
        length: seq.length,
        sequence: seq,
        circular: false,
        features: [],
      });
    }
    curName = null;
    curChunks = [];
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('>')) {
      flushContig();
      const token = line.slice(1).trim().split(/\s+/)[0] || `contig_${refs.length + 1}`;
      curName = token;
    } else if (curName !== null) {
      curChunks.push(line.replace(/\s+/g, ''));
    } else if (/^[ACGTNacgtn]+$/.test(line)) {
      curName = 'reference';
      curChunks.push(line);
    }
  }
  flushContig();

  if (!refs.length) {
    throw new GenomicsFormatError('No valid FASTA or GenBank reference sequences found.');
  }
  return { refs, warnings: [] };
}

/**
 * Parse sequencing reads from one or more FASTQ (`.fq`/`.fastq`/`.gz`), FASTA, or binary Sanger `.ab1` files.
 */
export async function parseReadInputs(sources, { maxReads = 50_000, trimSanger = true, signal } = {}) {
  const list = Array.isArray(sources) ? sources.filter(Boolean) : (sources ? [sources] : []);
  if (!list.length) throw new GenomicsFormatError('Load at least one FASTQ, FASTA, or Sanger .ab1 read file.');

  const reads = [];
  const warnings = [];
  let truncated = false;

  for (const src of list) {
    signal?.throwIfAborted();
    if (reads.length >= maxReads) {
      truncated = true;
      break;
    }

    // Check binary AB1 first (guard against strings, whose .slice() is also a function)
    let headBytes = null;
    if (src instanceof Uint8Array) {
      headBytes = src.subarray(0, 4);
    } else if (src instanceof ArrayBuffer) {
      headBytes = new Uint8Array(src, 0, Math.min(4, src.byteLength));
    } else if (typeof src !== 'string' && typeof src?.slice === 'function') {
      headBytes = new Uint8Array(await src.slice(0, 4).arrayBuffer());
    }

    if (headBytes && isAb1Buffer(headBytes)) {
      const buf = src instanceof Uint8Array
        ? src
        : src instanceof ArrayBuffer
          ? new Uint8Array(src)
          : new Uint8Array(await src.arrayBuffer());
      const ab1 = parseAb1(buf);
      let seq = ab1.sequence.toUpperCase();
      let quals = ab1.qualities ? Array.from(ab1.qualities) : new Array(seq.length).fill(35);
      if (trimSanger && seq.length > 20) {
        const trim = mottQualityTrim(quals, 0.05, { hasQualities: ab1.hasQualities });
        if (trim.trimEnd > trim.trimStart + 15) {
          seq = seq.slice(trim.trimStart, trim.trimEnd);
          quals = quals.slice(trim.trimStart, trim.trimEnd);
        }
      }
      const cleanName = (src.name || ab1.sampleName || `sanger_${reads.length + 1}`).replace(/\s+/g, '_');
      if (seq.length >= 15) {
        reads.push({
          name: cleanName,
          seq: seq.replace(/[^ACGTN]/g, 'N'),
          quals: Uint8Array.from(quals, (q) => Math.max(2, Math.min(60, Math.round(q)))),
          sourceKind: 'ab1',
        });
      }
      continue;
    }

    // Streaming text FASTQ or FASTA
    let mode = null;
    let fqState = 0;
    let curName = '';
    let curSeq = '';
    let faChunks = [];

    const flushFastaRead = () => {
      if (!curName) return;
      const seq = faChunks.join('').toUpperCase().replace(/[^ACGTN]/g, 'N');
      if (seq.length > 0 && reads.length < maxReads) {
        reads.push({
          name: curName,
          seq,
          quals: new Uint8Array(seq.length).fill(35),
          sourceKind: 'fasta',
        });
      }
      curName = '';
      faChunks = [];
    };

    const textSrc = typeof src === 'string' ? new TextEncoder().encode(src) : src;
    for await (const rawLine of streamLines(textSrc, { maxDecompressedBytes: 64 * 1024 * 1024, signal })) {
      const line = rawLine.trim();
      if (!line && mode !== 'fastq') continue;
      if (mode === null) {
        if (line.startsWith('@')) mode = 'fastq';
        else if (line.startsWith('>')) mode = 'fasta';
        else continue;
      }

      if (mode === 'fastq') {
        if (fqState === 0) {
          if (!line.startsWith('@')) continue;
          curName = line.slice(1).trim().split(/\s+/)[0] || `read_${reads.length + 1}`;
          fqState = 1;
        } else if (fqState === 1) {
          curSeq = line.toUpperCase().replace(/[^ACGTN]/g, 'N');
          fqState = 2;
        } else if (fqState === 2) {
          fqState = 3;
        } else if (fqState === 3) {
          const len = curSeq.length;
          const quals = new Uint8Array(len);
          for (let i = 0; i < len; i++) {
            const code = i < line.length ? line.charCodeAt(i) - 33 : 30;
            quals[i] = Math.max(0, Math.min(60, code));
          }
          if (len > 0) {
            if (reads.length >= maxReads) {
              truncated = true;
              break;
            }
            reads.push({ name: curName, seq: curSeq, quals, sourceKind: 'fastq' });
          }
          fqState = 0;
        }
      } else {
        if (line.startsWith('>')) {
          flushFastaRead();
          if (reads.length >= maxReads) {
            truncated = true;
            break;
          }
          curName = line.slice(1).trim().split(/\s+/)[0] || `read_${reads.length + 1}`;
        } else if (curName) {
          faChunks.push(line.replace(/\s+/g, ''));
        }
      }
    }
    if (mode === 'fasta') flushFastaRead();
  }

  if (!reads.length) {
    throw new GenomicsFormatError('No valid sequencing reads found in the provided FASTQ/FASTA/AB1 file(s).');
  }
  if (truncated) {
    warnings.push(`Input reads exceeded ${maxReads.toLocaleString()} read cap; mapped the first ${maxReads.toLocaleString()} reads.`);
  }
  return { reads, warnings, truncated };
}

/**
 * Extract `(k, w)` canonical minimizers from a DNA string using 2-bit integer hashing.
 * Returns arrays `{ hashes, positions, strands }` (strand 0 = forward, 1 = reverse complement).
 */
function extractMinimizers(seq, k, w) {
  const n = seq.length;
  if (n < k) return { hashes: [], positions: [], strands: [] };
  const mask = (1 << (2 * k)) - 1;
  const shift = 2 * (k - 1);
  let fwd = 0;
  let rev = 0;
  let validLen = 0;

  // Compute all k-mer hashes first (O(n))
  const nKmers = n - k + 1;
  const kmerHash = new Uint32Array(nKmers);
  const kmerStrand = new Uint8Array(nKmers);
  const kmerValid = new Uint8Array(nKmers);

  for (let i = 0; i < n; i++) {
    const c = seq.charCodeAt(i);
    const b = c < 128 ? BASE_TO_2BIT[c] : -1;
    if (b < 0) {
      validLen = 0;
      fwd = 0;
      rev = 0;
      continue;
    }
    fwd = ((fwd << 2) | b) & mask;
    rev = (rev >>> 2) | ((3 - b) << shift);
    validLen += 1;
    if (validLen >= k) {
      const idx = i - k + 1;
      let can;
      let st;
      if (fwd <= rev) {
        can = fwd;
        st = 0;
      } else {
        can = rev;
        st = 1;
      }
      // Thomas Wang 32-bit invertible hash to spread minimizers uniformly
      let h = can >>> 0;
      h = ((h + 0x7ed55d16) + (h << 12)) >>> 0;
      h = ((h ^ 0xc761c23c) ^ (h >>> 19)) >>> 0;
      h = ((h + 0x165667b1) + (h << 5)) >>> 0;
      h = ((h + 0xd3a2646c) ^ (h << 9)) >>> 0;
      h = ((h + 0xfd7046c5) + (h << 3)) >>> 0;
      h = ((h ^ 0xb55a4f09) ^ (h >>> 16)) >>> 0;
      kmerHash[idx] = h;
      kmerStrand[idx] = st;
      kmerValid[idx] = 1;
    }
  }

  const hashes = [];
  const positions = [];
  const strands = [];
  const win = Math.max(1, w);
  let lastPicked = -1;

  for (let i = 0; i <= nKmers - win; i++) {
    let bestH = 0xffffffff;
    let bestIdx = -1;
    for (let j = i; j < i + win; j++) {
      if (!kmerValid[j]) continue;
      const h = kmerHash[j];
      if (h < bestH) {
        bestH = h;
        bestIdx = j;
      }
    }
    if (bestIdx >= 0 && bestIdx !== lastPicked) {
      hashes.push(bestH);
      positions.push(bestIdx);
      strands.push(kmerStrand[bestIdx]);
      lastPicked = bestIdx;
    }
  }
  return { hashes, positions, strands };
}

/**
 * Build a minimizer seed index across reference contigs.
 * For circular contigs, appends a wrap-around tail so origin-spanning reads seed cleanly.
 */
function buildMinimizerIndex(refs, { k = 11, w = 5, maxHitsPerKmer = 60, circular = false } = {}) {
  const table = new Map();
  const indexedSeqs = [];

  for (let rId = 0; rId < refs.length; rId++) {
    const ref = refs[rId];
    const isCirc = circular || ref.circular;
    const wrapExt = isCirc ? Math.min(ref.length, 20_000) : 0;
    const seq = wrapExt > 0 ? ref.sequence + ref.sequence.slice(0, wrapExt) : ref.sequence;
    indexedSeqs.push({ seq, origLength: ref.length, circular: isCirc });

    const { hashes, positions, strands } = extractMinimizers(seq, k, w);
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      let bucket = table.get(h);
      if (!bucket) {
        bucket = [];
        table.set(h, bucket);
      }
      if (bucket.length <= maxHitsPerKmer) {
        // Pack (refId, pos, strand) compactly
        bucket.push({ refId: rId, pos: positions[i], strand: strands[i] });
      }
    }
  }

  // Drop overly repetitive minimizers to keep seeding fast
  for (const [h, bucket] of table.entries()) {
    if (bucket.length > maxHitsPerKmer) table.delete(h);
  }
  return { k, w, table, indexedSeqs };
}

/**
 * Banded affine-gap semi-global DP alignment of `query` against `refSlice` (free start/end gaps on `refSlice`).
 * Trims negative-scoring ends into SAM soft-clips (`S`) so adapter/unaligned flanks don't distort identity.
 */
function bandedSemiGlobalAlign(query, refSlice, {
  match = 2,
  mismatch = 4,
  gapOpen = 4,
  gapExtend = 2,
  bandWidth = 36,
} = {}) {
  const m = query.length;
  const n = refSlice.length;
  if (m === 0 || n === 0) return null;

  // Offset centering query inside refSlice (refSlice is chosen around expected anchor offset)
  const band = Math.max(16, Math.min(bandWidth, Math.max(m, n)));
  const NEG_INF = -1e9;
  const width = 2 * band + 1;
  // Estimate diagonal center from length difference (refSlice is padded equally around anchor)
  const diagCenter = Math.floor((n - m) / 2);

  // Full DP tables over band only: row i in [0..m], col offset d = j - (i + diagCenter) + band in [0..width-1]
  const stride = width;
  const rows = m + 1;
  const M = new Int32Array(rows * stride).fill(NEG_INF);
  const I = new Int32Array(rows * stride).fill(NEG_INF);
  const D = new Int32Array(rows * stride).fill(NEG_INF);
  // Trace bits: state 0=M, 1=I (insertion in query), 2=D (deletion from ref)
  // Store prev state per (row, d) for each of the 3 matrices (2 bits each -> 1 byte)
  const trace = new Uint8Array(rows * stride);

  // Semi-global: free start anywhere along refSlice (i = 0 -> M[0][j] = 0)
  for (let d = 0; d < width; d++) {
    const j = diagCenter + d - band;
    if (j >= 0 && j <= n) {
      M[d] = 0;
    }
  }

  // Track best local-end alignment (allowing query soft-clipping at both ends if needed, while strongly preferring full-length)
  // First initialize i > 0, j = 0 column
  for (let i = 1; i <= m; i++) {
    const d0 = 0 - (i + diagCenter) + band;
    if (d0 >= 0 && d0 < width) {
      I[i * stride + d0] = -(gapOpen + (i - 1) * gapExtend);
    }
  }

  let bestScore = NEG_INF;
  let bestI = m;
  let bestJ = 0;
  let bestState = 0;

  for (let i = 1; i <= m; i++) {
    const qCh = query.charCodeAt(i - 1);
    const rowOff = i * stride;
    const prevRowOff = (i - 1) * stride;
    const jMin = Math.max(1, i + diagCenter - band);
    const jMax = Math.min(n, i + diagCenter + band);

    for (let j = jMin; j <= jMax; j++) {
      const d = j - (i + diagCenter) + band;
      const cell = rowOff + d;
      const rCh = refSlice.charCodeAt(j - 1);
      const sub = (qCh === rCh && qCh !== 78) ? match : -mismatch;

      // M(i, j): from (i-1, j-1) -> same diagonal d!
      const pDiag = prevRowOff + d;
      let mPrev = M[pDiag];
      let mFrom = 0;
      if (I[pDiag] > mPrev) { mPrev = I[pDiag]; mFrom = 1; }
      if (D[pDiag] > mPrev) { mPrev = D[pDiag]; mFrom = 2; }
      let mVal = mPrev + sub;
      // Allow free local start if preceding score was negative (produces leading soft-clip)
      if (sub > mVal && i <= Math.min(25, Math.floor(m * 0.35))) {
        mVal = sub;
        mFrom = 3; // restart
      }
      M[cell] = mVal;

      // I(i, j): insertion in query (consumes query base i, keeps ref j) -> from (i-1, j) -> diag d + 1
      let iVal = NEG_INF;
      let iFrom = 0;
      if (d + 1 < width) {
        const pUp = prevRowOff + d + 1;
        const openI = M[pUp] - gapOpen;
        const extI = I[pUp] - gapExtend;
        if (openI >= extI) { iVal = openI; iFrom = 0; }
        else { iVal = extI; iFrom = 1; }
      }
      I[cell] = iVal;

      // D(i, j): deletion from ref (keeps query i, consumes ref j) -> from (i, j-1) -> diag d - 1
      let dVal = NEG_INF;
      let dFrom = 0;
      if (d - 1 >= 0) {
        const pLeft = rowOff + d - 1;
        const openD = M[pLeft] - gapOpen;
        const extD = D[pLeft] - gapExtend;
        if (openD >= extD) { dVal = openD; dFrom = 0; }
        else { dVal = extD; dFrom = 2; }
      }
      D[cell] = dVal;

      trace[cell] = (mFrom & 3) | ((iFrom & 3) << 2) | ((dFrom & 3) << 4);

      // End alignment either at end of query (i === m) or local peak near end
      if (i === m || i >= Math.floor(m * 0.65)) {
        if (mVal > bestScore) {
          bestScore = mVal;
          bestI = i;
          bestJ = j;
          bestState = 0;
        }
      }
    }
  }

  if (bestScore <= 0) return null;

  // Traceback
  const revOps = [];
  let ci = bestI;
  let cj = bestJ;
  let st = bestState;
  const rightClip = m - bestI;
  let matches = 0;
  let mismatches = 0;
  let insertions = 0;
  let deletions = 0;

  while (ci > 0 && cj > 0) {
    const d = cj - (ci + diagCenter) + band;
    if (d < 0 || d >= width) break;
    const tr = trace[ci * stride + d];
    if (st === 0) {
      const from = tr & 3;
      const qCh = query.charCodeAt(ci - 1);
      const rCh = refSlice.charCodeAt(cj - 1);
      if (qCh === rCh && qCh !== 78) matches += 1;
      else mismatches += 1;
      pushCigarOp(revOps, 0, 1); // M
      ci -= 1;
      cj -= 1;
      if (from === 3) break; // local restart -> leading soft clip
      st = from;
    } else if (st === 1) {
      const from = (tr >> 2) & 3;
      insertions += 1;
      pushCigarOp(revOps, 1, 1); // I
      ci -= 1;
      st = from;
    } else {
      const from = (tr >> 4) & 3;
      deletions += 1;
      pushCigarOp(revOps, 2, 1); // D
      cj -= 1;
      st = from;
    }
  }

  const leftClip = ci;
  const cigarOps = [];
  if (leftClip > 0) pushCigarOp(cigarOps, 4, leftClip);
  for (let k = revOps.length - 1; k >= 0; k--) {
    pushCigarOp(cigarOps, revOps[k][0], revOps[k][1]);
  }
  if (rightClip > 0) pushCigarOp(cigarOps, 4, rightClip);

  const alignedCols = matches + mismatches + insertions + deletions;
  const identity = alignedCols > 0 ? matches / alignedCols : 0;

  return {
    score: bestScore,
    refOffset: cj,
    refEndOffset: bestJ,
    queryStart: leftClip,
    queryEnd: bestI,
    cigarOps,
    cigarStr: cigarToString(cigarOps),
    matches,
    mismatches,
    insertions,
    deletions,
    identity,
  };
}

/** Map a single read against a minimizer index, returning best alignment + second-best score for MAPQ. */
function alignSingleRead(read, index, {
  minSeedMatches = 2,
  matchScore = 2,
  mismatchPenalty = 4,
  gapOpen = 4,
  gapExtend = 2,
  bandWidth = 40,
} = {}) {
  const { k, w, table, indexedSeqs } = index;
  const qLen = read.seq.length;
  if (qLen < k) return null;

  const { hashes, positions, strands } = extractMinimizers(read.seq, k, w);
  const anchors = [];

  for (let i = 0; i < hashes.length; i++) {
    const hits = table.get(hashes[i]);
    if (!hits) continue;
    const qPos = positions[i];
    const qStr = strands[i];
    for (let j = 0; j < hits.length; j++) {
      const hit = hits[j];
      const relStrand = qStr === hit.strand ? 0 : 1; // 0 = '+', 1 = '-'
      const qCoord = relStrand === 0 ? qPos : (qLen - k - qPos);
      const diag = hit.pos - qCoord;
      anchors.push({ refId: hit.refId, strand: relStrand, diag, rPos: hit.pos, qPos: qCoord });
    }
  }

  if (anchors.length < minSeedMatches) return null;

  // Cluster anchors by (refId, strand, diagonal within tolerance)
  anchors.sort((a, b) => (a.refId - b.refId) || (a.strand - b.strand) || (a.diag - b.diag));
  const diagTol = Math.max(20, Math.min(bandWidth, Math.floor(qLen * 0.15)));
  const clusters = [];
  let cStart = 0;
  for (let i = 1; i <= anchors.length; i++) {
    const same = i < anchors.length
      && anchors[i].refId === anchors[i - 1].refId
      && anchors[i].strand === anchors[i - 1].strand
      && (anchors[i].diag - anchors[i - 1].diag) <= diagTol;
    if (!same) {
      const count = i - cStart;
      if (count >= minSeedMatches) {
        // Median diagonal in cluster
        const mid = anchors[cStart + Math.floor(count / 2)];
        clusters.push({
          refId: mid.refId,
          strand: mid.strand,
          diag: mid.diag,
          count,
        });
      }
      cStart = i;
    }
  }
  if (!clusters.length) return null;

  clusters.sort((a, b) => b.count - a.count);
  // Deduplicate circular wrap-around hits referring to the same physical locus
  const candidates = [];
  for (const cl of clusters) {
    const rInfo = indexedSeqs[cl.refId];
    const normDiag = rInfo.circular ? ((cl.diag % rInfo.origLength) + rInfo.origLength) % rInfo.origLength : cl.diag;
    const dup = candidates.some((c) => c.refId === cl.refId && c.strand === cl.strand
      && Math.abs(c.normDiag - normDiag) <= diagTol);
    if (!dup) {
      candidates.push({ ...cl, normDiag });
      if (candidates.length >= 4) break;
    }
  }

  let revSeq = null;
  let best = null;
  let secondScore = 0;

  const pad = Math.max(24, Math.min(bandWidth, 64));
  const minScore = Math.max(24, Math.floor(qLen * matchScore * 0.35));

  for (const cand of candidates) {
    const rInfo = indexedSeqs[cand.refId];
    const qSeq = cand.strand === 0 ? read.seq : (revSeq || (revSeq = reverseComplement(read.seq)));
    const winStart = Math.max(0, cand.diag - pad);
    const winEnd = Math.min(rInfo.seq.length, cand.diag + qLen + pad);
    if (winEnd <= winStart) continue;
    const refSlice = rInfo.seq.slice(winStart, winEnd);
    const aln = bandedSemiGlobalAlign(qSeq, refSlice, {
      match: matchScore,
      mismatch: mismatchPenalty,
      gapOpen,
      gapExtend,
      bandWidth,
    });
    if (!aln || aln.score < minScore) continue;
    const fullStart = winStart + aln.refOffset;
    const fullEnd = winStart + aln.refEndOffset;

    if (!best || aln.score > best.score) {
      if (best) secondScore = Math.max(secondScore, best.score);
      best = {
        refId: cand.refId,
        strand: cand.strand === 0 ? '+' : '-',
        rawStart: fullStart,
        rawEnd: fullEnd,
        seq: qSeq,
        quals: cand.strand === 0 ? read.quals : Uint8Array.from(read.quals).reverse(),
        ...aln,
      };
    } else if (aln.score > secondScore) {
      secondScore = aln.score;
    }
  }

  if (!best) return null;

  // Minimap2-style MAPQ from primary vs secondary DP score ratio
  const ratio = secondScore > 0 ? Math.max(0, 1 - secondScore / best.score) : 1;
  const lenFactor = Math.min(1, best.score / (matchScore * 25));
  const mapq = Math.max(0, Math.min(60, Math.round(60 * ratio * lenFactor)));

  return { ...best, mapq, secondScore };
}

function buildIntegerProfile(events, length) {
  if (length <= 0) return [];
  const nBins = Math.min(240, length);
  const bins = Array.from({ length: nBins }, (_, idx) => ({
    start: Math.floor((idx * length) / nBins),
    end: Math.floor(((idx + 1) * length) / nBins),
    sumDepth: 0,
    sumBp: 0,
    maxDepth: 0,
  }));
  events.sort((a, b) => a[0] - b[0]);
  let depth = 0;
  let idx = 0;
  while (idx < events.length && events[idx][0] <= 0) {
    depth += events[idx][1];
    idx += 1;
  }
  let cursor = 0;
  const fillSeg = (segStart, segEnd, d) => {
    if (segEnd <= segStart) return;
    let b = Math.max(0, Math.min(nBins - 1, Math.floor((segStart * nBins) / length)));
    while (b > 0 && bins[b].start > segStart) b -= 1;
    while (b < nBins && bins[b].end <= segStart) b += 1;
    for (; b < nBins && bins[b].start < segEnd; b++) {
      const ov = Math.min(segEnd, bins[b].end) - Math.max(segStart, bins[b].start);
      if (ov <= 0) continue;
      bins[b].sumDepth += d * ov;
      bins[b].sumBp += ov;
      if (d > bins[b].maxDepth) bins[b].maxDepth = d;
    }
  };
  while (idx < events.length && events[idx][0] < length) {
    const pos = events[idx][0];
    if (pos > cursor) {
      fillSeg(cursor, pos, depth);
      cursor = pos;
    }
    while (idx < events.length && events[idx][0] === pos) {
      depth += events[idx][1];
      idx += 1;
    }
  }
  if (cursor < length) fillSeg(cursor, length, depth);
  return bins.map((b) => ({
    start: b.start,
    end: b.end,
    meanDepth: b.sumBp > 0 ? b.sumDepth / b.sumBp : 0,
    maxDepth: b.maxDepth,
  }));
}

/**
 * Serialize mapped alignments into SAM v1.6 text.
 */
export function serializeSam(refs, alignments) {
  const lines = ['@HD\tVN:1.6\tSO:coordinate'];
  for (const r of refs) {
    lines.push(`@SQ\tSN:${r.name}\tLN:${r.length}`);
  }
  lines.push('@PG\tID:read-mapper\tPN:SciGet Read Mapper\tVN:0.1');
  const sorted = [...alignments].sort((a, b) => {
    const ra = a.mapped ? a.refId : 0x7fffffff;
    const rb = b.mapped ? b.refId : 0x7fffffff;
    return (ra - rb) || (a.pos - b.pos);
  });
  for (const a of sorted) {
    const rname = a.mapped ? a.refName : '*';
    const pos1 = a.mapped ? a.pos + 1 : 0;
    const cigar = a.mapped ? a.cigarStr : '*';
    const qualStr = a.quals ? Array.from(a.quals, (q) => String.fromCharCode(Math.min(126, q + 33))).join('') : '*';
    const nm = a.mapped ? `\tNM:i:${a.mismatches + a.insertions + a.deletions}\tAS:i:${a.score}` : '';
    lines.push(`${a.name}\t${a.flag}\t${rname}\t${pos1}\t${a.mapq}\t${cigar}\t*\t0\t0\t${a.seq}\t${qualStr}${nm}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Map FASTQ/FASTA/AB1 sequencing reads to a local FASTA/GenBank reference using a minimizer
 * seed-chain-and-extend aligner, returning alignment QC, integer-binned coverage profile,
 * SAM text, and spec-compliant coordinate-sorted BAM + BAI binary files.
 */
export async function mapReadsToReference(referenceSource, readSources, {
  k = 11,
  w = 5,
  minMapq = 0,
  circular = false,
  maxReads = 50_000,
  signal,
  onProgress,
} = {}) {
  const kUse = Math.max(7, Math.min(15, Math.round(k)));
  const wUse = Math.max(1, Math.min(15, Math.round(w)));
  const minMq = Math.max(0, Math.min(60, Math.round(minMapq)));

  const { refs, warnings: refWarnings } = await parseReferenceSequences(referenceSource, { signal });
  const { reads, warnings: readWarnings } = await parseReadInputs(readSources, { maxReads, signal });
  const warnings = [...refWarnings, ...readWarnings];

  onProgress?.(0.15, `Indexing ${refs.length} reference contig(s)…`);
  const index = buildMinimizerIndex(refs, { k: kUse, w: wUse, circular });

  const alignments = [];
  const bamReads = [];
  const eventsByRef = refs.map(() => []);
  const mappedCountByRef = new Int32Array(refs.length);
  let mappedReads = 0;
  let unmappedReads = 0;
  let sumIdentity = 0;
  let sumMapq = 0;
  let sumReadLen = 0;

  for (let i = 0; i < reads.length; i++) {
    if (i % 64 === 0) {
      signal?.throwIfAborted();
      onProgress?.(0.2 + (i / Math.max(1, reads.length)) * 0.65, `Mapping read ${(i + 1).toLocaleString()} / ${reads.length.toLocaleString()}…`);
    }
    const read = reads[i];
    sumReadLen += read.seq.length;
    const hit = alignSingleRead(read, index);

    if (!hit || hit.mapq < minMq) {
      unmappedReads += 1;
      alignments.push({
        name: read.name,
        mapped: false,
        refId: -1,
        refName: '*',
        pos: -1,
        end: -1,
        strand: '+',
        flag: 4,
        mapq: 0,
        score: 0,
        identity: 0,
        mismatches: 0,
        insertions: 0,
        deletions: 0,
        cigar: [],
        cigarStr: '*',
        seq: read.seq,
        quals: read.quals,
        readLen: read.seq.length,
      });
      bamReads.push({
        name: read.name,
        refId: -1,
        pos: -1,
        mapq: 0,
        flag: 4,
        cigar: [],
        seq: read.seq,
      });
      continue;
    }

    const ref = refs[hit.refId];
    const refLen = ref.length;
    const posWrapped = hit.rawStart % refLen;
    const flag = hit.strand === '-' ? 16 : 0;

    // Accumulate exact reference coverage blocks (wrapped modulo refLen for circular references)
    let rCursor = hit.rawStart;
    for (const [op, len] of hit.cigarOps) {
      if (op === 0 || op === 7 || op === 8) {
        let rem = len;
        let cur = rCursor;
        while (rem > 0) {
          const modPos = cur % refLen;
          const step = Math.min(rem, refLen - modPos);
          eventsByRef[hit.refId].push([modPos, 1], [modPos + step, -1]);
          cur += step;
          rem -= step;
        }
        rCursor += len;
      } else if (op === 2 || op === 3) {
        rCursor += len;
      }
    }

    mappedReads += 1;
    mappedCountByRef[hit.refId] += 1;
    sumIdentity += hit.identity;
    sumMapq += hit.mapq;

    // For BAM output, keep coordinates strictly inside [0, refLen)
    const bamEnd = Math.min(refLen, posWrapped + (hit.rawEnd - hit.rawStart));
    alignments.push({
      name: read.name,
      mapped: true,
      refId: hit.refId,
      refName: ref.name,
      pos: posWrapped,
      end: bamEnd,
      rawStart: hit.rawStart,
      rawEnd: hit.rawEnd,
      wrappedOrigin: (hit.rawStart < refLen && hit.rawEnd > refLen),
      strand: hit.strand,
      flag,
      mapq: hit.mapq,
      score: hit.score,
      identity: hit.identity,
      mismatches: hit.mismatches,
      insertions: hit.insertions,
      deletions: hit.deletions,
      cigar: hit.cigarOps,
      cigarStr: hit.cigarStr,
      seq: hit.seq,
      quals: hit.quals,
      readLen: read.seq.length,
    });
    bamReads.push({
      name: read.name,
      refId: hit.refId,
      pos: posWrapped,
      mapq: hit.mapq,
      flag,
      cigar: hit.cigarOps,
      seq: hit.seq,
    });
  }

  // Compute exact per-contig and global depth statistics via sweep-line
  let totalRefBases = 0;
  let totalDepthSum = 0;
  let totalCov1 = 0;
  let totalCov10 = 0;
  const perContig = [];

  for (let rId = 0; rId < refs.length; rId++) {
    const ref = refs[rId];
    const evs = eventsByRef[rId];
    evs.sort((a, b) => a[0] - b[0]);
    let depth = 0;
    let idx = 0;
    while (idx < evs.length && evs[idx][0] <= 0) {
      depth += evs[idx][1];
      idx += 1;
    }
    let cursor = 0;
    let sumD = 0;
    let cov1 = 0;
    let cov10 = 0;
    let maxD = 0;
    const flushSpan = (span, d) => {
      if (span <= 0) return;
      sumD += d * span;
      if (d >= 1) cov1 += span;
      if (d >= 10) cov10 += span;
      if (d > maxD) maxD = d;
    };
    while (idx < evs.length && evs[idx][0] < ref.length) {
      const pos = evs[idx][0];
      if (pos > cursor) {
        flushSpan(pos - cursor, depth);
        cursor = pos;
      }
      while (idx < evs.length && evs[idx][0] === pos) {
        depth += evs[idx][1];
        idx += 1;
      }
    }
    if (cursor < ref.length) flushSpan(ref.length - cursor, depth);

    totalRefBases += ref.length;
    totalDepthSum += sumD;
    totalCov1 += cov1;
    totalCov10 += cov10;
    perContig.push({
      name: ref.name,
      length: ref.length,
      reads: mappedCountByRef[rId],
      meanDepth: ref.length > 0 ? sumD / ref.length : 0,
      maxDepth: maxD,
      breadth1x: ref.length > 0 ? (cov1 / ref.length) * 100 : 0,
      breadth10x: ref.length > 0 ? (cov10 / ref.length) * 100 : 0,
    });
  }

  const primaryIdx = perContig.reduce((bestI, c, idx, arr) => (c.reads > arr[bestI].reads ? idx : bestI), 0);
  const primaryRef = refs[primaryIdx];
  const profile = buildIntegerProfile(eventsByRef[primaryIdx], primaryRef.length);

  onProgress?.(0.9, 'Building coordinate-sorted BAM + BAI…');
  const { bamBytes, baiBytes } = buildBamAndBaiBytes(
    refs.map((r) => ({ name: r.name, length: r.length })),
    bamReads,
  );
  const samText = serializeSam(refs, alignments);

  return {
    refs: refs.map((r) => ({ id: r.id, name: r.name, length: r.length, circular: r.circular })),
    totalReads: reads.length,
    mappedReads,
    unmappedReads,
    mappingRatePct: reads.length > 0 ? (mappedReads / reads.length) * 100 : 0,
    meanReadLength: reads.length > 0 ? sumReadLen / reads.length : 0,
    meanIdentity: mappedReads > 0 ? (sumIdentity / mappedReads) * 100 : 0,
    meanMapq: mappedReads > 0 ? sumMapq / mappedReads : 0,
    meanDepth: totalRefBases > 0 ? totalDepthSum / totalRefBases : 0,
    breadth1x: totalRefBases > 0 ? (totalCov1 / totalRefBases) * 100 : 0,
    breadth10x: totalRefBases > 0 ? (totalCov10 / totalRefBases) * 100 : 0,
    perContig,
    profileContig: primaryRef.name,
    profileLength: primaryRef.length,
    profile,
    alignments: alignments.map(({ quals: _q, seq: _s, ...meta }) => meta),
    bamBytes,
    baiBytes,
    samText,
    warnings,
  };
}

/**
 * Verify a circular (or linear) reference plasmid against sequencing reads (FASTQ, FASTA, or Sanger `.ab1`).
 * Performs circular-aware mapping, exact per-base pileup consensus calling, SNP/indel discrepancy calling,
 * low-coverage dropout detection, and GenBank feature impact annotation.
 */
export async function verifyPlasmidReads(referenceSource, readSources, {
  circular = 'auto',
  minDepth = 3,
  minAltFraction = 0.25,
  minBaseQual = 15,
  trimSanger = true,
  signal,
  onProgress,
} = {}) {
  const { refs, warnings: refWarnings } = await parseReferenceSequences(referenceSource, { maxTotalBases: 500_000, signal });
  const ref = refs[0];
  const isCircular = circular === 'auto' ? (ref.circular || refs.length === 1) : Boolean(circular);
  const { reads, warnings: readWarnings } = await parseReadInputs(readSources, { maxReads: 20_000, trimSanger, signal });
  const warnings = [...refWarnings, ...readWarnings];
  if (refs.length > 1) {
    warnings.push(`Reference contains ${refs.length} contigs; verifying primary plasmid "${ref.name}" (${ref.length.toLocaleString()} bp).`);
  }

  const L = ref.length;
  const refSeq = ref.sequence;
  onProgress?.(0.15, `Indexing plasmid ${ref.name} (${L.toLocaleString()} bp, ${isCircular ? 'circular' : 'linear'})…`);
  const index = buildMinimizerIndex([ref], { k: 11, w: 3, circular: isCircular });

  // Per-position pileup arrays: counts for A, C, G, T, DEL
  const baseCounts = [
    new Int32Array(L), // A
    new Int32Array(L), // C
    new Int32Array(L), // G
    new Int32Array(L), // T
    new Int32Array(L), // DEL
  ];
  const depthArr = new Int32Array(L);
  const insertionsByPos = new Map(); // pos -> Map(insSeq -> count)

  let mappedReads = 0;
  let unmappedReads = 0;
  let originSpanningReads = 0;
  let sumIdentity = 0;

  for (let i = 0; i < reads.length; i++) {
    if (i % 32 === 0) {
      signal?.throwIfAborted();
      onProgress?.(0.2 + (i / Math.max(1, reads.length)) * 0.65, `Verifying read ${i + 1} / ${reads.length}…`);
    }
    const read = reads[i];
    const hit = alignSingleRead(read, index, { minSeedMatches: 2, bandWidth: 48 });
    if (!hit) {
      unmappedReads += 1;
      continue;
    }
    mappedReads += 1;
    sumIdentity += hit.identity;
    if (isCircular && hit.rawStart < L && hit.rawEnd > L) originSpanningReads += 1;

    // Walk exact CIGAR onto circular pileup
    let rPos = hit.rawStart;
    let qPos = 0;
    for (const [op, len] of hit.cigarOps) {
      if (op === 4) {
        qPos += len;
      } else if (op === 0 || op === 7 || op === 8) {
        for (let t = 0; t < len; t++) {
          const p = isCircular ? ((rPos + t) % L) : (rPos + t);
          if (p < 0 || p >= L) continue;
          const q = hit.quals[qPos + t] ?? 30;
          if (q < minBaseQual) continue;
          const b = BASE_TO_2BIT[hit.seq.charCodeAt(qPos + t)];
          if (b >= 0) {
            baseCounts[b][p] += 1;
            depthArr[p] += 1;
          }
        }
        rPos += len;
        qPos += len;
      } else if (op === 2) {
        for (let t = 0; t < len; t++) {
          const p = isCircular ? ((rPos + t) % L) : (rPos + t);
          if (p < 0 || p >= L) continue;
          baseCounts[4][p] += 1;
          depthArr[p] += 1;
        }
        rPos += len;
      } else if (op === 1) {
        const anchorPos = isCircular ? (((rPos - 1) % L) + L) % L : Math.max(0, Math.min(L - 1, rPos - 1));
        const insSeq = hit.seq.slice(qPos, qPos + len);
        let imap = insertionsByPos.get(anchorPos);
        if (!imap) {
          imap = new Map();
          insertionsByPos.set(anchorPos, imap);
        }
        imap.set(insSeq, (imap.get(insSeq) || 0) + 1);
        qPos += len;
      }
    }
  }

  const featuresForSpan = (start0, end0) => {
    const names = [];
    for (const f of ref.features || []) {
      const fStart = Math.max(0, (f.start ?? 1) - 1);
      const fEnd = Math.min(L, f.end ?? L);
      if (fEnd > start0 && fStart < end0) {
        names.push(f.label || f.name || f.type || 'feature');
      }
    }
    return [...new Set(names)];
  };

  // Call consensus, SNPs, merged multi-base deletions, insertions, and low-coverage dropout regions
  const LETTERS = ['A', 'C', 'G', 'T'];
  const minAltCount = Math.max(2, Math.ceil(minDepth * 0.5));
  const consensusChars = new Array(L);
  const variants = [];
  const dropoutRegions = [];

  let coveredMinDepth = 0;
  let covered1x = 0;
  let sumDepth = 0;
  let maxDepth = 0;
  let dropStart = -1;
  let p = 0;

  while (p < L) {
    const d = depthArr[p];
    sumDepth += d;
    if (d > maxDepth) maxDepth = d;
    if (d >= 1) covered1x += 1;

    if (d < minDepth) {
      if (dropStart < 0) dropStart = p;
      consensusChars[p] = 'N';
      p += 1;
      continue;
    }
    if (dropStart >= 0) {
      dropoutRegions.push({
        start: dropStart,
        end: p,
        length: p - dropStart,
        features: featuresForSpan(dropStart, p),
      });
      dropStart = -1;
    }
    coveredMinDepth += 1;

    const delCount = baseCounts[4][p];
    const delFrac = delCount / d;
    if (delFrac >= minAltFraction && delCount >= minAltCount) {
      // Collapse contiguous deleted positions into one canonical VCF deletion event
      const delStart = p;
      let delEnd = p + 1;
      let delDepthSum = d;
      let delCountSum = delCount;
      while (delEnd < L && depthArr[delEnd] >= minDepth && (baseCounts[4][delEnd] / depthArr[delEnd]) >= minAltFraction && baseCounts[4][delEnd] >= minAltCount) {
        delDepthSum += depthArr[delEnd];
        delCountSum += baseCounts[4][delEnd];
        coveredMinDepth += 1;
        sumDepth += depthArr[delEnd];
        if (depthArr[delEnd] >= 1) covered1x += 1;
        if (depthArr[delEnd] > maxDepth) maxDepth = depthArr[delEnd];
        delEnd += 1;
      }
      const delLen = delEnd - delStart;
      for (let k = delStart; k < delEnd; k++) consensusChars[k] = '';
      const anchorIdx = delStart > 0 ? delStart - 1 : 0;
      const anchorBase = refSeq[anchorIdx];
      const vcfPos1 = anchorIdx + 1;
      const vcfRef = delStart > 0 ? refSeq.slice(anchorIdx, delEnd) : refSeq.slice(delStart, Math.min(L, delEnd + 1));
      const vcfAlt = delStart > 0 ? anchorBase : refSeq[Math.min(L - 1, delEnd)];
      variants.push({
        pos: vcfPos1,
        start: delStart,
        end: delEnd,
        type: 'DEL',
        ref: vcfRef,
        alt: vcfAlt,
        lengthDelta: -delLen,
        depth: Math.round(delDepthSum / delLen),
        altCount: Math.round(delCountSum / delLen),
        altFraction: delCountSum / delDepthSum,
        features: featuresForSpan(delStart, delEnd),
      });
      p = delEnd;
      continue;
    }

    // SNP / consensus base call
    const refBase = refSeq[p];
    let bestIdx = 0;
    let bestCount = -1;
    let bestAltIdx = -1;
    let bestAltCount = 0;
    for (let b = 0; b < 4; b++) {
      const cnt = baseCounts[b][p];
      if (cnt > bestCount) {
        bestCount = cnt;
        bestIdx = b;
      }
      if (LETTERS[b] !== refBase && cnt > bestAltCount) {
        bestAltCount = cnt;
        bestAltIdx = b;
      }
    }
    const calledBase = bestCount > 0 ? LETTERS[bestIdx] : refBase;
    consensusChars[p] = calledBase;

    if (bestAltIdx >= 0 && bestAltCount >= minAltCount && (bestAltCount / d) >= minAltFraction) {
      variants.push({
        pos: p + 1,
        start: p,
        end: p + 1,
        type: 'SNP',
        ref: refBase,
        alt: LETTERS[bestAltIdx],
        lengthDelta: 0,
        depth: d,
        altCount: bestAltCount,
        altFraction: bestAltCount / d,
        features: featuresForSpan(p, p + 1),
      });
    }

    // Check insertions anchored right after position p
    const imap = insertionsByPos.get(p);
    if (imap) {
      let topIns = null;
      let topInsCount = 0;
      for (const [seqStr, cnt] of imap.entries()) {
        if (cnt > topInsCount) {
          topInsCount = cnt;
          topIns = seqStr;
        }
      }
      if (topIns && topInsCount >= minAltCount && (topInsCount / d) >= minAltFraction) {
        consensusChars[p] = `${consensusChars[p]}${topIns}`;
        variants.push({
          pos: p + 1,
          start: p,
          end: p + 1,
          type: 'INS',
          ref: refBase,
          alt: `${refBase}${topIns}`,
          lengthDelta: topIns.length,
          depth: d,
          altCount: topInsCount,
          altFraction: topInsCount / d,
          features: featuresForSpan(p, p + 1),
        });
      }
    }
    p += 1;
  }

  if (dropStart >= 0) {
    dropoutRegions.push({
      start: dropStart,
      end: L,
      length: L - dropStart,
      features: featuresForSpan(dropStart, L),
    });
  }

  const consensusSeq = consensusChars.join('');
  const coveredPct = (coveredMinDepth / L) * 100;
  const breadth1x = (covered1x / L) * 100;
  const meanDepth = sumDepth / L;

  let verdict = 'PASS — Exact match';
  if (dropoutRegions.length > 0 && variants.length > 0) {
    verdict = `DISCREPANCIES & DROPOUTS (${variants.length} variant(s), ${dropoutRegions.length} low-depth gap(s))`;
  } else if (variants.length > 0) {
    verdict = `VARIANTS FOUND (${variants.length} discrepancy(ies))`;
  } else if (dropoutRegions.length > 0) {
    verdict = `INCOMPLETE COVERAGE (${coveredPct.toFixed(1)}% ≥ ${minDepth}×)`;
  }

  // Exact integer-aligned coverage profile (for linear & circular rings)
  const nBins = Math.min(240, L);
  const profile = Array.from({ length: nBins }, (_, idx) => {
    const start = Math.floor((idx * L) / nBins);
    const end = Math.floor(((idx + 1) * L) / nBins);
    let s = 0;
    let mx = 0;
    for (let k = start; k < end; k++) {
      s += depthArr[k];
      if (depthArr[k] > mx) mx = depthArr[k];
    }
    return {
      start,
      end,
      meanDepth: end > start ? s / (end - start) : 0,
      maxDepth: mx,
    };
  });

  // Consensus FASTA & Discrepancy VCF 4.2
  const fastaLines = [`>${ref.name}_consensus length=${consensusSeq.length} circular=${isCircular}`];
  for (let i = 0; i < consensusSeq.length; i += 70) {
    fastaLines.push(consensusSeq.slice(i, i + 70));
  }
  const consensusFasta = `${fastaLines.join('\n')}\n`;

  const vcfLines = [
    '##fileformat=VCFv4.2',
    `##contig=<ID=${ref.name},length=${L}>`,
    '##INFO=<ID=TYPE,Number=1,Type=String,Description="Variant class (SNP, DEL, INS)">',
    '##INFO=<ID=DP,Number=1,Type=Integer,Description="Read depth at locus">',
    '##INFO=<ID=AF,Number=1,Type=Float,Description="Alternate allele fraction">',
    '##INFO=<ID=FEATURE,Number=1,Type=String,Description="Overlapping reference feature(s)">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
  ];
  for (const v of variants) {
    const featStr = v.features.length ? `;FEATURE=${v.features.join(',').replace(/[;\s]+/g, '_')}` : '';
    vcfLines.push(`${ref.name}\t${v.pos}\t.\t${v.ref}\t${v.alt}\t99\tPASS\tTYPE=${v.type};DP=${v.depth};AF=${v.altFraction.toFixed(4)}${featStr}`);
  }
  const variantsVcf = `${vcfLines.join('\n')}\n`;

  return {
    plasmidName: ref.name,
    length: L,
    circular: isCircular,
    features: (ref.features || []).map((f) => ({
      name: f.label || f.name || f.type || 'feature',
      type: f.type || 'misc_feature',
      start: Math.max(0, (f.start ?? 1) - 1),
      end: Math.min(L, f.end ?? L),
      strand: f.strand === -1 ? '-' : '+',
    })),
    verdict,
    minDepth,
    minAltFraction,
    totalReads: reads.length,
    mappedReads,
    unmappedReads,
    originSpanningReads,
    meanIdentity: mappedReads > 0 ? (sumIdentity / mappedReads) * 100 : 0,
    meanDepth,
    maxDepth,
    breadth1x,
    coveredMinDepthPct: coveredPct,
    variants,
    dropoutRegions,
    profile,
    consensusLength: consensusSeq.length,
    consensusFasta,
    variantsVcf,
    warnings,
  };
}
